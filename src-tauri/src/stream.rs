use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncSeekExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{Mutex, RwLock, Semaphore};

const YOUTUBE_TTL_SECS: u64 = 5 * 3600;
const CLOUD_TTL_SECS: u64 = 20 * 3600;

const PY_WORKER_SCRIPT: &str = r#"
import sys, json, yt_dlp
ydl = yt_dlp.YoutubeDL({
    'quiet': True,
    'no_warnings': True,
    'noplaylist': True,
    'ignoreerrors': True,
    'format': '140/bestaudio[protocol^=http][ext=m4a]/bestaudio[protocol^=http]/bestaudio',
    'js_runtimes': {'node': {}},
    'socket_timeout': 14,
})

def pick_valid(info):
    entries = info.get('entries') if isinstance(info, dict) else [info]
    for item in (entries or []):
        if not isinstance(item, dict):
            continue
        url = item.get('url')
        if url and str(url).startswith('http') and '.m3u8' not in str(url):
            return url, int(round(item.get('duration') or 180)), str(item.get('title') or '')
    return None

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        req = json.loads(line)
        q = req.get('query', '').strip()
        picked = None
        for search_expr in ('ytsearch1:' + q, 'ytsearch3:' + q + ' audio'):
            try:
                info = ydl.extract_info(search_expr, download=False)
                if info:
                    picked = pick_valid(info)
                    if picked:
                        break
            except Exception:
                pass
        if picked:
            url, dur, title = picked
            print(json.dumps({'ok': True, 'url': url, 'duration': dur, 'title': title or q}), flush=True)
        else:
            print(json.dumps({'ok': False, 'error': 'no direct audio url'}), flush=True)
    except Exception as e:
        print(json.dumps({'ok': False, 'error': str(e)}), flush=True)
"#;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedStream {
    pub proxy_url: String,
    pub duration: u64,
    pub resolved_title: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct CachedEntry {
    remote_url: String,
    duration: u64,
    resolved_title: String,
    expires_at: u64,
}

struct PyWorker {
    _child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
}

pub struct StreamEngine {
    yt_dlp_path: String,
    python_path: Option<String>,
    port: u16,
    cache_path: PathBuf,
    cache: Arc<RwLock<HashMap<String, CachedEntry>>>,
    local_files: Arc<RwLock<HashMap<String, PathBuf>>>,
    in_flight: Arc<Mutex<HashMap<String, Arc<tokio::sync::Notify>>>>,
    workers: Arc<Mutex<Vec<PyWorker>>>,
    worker_sem: Arc<Semaphore>,
    pub prefetch_sem: Arc<Semaphore>,
}

impl StreamEngine {
    pub fn start(app_data_dir: PathBuf) -> Result<Self, String> {
        let yt_dlp_path = locate_yt_dlp();
        let python_path = locate_python();
        let cache_path = app_data_dir.join("stream_cache.json");

        let now = now_unix();
        let initial_cache: HashMap<String, CachedEntry> = if cache_path.exists() {
            let raw = fs::read_to_string(&cache_path).unwrap_or_default();
            serde_json::from_str::<HashMap<String, CachedEntry>>(&raw)
                .unwrap_or_default()
                .into_iter()
                .filter(|(_, v)| v.expires_at > now + 60)
                .collect()
        } else {
            HashMap::new()
        };

        let cache = Arc::new(RwLock::new(initial_cache));
        let local_files = Arc::new(RwLock::new(HashMap::new()));

        // Dedicated streaming HTTP client: NO total body timeout so long songs never cut off
        let stream_http = reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(10))
            .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15")
            .tcp_nodelay(true)
            .build()
            .map_err(|e| e.to_string())?;

        let std_listener = std::net::TcpListener::bind("127.0.0.1:0")
            .map_err(|e| format!("Failed to bind local stream proxy: {}", e))?;
        std_listener
            .set_nonblocking(true)
            .map_err(|e| e.to_string())?;
        let port = std_listener.local_addr().map_err(|e| e.to_string())?.port();

        let cache_clone = cache.clone();
        let local_clone = local_files.clone();
        let http_clone = stream_http.clone();

        tauri::async_runtime::spawn(async move {
            let listener = match TcpListener::from_std(std_listener) {
                Ok(l) => l,
                Err(_) => return,
            };
            loop {
                if let Ok((socket, _)) = listener.accept().await {
                    let _ = socket.set_nodelay(true);
                    let c = cache_clone.clone();
                    let l = local_clone.clone();
                    let h = http_clone.clone();
                    tokio::spawn(async move {
                        let _ = handle_proxy_connection(socket, c, l, h).await;
                    });
                }
            }
        });

        let engine = Self {
            yt_dlp_path,
            python_path,
            port,
            cache_path,
            cache,
            local_files,
            in_flight: Arc::new(Mutex::new(HashMap::new())),
            workers: Arc::new(Mutex::new(Vec::new())),
            worker_sem: Arc::new(Semaphore::new(4)),
            prefetch_sem: Arc::new(Semaphore::new(1)),
        };

        // Pre-warm 1 persistent Python yt_dlp worker in background for zero-cold-start lookups
        if let Some(py) = engine.python_path.clone() {
            let workers = engine.workers.clone();
            tauri::async_runtime::spawn(async move {
                if let Ok(w) = spawn_py_worker(&py) {
                    workers.lock().await.push(w);
                }
            });
        }

