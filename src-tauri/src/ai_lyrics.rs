use crate::apple_api;
use crate::db::{now_unix, AppState};
use crate::models::{AiLyricsCacheEntry, LyricsResult, Track};
use crate::stream::StreamEngine;
use serde::{Deserialize, Serialize};
use std::collections::{HashSet, VecDeque};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdout, ChildStdin, Command};
use tokio::sync::Mutex;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

const AI_LYRICS_WORKER_PY: &str = r#"import sys, json, os, re, wave, subprocess, difflib, unicodedata
import numpy as np

try:
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

HALLUCINATIONS = {
    "you", "thank you", "thank you.", "thanks", "thanks for watching",
    "thanks for watching!", "subscribe", "like and subscribe", "and", "the",
    "bye", "bye.", "you.", "music", "[music]", "(music)", "♪", "♪♪",
    "instrumental", "[instrumental]", "applause", "[applause]", "hmm", "uh",
}

PIPELINE_CACHE = {}

def emit_progress(stage, progress, message, partial_lrc=None):
    payload = {"type": "progress", "stage": stage, "progress": progress, "message": message}
    if partial_lrc:
        payload["partialLrc"] = partial_lrc
    print(json.dumps(payload, ensure_ascii=False), flush=True)

def find_ffmpeg_wav_pcm(wav_path):
    with wave.open(wav_path, "rb") as wf:
        sr = wf.getframerate()
        nch = wf.getnchannels()
        raw = wf.readframes(wf.getnframes())
    arr = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    if nch > 1:
        arr = arr.reshape(-1, nch).mean(axis=1)
    arr = np.ascontiguousarray(arr, dtype=np.float32)
    rms = float(np.sqrt(np.mean(arr * arr))) if len(arr) else 0.0
    peak = float(np.max(np.abs(arr))) if len(arr) else 0.0
    dur = len(arr) / float(sr or 16000)
    return arr, rms, peak, dur

def probe_openvino_device(model_dir, ov_cache_dir, dev):
    if dev == "CPU":
        return True
    code = (
        "import openvino_genai as ovg, sys; "
        "ovg.WhisperPipeline(sys.argv[1], sys.argv[2], CACHE_DIR=sys.argv[3], PERFORMANCE_HINT='LATENCY'); "
        "print('OK')"
    )
    flags = 0x08000000 if os.name == "nt" else 0
    try:
        r = subprocess.run(
            [sys.executable, "-c", code, model_dir, dev, ov_cache_dir],
            capture_output=True,
            text=True,
            timeout=45,
            creationflags=flags,
        )
        return r.returncode == 0 and "OK" in r.stdout
    except Exception:
        return False

def resolve_device(model_dir, ov_cache_dir, pref, probe_cache_path):
    if sys.platform == "darwin":
        return "CPU", "CPU (macOS OpenVINO)"
    pref = (pref or "auto").lower()
    if pref == "cpu":
        return "CPU", "CPU"
    target = "GPU.1" if pref == "dgpu" else "GPU.0"
    cache = {}
    if os.path.exists(probe_cache_path):
        try:
            with open(probe_cache_path, "r", encoding="utf-8") as f:
                cache = json.load(f)
        except Exception:
            cache = {}
    if target in cache:
        ok = bool(cache[target])
    else:
        emit_progress("probing", 0.22, f"Checking {target} GPU driver support...")
        ok = probe_openvino_device(model_dir, ov_cache_dir, target)
        cache[target] = ok
        try:
            with open(probe_cache_path, "w", encoding="utf-8") as f:
                json.dump(cache, f)
        except Exception:
            pass
    if ok:
        return target, target
    label = "CPU (OpenVINO Fast)" if target == "GPU.0" else "CPU (GPU fallback)"
    return "CPU", label

def get_pipeline(model_dir, ov_cache_dir, dev):
    key = (model_dir, dev)
    pipe = PIPELINE_CACHE.get(key)
    if pipe is not None:
        return pipe, False
    try:
        import openvino_genai as ovg
    except ImportError as exc:
        raise RuntimeError(
            "OpenVINO GenAI Python package missing — install via: pip3 install openvino-genai huggingface_hub numpy"
        ) from exc
    os.makedirs(ov_cache_dir, exist_ok=True)
    pipe = ovg.WhisperPipeline(model_dir, dev, CACHE_DIR=ov_cache_dir, PERFORMANCE_HINT="LATENCY")
    PIPELINE_CACHE[key] = pipe
    return pipe, True

