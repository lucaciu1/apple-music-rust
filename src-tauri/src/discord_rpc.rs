use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::Mutex;

#[cfg(windows)]
use tokio::net::windows::named_pipe::{ClientOptions, NamedPipeClient};
#[cfg(unix)]
use tokio::net::UnixStream;

pub const DEFAULT_DISCORD_CLIENT_ID: &str = "1066220978406953012";
const ASSET_APPLE_MUSIC: &str = "applemusic1024x";
const ASSET_APPLE_PAUSE: &str = "applemusicpause1024x";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscordPresenceInput {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub artwork_url: Option<String>,
    pub remote_id: Option<String>,
    pub elapsed_secs: f64,
    pub duration_secs: f64,
    pub is_playing: bool,
    pub storefront: Option<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DiscordLinksCacheEntry {
    pub song_url: Option<String>,
    pub artist_url: Option<String>,
    pub artwork_url: Option<String>,
}

struct IpcConn {
    client_id: String,
    #[cfg(windows)]
    pipe: NamedPipeClient,
    #[cfg(unix)]
    pipe: UnixStream,
}

pub struct DiscordRpcManager {
    conn: Arc<Mutex<Option<IpcConn>>>,
    links_cache: Arc<Mutex<HashMap<String, DiscordLinksCacheEntry>>>,
}

impl DiscordRpcManager {
    pub fn new() -> Self {
        Self {
            conn: Arc::new(Mutex::new(None)),
            links_cache: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub async fn clear(&self, client_id: &str) -> Result<(), String> {
        let mut guard = self.conn.lock().await;
        if guard.is_none() {
            return Ok(());
        }
        let cid = if client_id.trim().is_empty() {
            DEFAULT_DISCORD_CLIENT_ID
        } else {
            client_id.trim()
        };
        let payload = json!({
            "cmd": "SET_ACTIVITY",
            "args": {
                "pid": std::process::id(),
                "activity": Value::Null
            },
            "nonce": uuid::Uuid::new_v4().to_string()
        });
        if Self::send_or_reconnect(&mut guard, cid, payload).await.is_err() {
            *guard = None;
        }
        Ok(())
    }

    pub async fn update(
        &self,
        http: &reqwest::Client,
        client_id: &str,
        input: DiscordPresenceInput,
    ) -> Result<(), String> {
        let cid = if client_id.trim().is_empty() {
            DEFAULT_DISCORD_CLIENT_ID
        } else {
            client_id.trim()
        };

        let sf = input
            .storefront
            .as_deref()
            .filter(|s| !s.trim().is_empty())
            .unwrap_or("us");

        let resolved = self
            .resolve_apple_links(
                http,
                sf,
                input.remote_id.as_deref(),
                &input.artist,
                &input.title,
                input.artwork_url.as_deref(),
            )
            .await;

        let activity = build_activity_payload(&input, &resolved, now_unix_secs());
        let frame_json = json!({
            "cmd": "SET_ACTIVITY",
            "args": {
                "pid": std::process::id(),
                "activity": activity
            },
            "nonce": uuid::Uuid::new_v4().to_string()
        });

        let mut guard = self.conn.lock().await;
        Self::send_or_reconnect(&mut guard, cid, frame_json).await
    }

    async fn resolve_apple_links(
        &self,
        http: &reqwest::Client,
        storefront: &str,
        remote_id: Option<&str>,
        artist: &str,
        title: &str,
        artwork_url: Option<&str>,
    ) -> DiscordLinksCacheEntry {
        let cache_key = format!(
            "{}::{}::{}",
            remote_id.unwrap_or(""),
            artist.trim().to_lowercase(),
            title.trim().to_lowercase()
        );

        {
            let guard = self.links_cache.lock().await;
            if let Some(hit) = guard.get(&cache_key) {
                return hit.clone();
            }
        }

        let mut entry = DiscordLinksCacheEntry {
            song_url: None,
            artist_url: None,
            artwork_url: artwork_url
                .filter(|u| u.starts_with("http://") || u.starts_with("https://"))
                .map(|u| u.to_string()),
        };

        let clean_cid = remote_id
            .map(|s| s.trim())
            .filter(|s| !s.is_empty() && !s.starts_with("i.") && !s.starts_with("l."));

        if let Some(cid) = clean_cid {
            entry.song_url = Some(format!(
                "https://music.apple.com/{}/song/{}",
                storefront, cid
            ));
            let lookup_url = format!(
                "https://itunes.apple.com/lookup?id={}&country={}",
                urlencoding::encode(cid),
                storefront
            );
            if let Ok(resp) = http.get(&lookup_url).send().await {
                if let Ok(val) = resp.json::<Value>().await {
                    if let Some(it) = val.pointer("/results/0") {
                        if let Some(tv) = it.get("trackViewUrl").and_then(|v| v.as_str()) {
                            entry.song_url = Some(tv.to_string());
                        }
                        if let Some(av) = it.get("artistViewUrl").and_then(|v| v.as_str()) {
                            entry.artist_url = Some(av.to_string());
                        }
                        if entry.artwork_url.is_none() {
                            entry.artwork_url = it
                                .get("artworkUrl100")
                                .and_then(|v| v.as_str())
                                .map(|s| s.replace("100x100bb", "512x512bb"));
                        }
                    }
                }
            }
        } else {
            // Uploaded/local track: look up matching Apple Music catalog entry for art & links if available
            let q = format!("{} {}", artist.trim(), title.trim());
            if !q.trim().is_empty() {
                let search_url = format!(
                    "https://itunes.apple.com/search?term={}&country={}&entity=song&limit=1",
                    urlencoding::encode(&q),
                    storefront
                );
                if let Ok(resp) = http.get(&search_url).send().await {
                    if let Ok(val) = resp.json::<Value>().await {
                        if let Some(it) = val.pointer("/results/0") {
                            if let Some(tv) = it.get("trackViewUrl").and_then(|v| v.as_str()) {
                                entry.song_url = Some(tv.to_string());
                            }
                            if let Some(av) = it.get("artistViewUrl").and_then(|v| v.as_str()) {
                                entry.artist_url = Some(av.to_string());
                            }
                            if entry.artwork_url.is_none() {
                                entry.artwork_url = it
                                    .get("artworkUrl100")
                                    .and_then(|v| v.as_str())
                                    .map(|s| s.replace("100x100bb", "512x512bb"));
                            }
                        }
                    }
                }
            }
        }

        if entry.song_url.is_none() {
            let q = format!("{} {}", artist.trim(), title.trim());
            entry.song_url = Some(format!(
                "https://music.apple.com/{}/search?term={}",
                storefront,
                urlencoding::encode(q.trim())
            ));
        }
        if entry.artist_url.is_none() && !artist.trim().is_empty() {
            entry.artist_url = Some(format!(
                "https://music.apple.com/{}/search?term={}",
                storefront,
                urlencoding::encode(artist.trim())
            ));
        }

        {
            let mut guard = self.links_cache.lock().await;
            if guard.len() > 256 {
                guard.clear();
            }
            guard.insert(cache_key, entry.clone());
        }
        entry
    }

    async fn send_or_reconnect(
        guard: &mut Option<IpcConn>,
        client_id: &str,
        payload: Value,
    ) -> Result<(), String> {
        let needs_reconnect = match guard {
            Some(c) => c.client_id != client_id,
            None => true,
        };
        if needs_reconnect {
            *guard = Some(connect_discord_ipc(client_id).await?);
        }

        if let Some(conn) = guard.as_mut() {
            if write_and_drain(&mut conn.pipe, 1, &payload).await.is_ok() {
                return Ok(());
            }
        }

        // Retry once with a fresh pipe/socket connection if Discord restarted
        *guard = Some(connect_discord_ipc(client_id).await?);
        if let Some(conn) = guard.as_mut() {
            write_and_drain(&mut conn.pipe, 1, &payload).await?;
        }
        Ok(())
    }
}

#[cfg(windows)]
async fn connect_discord_ipc(client_id: &str) -> Result<IpcConn, String> {
    for idx in 0..10 {
        let path = format!(r"\\.\pipe\discord-ipc-{}", idx);
        if let Ok(mut pipe) = ClientOptions::new().open(&path) {
            let handshake = json!({
                "v": 1,
                "client_id": client_id
            });
            write_and_drain(&mut pipe, 0, &handshake).await?;
            return Ok(IpcConn {
                client_id: client_id.to_string(),
                pipe,
            });
        }
    }
    Err("Discord IPC not running".to_string())
}

#[cfg(unix)]
async fn connect_discord_ipc(client_id: &str) -> Result<IpcConn, String> {
    let mut base_dirs: Vec<String> = Vec::new();
    for var in ["XDG_RUNTIME_DIR", "TMPDIR", "TMP", "TEMP"] {
        if let Ok(val) = std::env::var(var) {
            if !val.trim().is_empty() {
                base_dirs.push(val.trim_end_matches('/').to_string());
            }
        }
    }
    base_dirs.push("/tmp".to_string());

    for base in base_dirs {
        for idx in 0..10 {
            let path = format!("{}/discord-ipc-{}", base, idx);
            if let Ok(mut pipe) = UnixStream::connect(&path).await {
                let handshake = json!({
                    "v": 1,
                    "client_id": client_id
                });
                write_and_drain(&mut pipe, 0, &handshake).await?;
                return Ok(IpcConn {
                    client_id: client_id.to_string(),
                    pipe,
                });
            }
        }
    }
    Err("Discord IPC not running".to_string())
}

async fn write_and_drain<S>(
    pipe: &mut S,
    opcode: u32,
    payload: &Value,
) -> Result<(), String>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let frame = encode_ipc_frame(opcode, payload);
    pipe.write_all(&frame).await.map_err(|e| e.to_string())?;
    pipe.flush().await.map_err(|e| e.to_string())?;

    // Drain reply frame with timeout so IPC buffer stays clear without ever blocking
    let _ = tokio::time::timeout(Duration::from_millis(600), async {
        let mut hdr = [0u8; 8];
        if pipe.read_exact(&mut hdr).await.is_ok() {
            let len = u32::from_le_bytes([hdr[4], hdr[5], hdr[6], hdr[7]]) as usize;
            if len > 0 && len < 65_536 {
                let mut body = vec![0u8; len];
                let _ = pipe.read_exact(&mut body).await;
            }
        }
    })
    .await;

    Ok(())
}

pub fn encode_ipc_frame(opcode: u32, payload: &Value) -> Vec<u8> {
    let body = serde_json::to_vec(payload).unwrap_or_default();
    let mut out = Vec::with_capacity(8 + body.len());
    out.extend_from_slice(&opcode.to_le_bytes());
    out.extend_from_slice(&(body.len() as u32).to_le_bytes());
    out.extend_from_slice(&body);
    out
}

fn clamp_discord_str(input: &str, max_bytes: usize) -> String {
    let mut s = input.trim().to_string();
    if s.is_empty() {
        return "  ".to_string();
    }
    while s.len() > max_bytes {
        s.pop();
    }
    while s.len() < 2 {
        s.push(' ');
    }
    s
}

pub fn build_activity_payload(
    input: &DiscordPresenceInput,
    links: &DiscordLinksCacheEntry,
    now_secs: u64,
) -> Value {
    let details = clamp_discord_str(&input.title, 127);
    let state = clamp_discord_str(&input.artist, 127);
    let large_text = clamp_discord_str(&input.album, 127);

    let large_image = links
        .artwork_url
        .as_deref()
        .filter(|u| u.starts_with("http://") || u.starts_with("https://"))
        .unwrap_or(ASSET_APPLE_MUSIC);

    let small_image = if input.is_playing {
        ASSET_APPLE_MUSIC
    } else {
        ASSET_APPLE_PAUSE
    };

    let mut activity = json!({
        "type": 2,
        "status_display_type": 0,
        "details": details,
        "state": state,
        "assets": {
            "large_image": large_image,
            "large_text": large_text,
            "small_image": small_image,
            "small_text": if input.is_playing { "Apple Music" } else { "Paused" }
        }
    });

    if input.is_playing && input.duration_secs > 1.0 {
        let elapsed = input.elapsed_secs.max(0.0).min(input.duration_secs);
        let start = now_secs.saturating_sub(elapsed.round() as u64);
        let end = start + (input.duration_secs.round() as u64);
        activity["timestamps"] = json!({
            "start": start,
            "end": end
        });
    }

    let mut buttons = Vec::new();
    if let Some(ref su) = links.song_url {
        buttons.push(json!({
            "label": "Listen on Apple Music",
            "url": su
        }));
    }
    if let Some(ref au) = links.artist_url {
        buttons.push(json!({
            "label": "View Artist",
            "url": au
        }));
    }
    if !buttons.is_empty() {
        activity["buttons"] = Value::Array(buttons);
    }

    activity
}

fn now_unix_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_encode_ipc_frame_and_activity() {
        let payload = json!({"v": 1, "client_id": DEFAULT_DISCORD_CLIENT_ID});
        let frame = encode_ipc_frame(0, &payload);
        assert_eq!(&frame[..4], &0u32.to_le_bytes());
        let len = u32::from_le_bytes([frame[4], frame[5], frame[6], frame[7]]) as usize;
        assert_eq!(frame.len(), 8 + len);

        let input = DiscordPresenceInput {
            title: "Attracted To You".to_string(),
            artist: "PinkPantheress".to_string(),
            album: "Attracted To You - Single".to_string(),
            artwork_url: Some("https://is1-ssl.mzstatic.com/image/test.jpg".to_string()),
            remote_id: Some("1600000000".to_string()),
            elapsed_secs: 8.0,
            duration_secs: 67.0,
            is_playing: true,
            storefront: Some("us".to_string()),
        };
        let links = DiscordLinksCacheEntry {
            song_url: Some("https://music.apple.com/us/song/1600000000".to_string()),
            artist_url: Some("https://music.apple.com/us/artist/1550000000".to_string()),
            artwork_url: input.artwork_url.clone(),
        };
        let act = build_activity_payload(&input, &links, 1_700_000_100);
        assert_eq!(act["type"], 2);
        assert_eq!(act["status_display_type"], 0);
        assert_eq!(act["details"], "Attracted To You");
        assert_eq!(act["state"], "PinkPantheress");
        assert_eq!(act["timestamps"]["start"], 1_700_000_092);
        assert_eq!(act["timestamps"]["end"], 1_700_000_159);
        assert_eq!(act["buttons"][0]["label"], "Listen on Apple Music");
        assert_eq!(act["buttons"][1]["label"], "View Artist");
    }
}