        Ok(engine)
    }

    pub fn proxy_url_for(&self, stream_key: &str) -> String {
        format!("http://127.0.0.1:{}/stream?k={}", self.port, stream_key)
    }

    pub fn local_url_for(&self, local_key: &str, ext: &str) -> String {
        let clean_ext = ext.trim().trim_start_matches('.').to_lowercase();
        let suffix = if clean_ext.is_empty() || !clean_ext.chars().all(|c| c.is_ascii_alphanumeric()) {
            "audio".to_string()
        } else {
            clean_ext
        };
        format!(
            "http://127.0.0.1:{}/local/{}.{}",
            self.port, local_key, suffix
        )
    }

    pub async fn register_local_file(&self, file_path: &str) -> Result<ResolvedStream, String> {
        let path = PathBuf::from(file_path.trim());
        if !path.exists() || !path.is_file() {
            return Err(format!("Local audio file not found: {}", file_path));
        }
        let key = short_hash(&format!("local:{}", path.to_string_lossy()));
        let ext = path
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("mp3")
            .to_string();
        let title = path
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Local Track")
            .to_string();
        self.local_files.write().await.insert(key.clone(), path);
        Ok(ResolvedStream {
            proxy_url: self.local_url_for(&key, &ext),
            duration: 0,
            resolved_title: title,
        })
    }

    pub async fn has_cached_query(&self, artist: &str, title: &str) -> bool {
        let clean_artist = artist.trim();
        let clean_title = strip_parens(title);
        let norm_query = format!(
            "{} - {}",
            clean_artist.to_lowercase(),
            clean_title.to_lowercase()
        );
        let stream_key = short_hash(&norm_query);
        let now = now_unix();
        self.cache
            .read()
            .await
            .get(&stream_key)
            .map(|e| e.expires_at > now + 60)
            .unwrap_or(false)
    }

    pub async fn get_cached_external_stream(&self, key_seed: &str) -> Option<ResolvedStream> {
        let stream_key = short_hash(&format!("ext:{}", key_seed));
        let now = now_unix();
        let entry = self.cache.read().await.get(&stream_key).cloned()?;
        if entry.expires_at <= now + 60 {
            return None;
        }
        Some(ResolvedStream {
            proxy_url: self.proxy_url_for(&stream_key),
            duration: entry.duration,
            resolved_title: entry.resolved_title,
        })
    }

    pub async fn register_external_stream(
        &self,
        key_seed: &str,
        remote_url: String,
        duration: u64,
        resolved_title: String,
    ) -> ResolvedStream {
        let stream_key = short_hash(&format!("ext:{}", key_seed));
        let entry = CachedEntry {
            remote_url,
            duration,
            resolved_title: resolved_title.clone(),
            expires_at: now_unix() + CLOUD_TTL_SECS,
        };
        self.cache.write().await.insert(stream_key.clone(), entry);
        self.persist_cache_async();
        ResolvedStream {
            proxy_url: self.proxy_url_for(&stream_key),
            duration,
            resolved_title,
        }
    }

    pub async fn invalidate(&self, artist: &str, title: &str, library_id: Option<&str>) {
        let mut guard = self.cache.write().await;
        if let Some(lid) = library_id {
            if !lid.trim().is_empty() {
                guard.remove(&short_hash(&format!("ext:{}", lid)));
            }
        }
        let clean_artist = clean_artist_name(artist);
        let clean_title = strip_parens(title);
        let norm_query = format!(
            "{} - {}",
            clean_artist.to_lowercase(),
            clean_title.to_lowercase()
        );
        guard.remove(&short_hash(&norm_query));
    }

    pub async fn resolve_full_stream(
        &self,
        artist: &str,
        title: &str,
    ) -> Result<ResolvedStream, String> {
        let clean_artist = clean_artist_name(artist);
        let clean_title = strip_parens(title);
        let norm_query = format!(
            "{} - {}",
            clean_artist.to_lowercase(),
            clean_title.to_lowercase()
        );
        let stream_key = short_hash(&norm_query);
        let now = now_unix();

        // 1. Instant memory/disk cache check
        if let Some(entry) = self.cache.read().await.get(&stream_key).cloned() {
            if entry.expires_at > now + 60 {
                return Ok(ResolvedStream {
                    proxy_url: self.proxy_url_for(&stream_key),
                    duration: entry.duration,
                    resolved_title: entry.resolved_title,
                });
            }
        }

        // 2. Deduplicate concurrent resolutions
        let notify = {
            let mut lock = self.in_flight.lock().await;
            if let Some(existing) = lock.get(&stream_key) {
                let n = existing.clone();
                drop(lock);
                n.notified().await;
                if let Some(entry) = self.cache.read().await.get(&stream_key).cloned() {
                    if entry.expires_at > now_unix() {
                        return Ok(ResolvedStream {
                            proxy_url: self.proxy_url_for(&stream_key),
                            duration: entry.duration,
                            resolved_title: entry.resolved_title,
                        });
                    }
                }
                return Err("Stream resolution failed".to_string());
            }
            let n = Arc::new(tokio::sync::Notify::new());
            lock.insert(stream_key.clone(), n.clone());
            n
        };

        let query = format!("{} {}", clean_artist, clean_title).trim().to_string();
        let res = self.resolve_via_worker_or_cli(&query).await;

        {
            let mut lock = self.in_flight.lock().await;
            lock.remove(&stream_key);
        }

        match res {
            Ok(entry) => {
                self.cache
                    .write()
                    .await
                    .insert(stream_key.clone(), entry.clone());
                self.persist_cache_async();
                notify.notify_waiters();
                Ok(ResolvedStream {
                    proxy_url: self.proxy_url_for(&stream_key),
                    duration: entry.duration,
                    resolved_title: entry.resolved_title,
                })
            }
            Err(e) => {
                notify.notify_waiters();
                Err(e)
            }
        }
    }

    async fn resolve_via_worker_or_cli(&self, query: &str) -> Result<CachedEntry, String> {
        if query.is_empty() {
            return Err("Empty track query".to_string());
        }

        if let Some(ref py) = self.python_path {
            let _permit = self.worker_sem.acquire().await.map_err(|e| e.to_string())?;
            let maybe_worker = { self.workers.lock().await.pop() };
            let mut worker = match maybe_worker {
                Some(w) => w,
                None => spawn_py_worker(py)?,
            };

            let req_line = format!("{}\n", serde_json::json!({ "query": query }));
            if worker.stdin.write_all(req_line.as_bytes()).await.is_ok()
                && worker.stdin.flush().await.is_ok()
            {
                let mut resp_line = String::new();
                let read_res = tokio::time::timeout(
                    std::time::Duration::from_secs(24),
                    worker.stdout.read_line(&mut resp_line),
                )
                .await;

                if let Ok(Ok(n)) = read_res {
                    if n > 0 {
                        self.workers.lock().await.push(worker);
                        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&resp_line) {
                            if v.get("ok").and_then(|b| b.as_bool()) == Some(true) {
                                if let Some(url) = v.get("url").and_then(|u| u.as_str()) {
                                    let dur = v
                                        .get("duration")
                                        .and_then(|d| d.as_u64())
                                        .unwrap_or(180);
                                    let title = v
                                        .get("title")
                                        .and_then(|t| t.as_str())
                                        .unwrap_or(query)
                                        .to_string();
                                    return Ok(CachedEntry {
                                        remote_url: url.to_string(),
                                        duration: dur,
                                        resolved_title: title,
                                        expires_at: now_unix() + YOUTUBE_TTL_SECS,
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }

        // Fallback to yt-dlp CLI (fast ytsearch1)
        self.run_yt_dlp_cli(query).await
    }

    async fn run_yt_dlp_cli(&self, query: &str) -> Result<CachedEntry, String> {
        let mut cmd = Command::new(&self.yt_dlp_path);
        cmd.args([
            "--no-warnings",
            "--no-playlist",
            "-f",
            "140/bestaudio[protocol^=http][ext=m4a]/bestaudio[protocol^=http]/bestaudio",
            "--js-runtimes",
            "node:node",
            "--print",
            "%(title)s",
            "--print",
            "%(duration)s",
            "--print",
            "%(url)s",
            &format!("ytsearch1:{}", query),
        ]);

        #[cfg(windows)]
        cmd.creation_flags(0x08000000);

        let output = tokio::time::timeout(std::time::Duration::from_secs(16), cmd.output())
            .await
            .map_err(|_| "Timed out resolving full audio stream".to_string())?
            .map_err(|e| format!("Failed to run yt-dlp ({}): {}", self.yt_dlp_path, e))?;

        if !output.status.success() {
            let err_msg = String::from_utf8_lossy(&output.stderr);
            return Err(format!("yt-dlp error: {}", err_msg.trim()));
        }

        let stdout = String::from_utf8_lossy(&output.stdout);
        let lines: Vec<&str> = stdout
            .lines()
            .map(|l| l.trim())
            .filter(|l| !l.is_empty())
            .collect();

        if lines.len() >= 3 && lines[2].starts_with("http") {
            return Ok(CachedEntry {
                resolved_title: lines[0].to_string(),
                duration: lines[1].parse::<f64>().unwrap_or(180.0).round() as u64,
                remote_url: lines[2].to_string(),
                expires_at: now_unix() + YOUTUBE_TTL_SECS,
            });
        }

        Err("No full audio stream found".to_string())
    }

    fn persist_cache_async(&self) {
        let cache = self.cache.clone();
        let path = self.cache_path.clone();
        tauri::async_runtime::spawn(async move {
            let now = now_unix();
            let snapshot: HashMap<String, CachedEntry> = {
                let guard = cache.read().await;
                guard
                    .iter()
                    .filter(|(_, v)| v.expires_at > now + 60)
                    .take(600)
                    .map(|(k, v)| (k.clone(), v.clone()))
                    .collect()
            };
            if let Ok(json) = serde_json::to_string(&snapshot) {
                let tmp = path.with_extension("json.tmp");
                if fs::write(&tmp, json).is_ok() {
                    let _ = fs::rename(&tmp, &path);
                }
            }
        });
    }
}

fn spawn_py_worker(python_path: &str) -> Result<PyWorker, String> {
    let mut cmd = Command::new(python_path);
    cmd.args(["-u", "-c", PY_WORKER_SCRIPT])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    #[cfg(windows)]
    cmd.creation_flags(0x08000000);

    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let stdin = child.stdin.take().ok_or("Missing worker stdin")?;
    let stdout = child.stdout.take().ok_or("Missing worker stdout")?;
    Ok(PyWorker {
        _child: child,
        stdin,
        stdout: BufReader::new(stdout),
    })
}

async fn read_http_request_headers(socket: &mut tokio::net::TcpStream) -> Result<String, String> {
    let mut raw = Vec::with_capacity(2048);
    let mut chunk = [0u8; 2048];
    loop {
        let n = socket.read(&mut chunk).await.map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        raw.extend_from_slice(&chunk[..n]);
        if raw.windows(4).any(|w| w == b"\r\n\r\n") || raw.len() >= 32 * 1024 {
            break;
        }
    }
    Ok(String::from_utf8_lossy(&raw).into_owned())
}

fn mime_for_audio_ext(ext: &str) -> &'static str {
    match ext.trim().trim_start_matches('.').to_ascii_lowercase().as_str() {
        "mp3" => "audio/mpeg",
        "m4a" | "mp4" | "m4b" | "m4p" => "audio/mp4",
        "aac" => "audio/aac",
        "flac" => "audio/flac",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "opus" => "audio/opus",
        "aiff" | "aif" | "aifc" => "audio/aiff",
        "webm" => "audio/webm",
        "wma" => "audio/x-ms-wma",
        _ => "audio/mpeg",
    }
}

fn infer_audio_content_type(
    upstream_ct: Option<&str>,
    remote_url: &str,
    first_bytes: Option<&[u8]>,
) -> String {
    if let Some(ct) = upstream_ct {
        let low = ct.trim().to_ascii_lowercase();
        if !low.is_empty()
            && !low.starts_with("application/octet-stream")
            && !low.starts_with("binary/octet-stream")
        {
            return ct.trim().to_string();
        }
    }
    if let Some(bytes) = first_bytes {
        if bytes.len() >= 12 && &bytes[4..8] == b"ftyp" {
            return "audio/mp4".to_string();
        }
        if bytes.starts_with(b"ID3")
            || (bytes.len() >= 2 && bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0)
        {
            return "audio/mpeg".to_string();
        }
        if bytes.starts_with(b"fLaC") {
            return "audio/flac".to_string();
        }
        if bytes.starts_with(b"OggS") {
            return "audio/ogg".to_string();
        }
        if bytes.starts_with(b"RIFF") && bytes.len() >= 12 && &bytes[8..12] == b"WAVE" {
            return "audio/wav".to_string();
        }
        if bytes.starts_with(b"FORM") {
            return "audio/aiff".to_string();
        }
        if bytes.starts_with(&[0x1A, 0x45, 0xDF, 0xA3]) {
            return "audio/webm".to_string();
        }
    }
    let path_only = remote_url.split('?').next().unwrap_or(remote_url);
    if let Some((_, ext)) = path_only.rsplit_once('.') {
        if ext.len() <= 5 {
            return mime_for_audio_ext(ext).to_string();
        }
    }
    "audio/mp4".to_string()
}

fn parse_range_with_total(header: &str, total_len: u64) -> Option<(u64, Option<u64>)> {
    let spec = header.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_str, end_str) = first.split_once('-')?;
    if start_str.trim().is_empty() {
        let suffix: u64 = end_str.trim().parse().ok()?;
        if suffix == 0 || total_len == 0 {
            return None;
        }
        let start = total_len.saturating_sub(suffix);
        return Some((start, Some(total_len.saturating_sub(1))));
    }
    let start: u64 = start_str.trim().parse().ok()?;
    let end: Option<u64> = if end_str.trim().is_empty() {
        None
    } else {
        Some(end_str.trim().parse().ok()?)
    };
    Some((start, end))
}

async fn handle_local_file_request(
    mut socket: tokio::net::TcpStream,
    method: &str,
    path_and_query: &str,
    range_header: Option<&str>,
    local_files: Arc<RwLock<HashMap<String, PathBuf>>>,
) -> Result<(), String> {
    let path_only = path_and_query.split('?').next().unwrap_or(path_and_query);
    let key = if let Some(rest) = path_only.strip_prefix("/local/") {
        rest.split('.').next().unwrap_or(rest)
    } else {
        path_and_query
            .split("k=")
            .nth(1)
            .map(|s| s.split('&').next().unwrap_or(s))
            .unwrap_or("")
    };

    let file_path = match local_files.read().await.get(key) {
        Some(p) => p.clone(),
        None => {
            let not_found = "HTTP/1.1 404 Not Found\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\nContent-Length: 9\r\n\r\nNot Found";
            socket.write_all(not_found.as_bytes()).await.ok();
            return Ok(());
        }
    };

    let mut file = match tokio::fs::File::open(&file_path).await {
        Ok(f) => f,
        Err(_) => {
            let not_found = "HTTP/1.1 404 Not Found\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\nContent-Length: 9\r\n\r\nNot Found";
            socket.write_all(not_found.as_bytes()).await.ok();
            return Ok(());
        }
    };

    let total_len = file.metadata().await.map_err(|e| e.to_string())?.len();
    let ext = file_path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("mp3");
    let content_type = mime_for_audio_ext(ext);

    if method == "HEAD" {
        let headers_out = format!(
            "HTTP/1.1 200 OK\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\nAccept-Ranges: bytes\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Type: {}\r\nContent-Length: {}\r\n\r\n",
            content_type, total_len
        );
        socket.write_all(headers_out.as_bytes()).await.ok();
        return Ok(());
    }

    let parsed_range = range_header.and_then(|h| parse_range_with_total(h, total_len));
    if range_header.is_some() && parsed_range.is_none() {
        let err_resp = format!(
            "HTTP/1.1 416 Range Not Satisfiable\r\nAccess-Control-Allow-Origin: *\r\nContent-Range: bytes */{}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            total_len
        );
        socket.write_all(err_resp.as_bytes()).await.ok();
        return Ok(());
    }

    let (start, final_end, is_partial) = match parsed_range {
        Some((s, end_opt)) => {
            if total_len == 0 || s >= total_len {
                let err_resp = format!(
                    "HTTP/1.1 416 Range Not Satisfiable\r\nAccess-Control-Allow-Origin: *\r\nContent-Range: bytes */{}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                    total_len
                );
                socket.write_all(err_resp.as_bytes()).await.ok();
                return Ok(());
            }
            let e = end_opt
                .unwrap_or_else(|| total_len.saturating_sub(1))
                .min(total_len.saturating_sub(1));
            if s > e {
                let err_resp = format!(
                    "HTTP/1.1 416 Range Not Satisfiable\r\nAccess-Control-Allow-Origin: *\r\nContent-Range: bytes */{}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
                    total_len
                );
                socket.write_all(err_resp.as_bytes()).await.ok();
                return Ok(());
            }
            (s, e, true)
        }
        None => (0, total_len.saturating_sub(1), false),
    };

    let resp_len = if total_len == 0 {
        0
    } else {
        final_end - start + 1
    };

    let mut headers_out = if is_partial {
        format!(
            "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\n",
            start, final_end, total_len
        )
    } else {
        String::from("HTTP/1.1 200 OK\r\n")
    };
    headers_out.push_str("Access-Control-Allow-Origin: *\r\n");
    headers_out.push_str("Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\n");
    headers_out.push_str("Accept-Ranges: bytes\r\n");
    headers_out.push_str("Cache-Control: no-store\r\n");
    headers_out.push_str("Connection: close\r\n");
    headers_out.push_str(&format!("Content-Type: {}\r\n", content_type));
    headers_out.push_str(&format!("Content-Length: {}\r\n\r\n", resp_len));

    socket
        .write_all(headers_out.as_bytes())
        .await
        .map_err(|e| e.to_string())?;

    if resp_len == 0 {
        return Ok(());
    }

    file.seek(std::io::SeekFrom::Start(start))
        .await
        .map_err(|e| e.to_string())?;

    let mut remaining = resp_len;
    let mut buf = vec![0u8; 262_144];
    while remaining > 0 {
        let to_read = (remaining as usize).min(buf.len());
        let n = file.read(&mut buf[..to_read]).await.map_err(|e| e.to_string())?;
        if n == 0 {
            break;
        }
        if socket.write_all(&buf[..n]).await.is_err() {
            break;
        }
        remaining -= n as u64;
    }
    Ok(())
}

async fn handle_proxy_connection(
    mut socket: tokio::net::TcpStream,
    cache: Arc<RwLock<HashMap<String, CachedEntry>>>,
    local_files: Arc<RwLock<HashMap<String, PathBuf>>>,
    http: reqwest::Client,
) -> Result<(), String> {
    let req_str = read_http_request_headers(&mut socket).await?;
    if req_str.is_empty() {
        return Ok(());
    }
    let mut lines = req_str.lines();
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("GET");
    let path_and_query = parts.next().unwrap_or("/");

    if method == "OPTIONS" {
        let resp = "HTTP/1.1 204 No Content\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, HEAD, OPTIONS\r\nAccess-Control-Allow-Headers: *\r\nAccess-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\nAccess-Control-Max-Age: 86400\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
        socket.write_all(resp.as_bytes()).await.ok();
        return Ok(());
    }

    let mut range_header: Option<String> = None;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("Range") {
                range_header = Some(v.trim().to_string());
            }
        }
    }

    if path_and_query.starts_with("/local/") || path_and_query.starts_with("/local?") {
        return handle_local_file_request(
            socket,
            method,
            path_and_query,
            range_header.as_deref(),
            local_files,
        )
        .await;
    }

    let key = path_and_query
        .split("k=")
        .nth(1)
        .map(|s| s.split('&').next().unwrap_or(s))
        .unwrap_or("");

    let remote_url = match cache.read().await.get(key) {
        Some(entry) => entry.remote_url.clone(),
        None => {
            let not_found = "HTTP/1.1 404 Not Found\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\nContent-Length: 9\r\n\r\nNot Found";
            socket.write_all(not_found.as_bytes()).await.ok();
            return Ok(());
        }
    };

    const CHUNK_BYTES: u64 = 524_288;
    let parsed_range = range_header.as_deref().and_then(parse_range_header);
    let was_ranged = parsed_range.is_some();
    let req_start = parsed_range.map(|(s, _)| s).unwrap_or(0);
    let req_end_opt = parsed_range.and_then(|(_, e)| e);

    if method == "HEAD" {
        let mut upstream = http
            .get(&remote_url)
            .header("Range", "bytes=0-0")
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let status = upstream.status();
        if status.as_u16() >= 400 {
            cache.write().await.remove(key);
        }
        let mut headers_out = String::new();
        if let Some((_, total_len)) = upstream
            .headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok())
            .and_then(parse_content_range_end_total)
        {
            headers_out.push_str("HTTP/1.1 200 OK\r\n");
            headers_out.push_str(&format!("content-length: {}\r\n", total_len));
        } else {
            headers_out.push_str(&format!(
                "HTTP/1.1 {} {}\r\n",
                status.as_u16(),
                status.canonical_reason().unwrap_or("OK")
            ));
            if let Some(val) = upstream.headers().get("content-length").and_then(|v| v.to_str().ok()) {
                headers_out.push_str(&format!("content-length: {}\r\n", val));
            }
        }
        let raw_ct = upstream
            .headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());
        let first_chunk = upstream.chunk().await.ok().flatten();
        let resolved_ct = infer_audio_content_type(
            raw_ct.as_deref(),
            &remote_url,
            first_chunk.as_deref(),
        );
        headers_out.push_str("Access-Control-Allow-Origin: *\r\n");
        headers_out.push_str("Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\n");
        headers_out.push_str("Accept-Ranges: bytes\r\n");
        headers_out.push_str("Cache-Control: no-store\r\n");
        headers_out.push_str("Connection: close\r\n");
        headers_out.push_str(&format!("content-type: {}\r\n", resolved_ct));
        headers_out.push_str("\r\n");
        socket.write_all(headers_out.as_bytes()).await.ok();
        return Ok(());
    }

    let first_end = req_end_opt
        .map(|e| e.min(req_start + CHUNK_BYTES - 1))
        .unwrap_or(req_start + CHUNK_BYTES - 1);

    let mut upstream = http
        .get(&remote_url)
        .header("Range", format!("bytes={}-{}", req_start, first_end))
        .send()
        .await
        .map_err(|e| e.to_string())?;

    let status = upstream.status();
    if status.as_u16() >= 400 {
        cache.write().await.remove(key);
        let status_line = format!(
            "HTTP/1.1 {} {}\r\n",
            status.as_u16(),
            status.canonical_reason().unwrap_or("Error")
        );
        let headers_out = format!(
            "{}Access-Control-Allow-Origin: *\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
            status_line
        );
        socket.write_all(headers_out.as_bytes()).await.ok();
        return Ok(());
    }

    let content_range_info = upstream
        .headers()
        .get("content-range")
        .and_then(|v| v.to_str().ok())
        .and_then(parse_content_range_end_total);

    let raw_ct = upstream
        .headers()
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let first_chunk = upstream.chunk().await.ok().flatten();
    let resolved_ct = infer_audio_content_type(
        raw_ct.as_deref(),
        &remote_url,
        if req_start == 0 {
            first_chunk.as_deref()
        } else {
            None
        },
    );

    if status.as_u16() == 206 {
        if let Some((upstream_end, total_len)) = content_range_info {
            let final_end = req_end_opt
                .map(|e| e.min(total_len.saturating_sub(1)))
                .unwrap_or_else(|| total_len.saturating_sub(1));

            if req_start > final_end || total_len == 0 {
                let err_resp = "HTTP/1.1 416 Range Not Satisfiable\r\nAccess-Control-Allow-Origin: *\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
                socket.write_all(err_resp.as_bytes()).await.ok();
                return Ok(());
            }

            let resp_len = final_end - req_start + 1;
            let mut headers_out = if was_ranged {
                format!(
                    "HTTP/1.1 206 Partial Content\r\ncontent-range: bytes {}-{}/{}\r\n",
                    req_start, final_end, total_len
                )
            } else {
                String::from("HTTP/1.1 200 OK\r\n")
            };
            headers_out.push_str("Access-Control-Allow-Origin: *\r\n");
            headers_out.push_str("Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\n");
            headers_out.push_str("Accept-Ranges: bytes\r\n");
            headers_out.push_str("Cache-Control: no-store\r\n");
            headers_out.push_str("Connection: close\r\n");
            headers_out.push_str(&format!("content-type: {}\r\n", resolved_ct));
            headers_out.push_str(&format!("content-length: {}\r\n\r\n", resp_len));

            socket
                .write_all(headers_out.as_bytes())
                .await
                .map_err(|e| e.to_string())?;

            let mut client_disconnected = false;
            if let Some(chunk) = first_chunk {
                if socket.write_all(&chunk).await.is_err() {
                    client_disconnected = true;
                }
            }
            while !client_disconnected {
                match upstream.chunk().await {
                    Ok(Some(chunk)) => {
                        if socket.write_all(&chunk).await.is_err() {
                            client_disconnected = true;
                            break;
                        }
                    }
                    _ => break,
                }
            }

            let mut cursor = upstream_end + 1;
            while !client_disconnected && cursor <= final_end {
                let next_end = (cursor + CHUNK_BYTES - 1).min(final_end);
                let mut next_resp = match http
                    .get(&remote_url)
                    .header("Range", format!("bytes={}-{}", cursor, next_end))
                    .send()
                    .await
                {
                    Ok(r) if r.status().as_u16() == 206 || r.status().as_u16() == 200 => r,
                    _ => break,
                };
                let chunk_end = next_resp
                    .headers()
                    .get("content-range")
                    .and_then(|v| v.to_str().ok())
                    .and_then(parse_content_range_end_total)
                    .map(|(e, _)| e)
                    .unwrap_or(next_end);

                while let Ok(Some(chunk)) = next_resp.chunk().await {
                    if socket.write_all(&chunk).await.is_err() {
                        client_disconnected = true;
                        break;
                    }
                }
                cursor = chunk_end + 1;
            }

            return Ok(());
        }
    }

    let status_line = format!(
        "HTTP/1.1 {} {}\r\n",
        status.as_u16(),
        status.canonical_reason().unwrap_or("OK")
    );
    let mut headers_out = String::from(&status_line);
    headers_out.push_str("Access-Control-Allow-Origin: *\r\n");
    headers_out.push_str("Access-Control-Expose-Headers: Content-Length, Content-Range, Accept-Ranges, Content-Type\r\n");
    headers_out.push_str("Accept-Ranges: bytes\r\n");
    headers_out.push_str("Cache-Control: no-store\r\n");
    headers_out.push_str("Connection: close\r\n");
    headers_out.push_str(&format!("content-type: {}\r\n", resolved_ct));
    for hname in ["content-length", "content-range"] {
        if let Some(val) = upstream.headers().get(hname).and_then(|v| v.to_str().ok()) {
            headers_out.push_str(&format!("{}: {}\r\n", hname, val));
        }
    }
    headers_out.push_str("\r\n");
    socket
        .write_all(headers_out.as_bytes())
        .await
        .map_err(|e| e.to_string())?;
    if let Some(chunk) = first_chunk {
        if socket.write_all(&chunk).await.is_err() {
            return Ok(());
        }
    }
    while let Ok(Some(chunk)) = upstream.chunk().await {
        if socket.write_all(&chunk).await.is_err() {
            break;
        }
    }

    Ok(())
}