def fmt_lrc(sec):
    sec = max(0.0, float(sec))
    m = int(sec // 60)
    s = sec - m * 60
    return f"[{m:02d}:{s:05.2f}]"

def clean_chunk_text(txt):
    t = re.sub(r"\[[^\]]*\]|\([^\)]*music[^\)]*\)|♪+", " ", txt or "", flags=re.I)
    t = re.sub(r"\s+", " ", t).strip()
    return t

def is_hallucination(chunks):
    if not chunks:
        return True
    cleaned = [clean_chunk_text(c["text"]) for c in chunks]
    non_empty = [c for c in cleaned if c]
    if not non_empty:
        return True
    lowered = [c.lower().strip(".,!? ") for c in non_empty]
    if all(x in HALLUCINATIONS or len(x) <= 2 for x in lowered):
        return True
    if len(lowered) >= 4:
        counts = {}
        for x in lowered:
            counts[x] = counts.get(x, 0) + 1
        top_count = max(counts.values())
        if top_count >= max(4, int(len(lowered) * 0.7)):
            return True
    return False

def filter_chunks(raw_chunks):
    out = []
    seen_streak = 0
    prev_norm = ""
    for ch in raw_chunks:
        txt = clean_chunk_text(ch.get("text", ""))
        if not txt:
            continue
        norm = txt.lower().strip(".,!? ")
        if norm in HALLUCINATIONS and len(raw_chunks) > 2:
            continue
        if norm == prev_norm:
            seen_streak += 1
            if seen_streak >= 2:
                continue
        else:
            seen_streak = 0
            prev_norm = norm
        st = max(0.0, float(ch.get("start_ts", 0.0)))
        en = max(st + 0.2, float(ch.get("end_ts", st + 2.0)))
        out.append({"start": st, "end": en, "text": txt})
    return out

def norm_words(text):
    decomposed = unicodedata.normalize("NFKD", (text or "").lower())
    folded = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return re.findall(r"[^\W_']+(?:'[^\W_']+)*", folded, flags=re.UNICODE)

def align_plain_lyrics(plain_lyrics, chunks, total_dur):
    raw_lines = [ln.strip() for ln in plain_lyrics.splitlines() if ln.strip()]
    if not raw_lines:
        return None
    timed_words = []
    for ch in chunks:
        words = norm_words(ch["text"])
        if not words:
            continue
        span = max(0.15, ch["end"] - ch["start"])
        total_chars = max(1, sum(len(w) for w in words))
        cur = ch["start"]
        for w in words:
            dur = span * (len(w) / total_chars)
            timed_words.append((cur, w))
            cur += dur
    if not timed_words:
        return None

    spoken_words = [tw[1] for tw in timed_words]
    line_word_lists = [norm_words(ln) for ln in raw_lines]
    flat_target = []
    line_ranges = []
    for li, wl in enumerate(line_word_lists):
        start_idx = len(flat_target)
        for w in wl:
            flat_target.append((li, w))
        line_ranges.append((start_idx, len(flat_target)))

    target_words = [x[1] for x in flat_target]
    if not target_words:
        return None

    matcher = difflib.SequenceMatcher(None, target_words, spoken_words, autojunk=False)
    line_hits = {}
    for block in matcher.get_matching_blocks():
        if block.size == 0:
            continue
        for k in range(block.size):
            t_idx = block.a + k
            s_idx = block.b + k
            li = flat_target[t_idx][0]
            if li not in line_hits:
                line_hits[li] = timed_words[s_idx][0]

    # Secondary fuzzy pass for any unmatched lines against remaining monotonic slice
    n_lines = len(raw_lines)
    anchors = sorted(line_hits.items())
    if len(anchors) < max(2, n_lines // 6):
        # Too few word matches (e.g. instrumental or mismatched language): spread within active vocal span
        first_t = chunks[0]["start"]
        last_t = max(first_t + 1.0, chunks[-1]["end"])
        step = (last_t - first_t) / max(1, n_lines)
        times = [first_t + i * step for i in range(n_lines)]
    else:
        times = [line_hits.get(i) for i in range(n_lines)]
        # Interpolate gaps monotonically
        last_known = None
        for i in range(n_lines):
            if times[i] is not None:
                last_known = i
                continue
            next_known = None
            for j in range(i + 1, n_lines):
                if times[j] is not None:
                    next_known = j
                    break
            if last_known is None and next_known is not None:
                gap = next_known - i
                times[i] = max(0.0, times[next_known] - gap * 2.4)
            elif last_known is not None and next_known is None:
                end_bound = min(total_dur, chunks[-1]["end"] + 2.0) if total_dur > 5 else times[last_known] + 3.0 * (n_lines - last_known)
                rem = max(1, n_lines - last_known)
                step = max(0.4, min(4.0, (end_bound - times[last_known]) / rem))
                times[i] = times[last_known] + (i - last_known) * step
            elif last_known is not None and next_known is not None:
                frac = (i - last_known) / float(next_known - last_known)
                times[i] = times[last_known] + frac * (times[next_known] - times[last_known])
            else:
                times[i] = i * 3.0

    # Ensure strictly non-decreasing timestamps
    out_lines = []
    prev_t = -0.2
    for i, ln in enumerate(raw_lines):
        t = max(prev_t + 0.15, float(times[i]))
        prev_t = t
        out_lines.append(f"{fmt_lrc(t)} {ln}")
    return "\n".join(out_lines)

def build_transcribed_lrc(chunks):
    lines = []
    plain = []
    prev_t = -0.2
    for ch in chunks:
        txt = ch["text"].strip()
        if not txt:
            continue
        # Split long segments cleanly on punctuation or midpoint
        parts = [txt]
        if len(txt) > 68:
            sub = re.split(r"(?<=[,;?!.])\s+", txt)
            if len(sub) > 1:
                parts = [p.strip() for p in sub if p.strip()]
            else:
                words = txt.split()
                mid = max(1, len(words) // 2)
                parts = [" ".join(words[:mid]), " ".join(words[mid:])]
        span = max(0.4, ch["end"] - ch["start"])
        total_len = max(1, sum(len(p) for p in parts))
        cur_t = ch["start"]
        for p in parts:
            t = max(prev_t + 0.15, cur_t)
            prev_t = t
            lines.append(f"{fmt_lrc(t)} {p}")
            plain.append(p)
            cur_t += span * (len(p) / total_len)
    return "\n".join(lines), "\n".join(plain)

def process_request(req):
    wav_path = req["wavPath"]
    model_dir = req["modelDir"]
    model_repo = req["modelRepo"]
    model_name = req.get("modelName", "base")
    device_pref = req.get("device", "auto")
    plain_lyrics = (req.get("plainLyrics") or "").strip()
    probe_cache_path = req["probeCachePath"]
    ov_cache_dir = req.get("ovCacheDir") or os.path.join(os.path.dirname(model_dir), "_ov_cache")

    # Fast-align mode: if plain lyrics already exist and cached Tiny model is present, align 2-3x faster
    fast_dir = req.get("fastAlignModelDir") or ""
    if plain_lyrics and fast_dir and os.path.exists(os.path.join(fast_dir, "openvino_encoder_model.xml")):
        model_dir = fast_dir
        model_name = req.get("fastAlignModelName", "tiny")

    emit_progress("preparing", 0.12, "Analyzing audio energy...")
    arr, rms, peak, dur = find_ffmpeg_wav_pcm(wav_path)
    if rms < 0.0012 or peak < 0.01 or dur < 1.0:
        print(json.dumps({
            "type": "result",
            "status": "instrumental",
            "lrc": None,
            "plainLyrics": "",
            "provider": f"OpenVINO {model_name} (Energy Gate)",
            "reason": "Instrumental or silence detected",
        }), flush=True)
        return

    xml_path = os.path.join(model_dir, "openvino_encoder_model.xml")
    if not os.path.exists(xml_path):
        emit_progress("downloading_model", 0.18, f"Downloading Whisper {model_name} OpenVINO model...")
        from huggingface_hub import snapshot_download
        os.makedirs(model_dir, exist_ok=True)
        snapshot_download(model_repo, local_dir=model_dir)

    dev, dev_label = resolve_device(model_dir, ov_cache_dir, device_pref, probe_cache_path)
    pipe, cold_load = get_pipeline(model_dir, ov_cache_dir, dev)
    cfg = pipe.get_generation_config()
    cfg.return_timestamps = True
    cfg.num_beams = 1
    cfg.max_new_tokens = 192

    sr = 16000
    chunk_samples = 30 * sr
    total_chunks = max(1, (len(arr) + chunk_samples - 1) // chunk_samples)
    raw_chunks = []

    mode_verb = "Aligning" if plain_lyrics else "Transcribing"
    emit_progress("processing", 0.25 if cold_load else 0.2, f"{mode_verb} ({model_name} • {dev_label})...")

    for ci in range(total_chunks):
        s_idx = ci * chunk_samples
        e_idx = min(len(arr), s_idx + chunk_samples)
        slice_arr = np.ascontiguousarray(arr[s_idx:e_idx], dtype=np.float32)
        chunk_dur = len(slice_arr) / float(sr)
        if chunk_dur < 0.8:
            continue

        c_rms = float(np.sqrt(np.mean(slice_arr * slice_arr)))
        c_peak = float(np.max(np.abs(slice_arr)))
        offset_sec = s_idx / float(sr)

        if c_rms >= 0.0012 and c_peak >= 0.008:
            res = pipe.generate(slice_arr, cfg)
            c_list = getattr(res, "chunks", None) or []
            if c_list:
                for c in c_list:
                    st = offset_sec + max(0.0, min(chunk_dur, float(getattr(c, "start_ts", 0.0))))
                    en = offset_sec + max(0.0, min(chunk_dur, float(getattr(c, "end_ts", chunk_dur))))
                    raw_chunks.append({"start_ts": st, "end_ts": max(st + 0.2, en), "text": str(getattr(c, "text", ""))})
            elif getattr(res, "texts", None):
                txt_joined = " ".join(res.texts).strip()
                if txt_joined:
                    raw_chunks.append({"start_ts": offset_sec, "end_ts": offset_sec + chunk_dur, "text": txt_joined})

        prog = 0.25 + 0.65 * ((ci + 1) / float(total_chunks))
        partial_filtered = filter_chunks(raw_chunks)
        partial_lrc = None
        if partial_filtered and not is_hallucination(partial_filtered):
            if plain_lyrics:
                if ci + 1 == total_chunks:
                    partial_lrc = align_plain_lyrics(plain_lyrics, partial_filtered, dur)
            else:
                partial_lrc, _ = build_transcribed_lrc(partial_filtered)
        emit_progress("processing", prog, f"{mode_verb} ({ci + 1}/{total_chunks} • {model_name})...", partial_lrc)

    filtered = filter_chunks(raw_chunks)
    if is_hallucination(filtered):
        print(json.dumps({
            "type": "result",
            "status": "instrumental",
            "lrc": None,
            "plainLyrics": "",
            "provider": f"OpenVINO {model_name} ({dev_label})",
            "reason": "Instrumental / No vocals detected",
        }), flush=True)
        return

    emit_progress("formatting", 0.94, "Finalizing synced .lrc timestamps...")
    if plain_lyrics:
        aligned_lrc = align_plain_lyrics(plain_lyrics, filtered, dur)
        if aligned_lrc:
            print(json.dumps({
                "type": "result",
                "status": "ai_synced",
                "lrc": aligned_lrc,
                "plainLyrics": plain_lyrics,
                "provider": f"OpenVINO {model_name} ({dev_label})",
            }, ensure_ascii=False), flush=True)
            return

    lrc, plain_out = build_transcribed_lrc(filtered)
    if not lrc.strip():
        print(json.dumps({
            "type": "result",
            "status": "instrumental",
            "lrc": None,
            "plainLyrics": "",
            "provider": f"OpenVINO {model_name} ({dev_label})",
            "reason": "Instrumental / No vocals detected",
        }, ensure_ascii=False), flush=True)
        return

    print(json.dumps({
        "type": "result",
        "status": "ai_generated",
        "lrc": lrc,
        "plainLyrics": plain_out,
        "provider": f"OpenVINO {model_name} ({dev_label})",
    }, ensure_ascii=False), flush=True)

def main():
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            process_request(req)
        except Exception as exc:
            print(json.dumps({
                "type": "error",
                "message": str(exc),
            }, ensure_ascii=False), flush=True)

if __name__ == "__main__":
    main()
"#;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AiLyricsStatusEvent {
    pub track_id: String,
    pub stage: String,
    pub progress: f32,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub partial_lrc: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum WorkerStreamMsg {
    Progress {
        stage: String,
        progress: f32,
        message: String,
        #[serde(rename = "partialLrc", default)]
        partial_lrc: Option<String>,
    },
    Result {
        status: String,
        lrc: Option<String>,
        #[serde(rename = "plainLyrics", default)]
        plain_lyrics: String,
        provider: Option<String>,
        reason: Option<String>,
    },
    Error {
        message: String,
    },
}

struct PersistentWorker {
    _child: Child,
    stdin: ChildStdin,
    stdout_lines: Lines<BufReader<ChildStdout>>,
    stderr_tail: Arc<StdMutex<VecDeque<String>>>,
}

pub struct AiLyricsManager {
    pub models_root: PathBuf,
    pub ov_cache_dir: PathBuf,
    pub temp_dir: PathBuf,
    pub worker_path: PathBuf,
    pub probe_cache_path: PathBuf,
    pub active_jobs: Mutex<HashSet<String>>,
    worker: Mutex<Option<PersistentWorker>>,
}

impl AiLyricsManager {
    pub fn new(app_data_dir: &Path) -> Result<Self, String> {
        let models_root = app_data_dir.join("models");
        let ov_cache_dir = app_data_dir.join("ov_cache");
        let temp_dir = app_data_dir.join("ai_lyrics_tmp");
        fs::create_dir_all(&models_root).map_err(|e| e.to_string())?;
        fs::create_dir_all(&ov_cache_dir).map_err(|e| e.to_string())?;
        fs::create_dir_all(&temp_dir).map_err(|e| e.to_string())?;
        let worker_path = app_data_dir.join("ai_lyrics_worker.py");
        let probe_cache_path = app_data_dir.join("ai_device_probe.json");

        let needs_write = match fs::read_to_string(&worker_path) {
            Ok(existing) => existing != AI_LYRICS_WORKER_PY,
            Err(_) => true,
        };
        if needs_write {
            fs::write(&worker_path, AI_LYRICS_WORKER_PY).map_err(|e| e.to_string())?;
        }

        Ok(Self {
            models_root,
            ov_cache_dir,
            temp_dir,
            worker_path,
            probe_cache_path,
            active_jobs: Mutex::new(HashSet::new()),
            worker: Mutex::new(None),
        })
    }

    fn spawn_worker(&self) -> Result<PersistentWorker, String> {
        let py_bin = crate::stream::locate_python().unwrap_or_else(|| {
            if cfg!(windows) {
                "python".to_string()
            } else {
                "python3".to_string()
            }
        });
        let mut py_cmd = Command::new(&py_bin);
        py_cmd
            .arg("-u")
            .arg(&self.worker_path)
            .env("PYTHONUTF8", "1")
            .env("PYTHONIOENCODING", "utf-8")
            .kill_on_drop(true)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        py_cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = py_cmd
            .spawn()
            .map_err(|e| format!("Failed to launch Python AI worker: {}", e))?;

        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| "Missing AI worker stdin".to_string())?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "Missing AI worker stdout".to_string())?;
        let stderr_tail = Arc::new(StdMutex::new(VecDeque::with_capacity(30)));
        if let Some(stderr) = child.stderr.take() {
            let tail_clone = Arc::clone(&stderr_tail);
            tokio::spawn(async move {
                let mut err_lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = err_lines.next_line().await {
                    if let Ok(mut guard) = tail_clone.lock() {
                        if guard.len() >= 30 {
                            guard.pop_front();
                        }
                        guard.push_back(line);
                    }
                }
            });
        }

        Ok(PersistentWorker {
            _child: child,
            stdin,
            stdout_lines: BufReader::new(stdout).lines(),
            stderr_tail,
        })
    }

    fn model_repo_and_dir(&self, model_name: &str) -> (&'static str, &'static str, PathBuf) {
        match model_name.trim().to_lowercase().as_str() {
            "tiny" => (
                "tiny",
                "OpenVINO/whisper-tiny-fp16-ov",
                self.models_root.join("whisper-tiny-fp16-ov"),
            ),
            "small" => (
                "small",
                "OpenVINO/whisper-small-fp16-ov",
                self.models_root.join("whisper-small-fp16-ov"),
            ),
            _ => (
                "base",
                "OpenVINO/whisper-base-fp16-ov",
                self.models_root.join("whisper-base-fp16-ov"),
            ),
        }
    }

    pub async fn generate_for_track<F>(
        &self,
        state: &AppState,
        stream_engine: &StreamEngine,
        track: &Track,
        plain_lyrics: String,
        force_regenerate: bool,
        mut on_progress: F,
    ) -> Result<LyricsResult, String>
    where
        F: FnMut(AiLyricsStatusEvent),
    {
        let cache_key = AppState::ai_lyrics_key(track);
        if !force_regenerate {
            if let Some(cached) = state.get_cached_ai_lyrics(&cache_key) {
                return Ok(LyricsResult {
                    synced_lyrics: cached.lrc,
                    plain_lyrics: cached.plain_lyrics,
                    source: cached.source,
                    provider: Some(cached.provider),
                });
            }
        }

        {
            let mut active = self.active_jobs.lock().await;
            if active.contains(&cache_key) {
                return Err("AI lyrics generation already in progress for this track".to_string());
            }
            active.insert(cache_key.clone());
        }

        let res = self
            .run_pipeline(state, stream_engine, track, &cache_key, &plain_lyrics, &mut on_progress)
            .await;

        {
            let mut active = self.active_jobs.lock().await;
            active.remove(&cache_key);
        }

        res
    }

    async fn run_pipeline<F>(
        &self,
        state: &AppState,
        stream_engine: &StreamEngine,
        track: &Track,
        cache_key: &str,
        plain_lyrics: &str,
        on_progress: &mut F,
    ) -> Result<LyricsResult, String>
    where
        F: FnMut(AiLyricsStatusEvent),
    {
        on_progress(AiLyricsStatusEvent {
            track_id: track.id.clone(),
            stage: "preparing".to_string(),
            progress: 0.05,
            message: if plain_lyrics.trim().is_empty() {
                "Acquiring audio & checking Genius for lyrics...".to_string()
            } else {
                "Acquiring track audio for AI analysis...".to_string()
            },
            partial_lrc: None,
        });

        let (device_pref, model_pref, user_token) = {
            let guard = state.store.lock().map_err(|e| e.to_string())?;
            (
                guard.settings.ai_lyrics_device.clone(),
                guard.settings.ai_lyrics_model.clone(),
                guard.session.music_user_token.clone(),
            )
        };

        let job_id = uuid::Uuid::new_v4().to_string();
        let wav_path = self.temp_dir.join(format!("ai_{}.wav", job_id));
        let mut temp_download: Option<PathBuf> = None;

        let need_genius = plain_lyrics.trim().is_empty();
        let audio_fut = Self::resolve_audio_input(
            state,
            stream_engine,
            track,
            user_token.as_deref(),
            &self.temp_dir,
            &job_id,
            &mut temp_download,
        );
        let genius_fut = async {
            if need_genius {
                apple_api::get_genius_lyrics(&state.http, &track.artist, &track.title)
                    .await
                    .ok()
                    .flatten()
            } else {
                None
            }
        };

        let (audio_res, genius_opt) = tokio::join!(audio_fut, genius_fut);
        let audio_input: String = audio_res?;

        let (resolved_plain, from_genius) = match genius_opt {
            Some(g) if !g.plain_lyrics.trim().is_empty() => (g.plain_lyrics, true),
            _ => (plain_lyrics.to_string(), false),
        };

        on_progress(AiLyricsStatusEvent {
            track_id: track.id.clone(),
            stage: "preparing".to_string(),
            progress: 0.1,
            message: if from_genius {
                "Found Genius lyrics — decoding audio to sync timestamps...".to_string()
            } else {
                "Decoding 16 kHz mono WAV via FFmpeg...".to_string()
            },
            partial_lrc: None,
        });

        let ff_bin = crate::library::locate_ffmpeg();
        let mut ff_cmd = Command::new(&ff_bin);
        ff_cmd
            .args([
                "-y",
                "-loglevel",
                "error",
                "-threads",
                "0",
                "-i",
                &audio_input,
                "-map",
                "0:a:0",
                "-vn",
                "-ac",
                "1",
                "-ar",
                "16000",
                "-c:a",
                "pcm_s16le",
            ])
            .arg(&wav_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        ff_cmd.creation_flags(CREATE_NO_WINDOW);

        let ff_out = ff_cmd
            .output()
            .await
            .map_err(|e| format!("Failed to start ffmpeg: {}", e))?;
        if !ff_out.status.success() || !wav_path.exists() {
            if let Some(ref tmp) = temp_download {
                let _ = fs::remove_file(tmp);
            }
            let _ = fs::remove_file(&wav_path);
            let stderr = String::from_utf8_lossy(&ff_out.stderr);
            return Err(format!("FFmpeg decode failed: {}", stderr.trim()));
        }

        let (model_name, model_repo, model_dir) = self.model_repo_and_dir(&model_pref);
        let (fast_name, _, fast_dir) = self.model_repo_and_dir("tiny");
        let req_json = serde_json::json!({
            "wavPath": wav_path.to_string_lossy().to_string(),
            "modelDir": model_dir.to_string_lossy().to_string(),
            "modelRepo": model_repo,
            "modelName": model_name,
            "fastAlignModelDir": fast_dir.to_string_lossy().to_string(),
            "fastAlignModelName": fast_name,
            "ovCacheDir": self.ov_cache_dir.to_string_lossy().to_string(),
            "device": device_pref,
            "plainLyrics": resolved_plain,
            "probeCachePath": self.probe_cache_path.to_string_lossy().to_string(),
        });

        let mut final_result: Option<(String, Option<String>, String, Option<String>, Option<String>)> = None;
        let mut worker_error: Option<String> = None;
        let mut stderr_snapshot = String::new();

        {
            let mut worker_guard = self.worker.lock().await;
            if worker_guard.is_none() {
                *worker_guard = Some(self.spawn_worker()?);
            }
            let mut req_line = req_json.to_string();
            req_line.push('\n');

            if let Some(w) = worker_guard.as_mut() {
                if w.stdin.write_all(req_line.as_bytes()).await.is_err()
                    || w.stdin.flush().await.is_err()
                {
                    *worker_guard = Some(self.spawn_worker()?);
                    if let Some(w2) = worker_guard.as_mut() {
                        w2.stdin
                            .write_all(req_line.as_bytes())
                            .await
                            .map_err(|e| format!("Failed writing AI worker request: {}", e))?;
                        w2.stdin
                            .flush()
                            .await
                            .map_err(|e| format!("Failed flushing AI worker stdin: {}", e))?;
                    }
                }
            }

            if let Some(w) = worker_guard.as_mut() {
                loop {
                    match w.stdout_lines.next_line().await {
                        Ok(Some(line)) => {
                            let trimmed = line.trim();
                            if trimmed.is_empty() {
                                continue;
                            }
                            if let Ok(msg) = serde_json::from_str::<WorkerStreamMsg>(trimmed) {
                                match msg {
                                    WorkerStreamMsg::Progress {
                                        stage,
                                        progress,
                                        message,
                                        partial_lrc,
                                    } => {
                                        on_progress(AiLyricsStatusEvent {
                                            track_id: track.id.clone(),
                                            stage,
                                            progress,
                                            message,
                                            partial_lrc,
                                        });
                                    }
                                    WorkerStreamMsg::Result {
                                        status,
                                        lrc,
                                        plain_lyrics: p_txt,
                                        provider,
                                        reason,
                                    } => {
                                        final_result = Some((status, lrc, p_txt, provider, reason));
                                        break;
                                    }
                                    WorkerStreamMsg::Error { message } => {
                                        worker_error = Some(message);
                                        break;
                                    }
                                }
                            }
                        }
                        Ok(None) | Err(_) => {
                            if let Ok(guard) = w.stderr_tail.lock() {
                                stderr_snapshot = guard.iter().cloned().collect::<Vec<_>>().join(" | ");
                            }
                            *worker_guard = None;
                            break;
                        }
                    }
                }
            }
        }

        let _ = fs::remove_file(&wav_path);
        if let Some(ref tmp) = temp_download {
            let _ = fs::remove_file(tmp);
        }

        if let Some(err_msg) = worker_error {
            return Err(format!("AI lyrics error: {}", err_msg));
        }

        let (status, lrc, out_plain, provider, reason) = match final_result {
            Some(r) => r,
            None => {
                return Err(format!(
                    "AI lyrics worker exited without result{}",
                    if stderr_snapshot.is_empty() {
                        String::new()
                    } else {
                        format!(": {}", stderr_snapshot)
                    }
                ));
            }
        };

        let final_plain = if status == "instrumental" {
            reason.unwrap_or_else(|| "Instrumental / No vocals detected".to_string())
        } else {
            out_plain
        };
        let base_prov = provider.unwrap_or_else(|| format!("OpenVINO {}", model_name));
        let prov_label = if from_genius && status == "ai_synced" {
            format!("Genius + {}", base_prov)
        } else {
            base_prov
        };

        let entry = AiLyricsCacheEntry {
            key: cache_key.to_string(),
            lrc: lrc.clone(),
            plain_lyrics: final_plain.clone(),
            source: status.clone(),
            provider: prov_label.clone(),
            created_at: now_unix(),
        };
        state.save_cached_ai_lyrics(entry)?;

        Ok(LyricsResult {
            synced_lyrics: lrc,
            plain_lyrics: final_plain,
            source: status,
            provider: Some(prov_label),
        })
    }

    async fn resolve_audio_input(
        state: &AppState,
        stream_engine: &StreamEngine,
        track: &Track,
        user_token: Option<&str>,
        temp_dir: &Path,
        job_id: &str,
        temp_download: &mut Option<PathBuf>,
    ) -> Result<String, String> {
        if let Some(ref p) = track.audio_path {
            if Path::new(p).exists() {
                return Ok(p.clone());
            }
        }

        // Reuse a local/uploaded file with the same track_key if present in library
        if !track.track_key.is_empty() {
            let local_match = state.store.lock().ok().and_then(|guard| {
                guard
                    .tracks
                    .iter()
                    .find(|t| {
                        t.track_key == track.track_key
                            && t.audio_path
                                .as_deref()
                                .map(|p| Path::new(p).exists())
                                .unwrap_or(false)
                    })
                    .and_then(|t| t.audio_path.clone())
            });
            if let Some(local_path) = local_match {
                return Ok(local_path);
            }
        }

        let mut cloud_err: Option<String> = None;
        if is_cloud_upload_track(track) {
            if let Some(tok) = user_token.filter(|t| !t.trim().is_empty()) {
                match apple_api::resolve_cloud_upload_url(&state.http, &track.id, tok).await {
                    Ok((url, _dur, _name)) => {
                        if let Ok(resp) = state.http.get(&url).send().await {
                            if let Ok(bytes) = resp.bytes().await {
                                if !bytes.is_empty() {
                                    let dl_path = temp_dir.join(format!("cloud_{}.m4a", job_id));
                                    if fs::write(&dl_path, &bytes).is_ok() {
                                        *temp_download = Some(dl_path.clone());
                                        return Ok(dl_path.to_string_lossy().to_string());
                                    }
                                }
                            }
                        }
                    }
                    Err(e) => {
                        cloud_err = Some(e);
                    }
                }
            } else {
                cloud_err = Some("Sign in to access cloud upload audio".to_string());
            }
        }

        let stream_artist = if track.artist.eq_ignore_ascii_case("Unknown Artist") {
            ""
        } else {
            track.artist.as_str()
        };
        if let Ok(resolved) = stream_engine
            .resolve_full_stream(stream_artist, &track.title)
            .await
        {
            return Ok(resolved.proxy_url);
        }

        if let Some(ref prev) = track.preview_url {
            if !prev.trim().is_empty() {
                return Ok(prev.clone());
            }
        }

        Err(cloud_err.unwrap_or_else(|| "Could not obtain audio source for this track".to_string()))
    }
}

pub(crate) fn is_cloud_upload_track(track: &Track) -> bool {
    if track.source_type == "cloud_upload" {
        return true;
    }
    let has_catalog = track
        .remote_id
        .as_deref()
        .map(|s| !s.is_empty() && !s.starts_with("i.") && !s.starts_with("l."))
        .unwrap_or(false);
    track.id.starts_with("am-i.") && !has_catalog
}

#[cfg(test)]
pub fn format_lrc_timestamp(seconds: f64) -> String {
    let s = seconds.max(0.0);
    let mins = (s / 60.0).floor() as u64;
    let rem = s - (mins as f64) * 60.0;
    format!("[{:02}:{:05.2}]", mins, rem)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_format_lrc_timestamp() {
        assert_eq!(format_lrc_timestamp(0.0), "[00:00.00]");
        assert_eq!(format_lrc_timestamp(65.42), "[01:05.42]");
        assert_eq!(format_lrc_timestamp(-2.5), "[00:00.00]");
    }

    #[test]
    fn test_is_cloud_upload_track_distinguishes_apple_music_library_tracks() {
        let apple_catalog_in_library = Track {
            id: "am-i.V2aB3cD".to_string(),
            title: "Attracted To You".to_string(),
            artist: "PinkPantheress".to_string(),
            album: "Attracted To You - Single".to_string(),
            duration: 67,
            source_type: "musickit".to_string(),
            audio_path: None,
            preview_url: None,
            artwork_path: None,
            artwork_url: None,
            remote_id: Some("1609123456".to_string()),
            explicit: false,
            track_number: Some(1),
            album_key: "pinkpantheress::attracted to you single".to_string(),
            track_key: "pinkpantheress::attracted to you".to_string(),
            added_at: None,
        };
        assert!(!is_cloud_upload_track(&apple_catalog_in_library));

        let cloud_upload = Track {
            id: "am-i.Z9yX8wV".to_string(),
            source_type: "cloud_upload".to_string(),
            remote_id: Some("i.Z9yX8wV".to_string()),
            ..apple_catalog_in_library.clone()
        };
        assert!(is_cloud_upload_track(&cloud_upload));
    }

    #[test]
    fn test_worker_stream_partial_lrc_deserialization() {
        let json_str = r#"{"type":"progress","stage":"processing","progress":0.4,"message":"Transcribing (1/4)...","partialLrc":"[00:01.20] Hello world"}"#;
        let msg: WorkerStreamMsg = serde_json::from_str(json_str).expect("parse partial progress");
        match msg {
            WorkerStreamMsg::Progress { partial_lrc, .. } => {
                assert_eq!(partial_lrc.as_deref(), Some("[00:01.20] Hello world"));
            }
            _ => panic!("expected progress"),
        }
    }
}