fn parse_range_header(header: &str) -> Option<(u64, Option<u64>)> {
    let spec = header.trim().strip_prefix("bytes=")?;
    let first = spec.split(',').next()?.trim();
    let (start_str, end_str) = first.split_once('-')?;
    if start_str.is_empty() {
        return None;
    }
    let start: u64 = start_str.trim().parse().ok()?;
    let end: Option<u64> = if end_str.trim().is_empty() {
        None
    } else {
        Some(end_str.trim().parse().ok()?)
    };
    Some((start, end))
}

fn parse_content_range_end_total(header: &str) -> Option<(u64, u64)> {
    let spec = header.trim().strip_prefix("bytes ")?;
    let (range_part, total_str) = spec.split_once('/')?;
    let total: u64 = total_str.trim().parse().ok()?;
    let (_, end_str) = range_part.split_once('-')?;
    let end: u64 = end_str.trim().parse().ok()?;
    Some((end, total))
}

pub fn locate_python() -> Option<String> {
    #[cfg(windows)]
    let candidates = [
        r"C:\Python314\python.exe",
        r"C:\Python313\python.exe",
        r"C:\Python312\python.exe",
        r"C:\Python311\python.exe",
    ];
    #[cfg(not(windows))]
    let candidates = [
        "/opt/homebrew/bin/python3",
        "/usr/local/bin/python3",
        "/Library/Frameworks/Python.framework/Versions/3.13/bin/python3",
        "/Library/Frameworks/Python.framework/Versions/3.12/bin/python3",
        "/Library/Frameworks/Python.framework/Versions/3.11/bin/python3",
        "/usr/bin/python3",
    ];
    for c in candidates {
        if PathBuf::from(c).exists() {
            return Some(c.to_string());
        }
    }
    #[cfg(not(windows))]
    {
        return Some("python3".to_string());
    }
    #[cfg(windows)]
    None
}

fn locate_yt_dlp() -> String {
    #[cfg(windows)]
    if let Some(appdata) = std::env::var_os("APPDATA") {
        for py in ["Python314", "Python313", "Python312", "Python311"] {
            let p = PathBuf::from(&appdata)
                .join("Python")
                .join(py)
                .join("Scripts")
                .join("yt-dlp.exe");
            if p.exists() {
                return p.to_string_lossy().to_string();
            }
        }
    }
    crate::library::locate_binary(
        "yt-dlp",
        &["/opt/homebrew/bin/yt-dlp", "/usr/local/bin/yt-dlp", "/usr/bin/yt-dlp"],
    )
}

fn clean_artist_name(artist: &str) -> &str {
    let a = artist.trim();
    if a.eq_ignore_ascii_case("unknown artist") || a.eq_ignore_ascii_case("local artist") {
        ""
    } else {
        a
    }
}

fn strip_parens(title: &str) -> String {
    let mut out = String::with_capacity(title.len());
    let mut depth = 0usize;
    let mut sq_depth = 0usize;
    for ch in title.chars() {
        match ch {
            '(' => depth += 1,
            ')' => depth = depth.saturating_sub(1),
            '[' => sq_depth += 1,
            ']' => sq_depth = sq_depth.saturating_sub(1),
            _ if depth == 0 && sq_depth == 0 => out.push(ch),
            _ => {}
        }
    }
    let trimmed = out.trim().to_string();
    if trimmed.is_empty() {
        title.trim().to_string()
    } else {
        trimmed
    }
}

fn short_hash(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hex::encode(hasher.finalize())[..16].to_string()
}

fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_strip_parens_and_hash() {
        assert_eq!(
            strip_parens("Tell The Vision (feat. Kanye West & Pusha T) [Explicit]"),
            "Tell The Vision"
        );
        assert_eq!(strip_parens("(Intro)"), "(Intro)");
        assert_eq!(short_hash("abc").len(), 16);
    }

    #[tokio::test]
    async fn test_proxy_streams_range_and_cors() {
        use tokio::io::AsyncWriteExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            loop {
                if let Ok((mut s, _)) = listener.accept().await {
                    tokio::spawn(async move {
                        let mut b = [0u8; 1024];
                        let _ = s.read(&mut b).await;
                        let resp = "HTTP/1.1 206 Partial Content\r\nContent-Type: audio/mp4\r\nContent-Length: 10\r\nContent-Range: bytes 0-9/100\r\nConnection: close\r\n\r\n0123456789";
                        let _ = s.write_all(resp.as_bytes()).await;
                    });
                }
            }
        });

        let tmp = std::env::temp_dir().join(format!("am_stream_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let engine = StreamEngine::start(tmp.clone()).unwrap();
        let res = engine
            .register_external_stream(
                "mock1",
                format!("http://127.0.0.1:{}/audio.m4a", mock_port),
                120,
                "Mock Song".to_string(),
            )
            .await;

        let client = reqwest::Client::new();
        let r = client
            .get(&res.proxy_url)
            .header("Range", "bytes=0-9")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status().as_u16(), 206);
        assert_eq!(
            r.headers()
                .get("access-control-allow-origin")
                .unwrap()
                .to_str()
                .unwrap(),
            "*"
        );
        let bytes = r.bytes().await.unwrap();
        assert_eq!(&bytes[..], b"0123456789");
        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn test_proxy_bounded_chunks_when_upstream_rejects_open_range() {
        use tokio::io::AsyncWriteExt;
        let total_len: usize = 650_000;
        let payload: Vec<u8> = (0..total_len).map(|i| (i % 251) as u8).collect();
        let payload_arc = Arc::new(payload);

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mock_port = listener.local_addr().unwrap().port();
        let payload_srv = payload_arc.clone();
        tokio::spawn(async move {
            loop {
                if let Ok((mut s, _)) = listener.accept().await {
                    let data = payload_srv.clone();
                    tokio::spawn(async move {
                        let mut b = [0u8; 4096];
                        let n = s.read(&mut b).await.unwrap_or(0);
                        let req = String::from_utf8_lossy(&b[..n]);
                        let mut range_val: Option<&str> = None;
                        for line in req.lines() {
                            if let Some((k, v)) = line.split_once(':') {
                                if k.trim().eq_ignore_ascii_case("Range") {
                                    range_val = Some(v.trim());
                                }
                            }
                        }
                        let parsed = range_val.and_then(parse_range_header);
                        match parsed {
                            Some((start, Some(end))) if (end - start + 1) <= 524_288 => {
                                let start_u = start as usize;
                                let end_u = (end as usize).min(data.len() - 1);
                                let slice = &data[start_u..=end_u];
                                let hdr = format!(
                                    "HTTP/1.1 206 Partial Content\r\nContent-Type: audio/mp4\r\nContent-Length: {}\r\nContent-Range: bytes {}-{}/{}\r\nConnection: close\r\n\r\n",
                                    slice.len(),
                                    start_u,
                                    end_u,
                                    data.len()
                                );
                                let _ = s.write_all(hdr.as_bytes()).await;
                                let _ = s.write_all(slice).await;
                            }
                            _ => {
                                let _ = s
                                    .write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                                    .await;
                            }
                        }
                    });
                }
            }
        });

        let tmp = std::env::temp_dir().join(format!("am_stream_chunk_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let engine = StreamEngine::start(tmp.clone()).unwrap();
        let res = engine
            .register_external_stream(
                "mock_chunked",
                format!("http://127.0.0.1:{}/audio.m4a", mock_port),
                120,
                "Mock Chunked".to_string(),
            )
            .await;

        let client = reqwest::Client::new();

        // 1. Open-ended Range: bytes=0- -> proxy must return 206 and stream all 650,000 bytes
        let r_open = client
            .get(&res.proxy_url)
            .header("Range", "bytes=0-")
            .send()
            .await
            .unwrap();
        assert_eq!(r_open.status().as_u16(), 206);
        assert_eq!(
            r_open.headers().get("content-range").unwrap().to_str().unwrap(),
            format!("bytes 0-{}/{}", total_len - 1, total_len)
        );
        let body_open = r_open.bytes().await.unwrap();
        assert_eq!(body_open.len(), total_len);
        assert_eq!(&body_open[..], &payload_arc[..]);

        // 2. No Range header -> proxy must return 200 and stream all 650,000 bytes
        let r_full = client.get(&res.proxy_url).send().await.unwrap();
        assert_eq!(r_full.status().as_u16(), 200);
        let body_full = r_full.bytes().await.unwrap();
        assert_eq!(body_full.len(), total_len);
        assert_eq!(&body_full[..], &payload_arc[..]);

        // 3. HEAD request -> proxy probes bytes=0-0 and returns 200 + Content-Length
        let r_head = client.head(&res.proxy_url).send().await.unwrap();
        assert_eq!(r_head.status().as_u16(), 200);
        assert_eq!(
            r_head.headers().get("content-length").unwrap().to_str().unwrap(),
            total_len.to_string()
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[tokio::test]
    async fn test_local_file_range_and_mime_for_avfoundation() {
        let tmp = std::env::temp_dir().join(format!("am_local_stream_test_{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        let audio_path = tmp.join("test_song.m4a");
        let payload: Vec<u8> = (0..4096).map(|i| (i % 251) as u8).collect();
        fs::write(&audio_path, &payload).unwrap();

        let engine = StreamEngine::start(tmp.clone()).unwrap();
        let res = engine
            .register_local_file(&audio_path.to_string_lossy())
            .await
            .unwrap();
        assert!(res.proxy_url.ends_with(".m4a"));

        let client = reqwest::Client::new();

        // AVFoundation 2-byte initial probe
        let r_probe = client
            .get(&res.proxy_url)
            .header("Range", "bytes=0-1")
            .send()
            .await
            .unwrap();
        assert_eq!(r_probe.status().as_u16(), 206);
        assert_eq!(
            r_probe.headers().get("content-type").unwrap().to_str().unwrap(),
            "audio/mp4"
        );
        assert_eq!(
            r_probe.headers().get("content-range").unwrap().to_str().unwrap(),
            "bytes 0-1/4096"
        );
        assert_eq!(
            r_probe.headers().get("accept-ranges").unwrap().to_str().unwrap(),
            "bytes"
        );
        let probe_bytes = r_probe.bytes().await.unwrap();
        assert_eq!(&probe_bytes[..], &payload[0..2]);

        // Suffix range probe
        let r_suffix = client
            .get(&res.proxy_url)
            .header("Range", "bytes=-16")
            .send()
            .await
            .unwrap();
        assert_eq!(r_suffix.status().as_u16(), 206);
        let suffix_bytes = r_suffix.bytes().await.unwrap();
        assert_eq!(&suffix_bytes[..], &payload[4096 - 16..]);

        // HEAD check
        let r_head = client.head(&res.proxy_url).send().await.unwrap();
        assert_eq!(r_head.status().as_u16(), 200);
        assert_eq!(
            r_head.headers().get("content-length").unwrap().to_str().unwrap(),
            "4096"
        );

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_infer_audio_content_type_octet_stream() {
        let m4a_magic = [0x00, 0x00, 0x00, 0x20, b'f', b't', b'y', b'p', b'M', b'4', b'A', b' '];
        assert_eq!(
            infer_audio_content_type(
                Some("application/octet-stream"),
                "https://cdn.example.com/blob?id=1",
                Some(&m4a_magic)
            ),
            "audio/mp4"
        );
        assert_eq!(
            infer_audio_content_type(Some("audio/mpeg"), "https://cdn.example.com/x", None),
            "audio/mpeg"
        );
    }
}
