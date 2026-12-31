#![cfg(target_os = "macos")]

use crate::apple_api;
use std::collections::HashMap;
use std::ffi::{c_char, CStr, CString};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use tauri::{AppHandle, Emitter};

#[repr(C)]
struct AmMacPlayerState {
    play_seq: u64,
    state: i32,
    is_playing: i32,
    time: f64,
    dur: f64,
    err: [c_char; 256],
}

type AmLicenseCb = extern "C" fn(
    play_seq: u64,
    key_uri: *const c_char,
    spc_data: *const u8,
    spc_len: usize,
    out_ckc_data: *mut *mut u8,
    out_ckc_len: *mut usize,
    out_err: *mut c_char,
    out_err_cap: usize,
) -> i32;

type AmFreeCb = extern "C" fn(ptr: *mut u8, len: usize);

extern "C" {
    fn am_mac_player_init(license_cb: AmLicenseCb, free_cb: AmFreeCb);
    fn am_mac_player_play(
        play_seq: u64,
        url_cstr: *const c_char,
        cert_data: *const u8,
        cert_len: usize,
        volume: f64,
        duration_hint: f64,
    );
    fn am_mac_player_control(action_cstr: *const c_char, value: f64);
    fn am_mac_player_get_state(out_state: *mut AmMacPlayerState);
}

#[derive(Clone)]
struct ActiveLicenseContext {
    play_seq: u64,
    http: reqwest::Client,
    rt: tokio::runtime::Handle,
    license_url: String,
    user_token: String,
    song_id: String,
    is_library: bool,
}

static LICENSE_CTX: OnceLock<Mutex<Option<ActiveLicenseContext>>> = OnceLock::new();

fn license_ctx_store() -> &'static Mutex<Option<ActiveLicenseContext>> {
    LICENSE_CTX.get_or_init(|| Mutex::new(None))
}

fn write_c_err(out_err: *mut c_char, out_err_cap: usize, msg: &str) {
    if out_err.is_null() || out_err_cap == 0 {
        return;
    }
    let max_bytes = out_err_cap.saturating_sub(1);
    let mut clean = String::with_capacity(msg.len().min(max_bytes));
    for c in msg.chars() {
        let ch = if c == '\0' { ' ' } else { c };
        if clean.len() + ch.len_utf8() > max_bytes {
            break;
        }
        clean.push(ch);
    }
    let bytes = clean.as_bytes();
    unsafe {
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), out_err as *mut u8, bytes.len());
        *out_err.add(bytes.len()) = 0;
    }
}

extern "C" fn rust_fairplay_license_cb(
    play_seq: u64,
    key_uri: *const c_char,
    spc_data: *const u8,
    spc_len: usize,
    out_ckc_data: *mut *mut u8,
    out_ckc_len: *mut usize,
    out_err: *mut c_char,
    out_err_cap: usize,
) -> i32 {
    if key_uri.is_null() || spc_data.is_null() || spc_len == 0 || out_ckc_data.is_null() || out_ckc_len.is_null() {
        write_c_err(out_err, out_err_cap, "Invalid FairPlay license callback arguments");
        return -1;
    }

    let uri_str = match unsafe { CStr::from_ptr(key_uri) }.to_str() {
        Ok(s) => s.to_string(),
        Err(_) => {
            write_c_err(out_err, out_err_cap, "Non-UTF8 FairPlay key URI");
            return -2;
        }
    };

    let spc_slice = unsafe { std::slice::from_raw_parts(spc_data, spc_len) };

    let ctx_opt = {
        let guard = match license_ctx_store().lock() {
            Ok(g) => g,
            Err(_) => {
                write_c_err(out_err, out_err_cap, "License context lock poisoned");
                return -3;
            }
        };
        guard.clone()
    };

    let Some(ctx) = ctx_opt else {
        write_c_err(out_err, out_err_cap, "No active FairPlay license context");
        return -4;
    };

    if ctx.play_seq != play_seq {
        write_c_err(out_err, out_err_cap, "Superseded track license request");
        return -5;
    }

    let res = ctx.rt.block_on(apple_api::acquire_fairplay_license(
        &ctx.http,
        &ctx.license_url,
        &ctx.user_token,
        &ctx.song_id,
        &uri_str,
        spc_slice,
        ctx.is_library,
    ));

    match res {
        Ok(ckc) if !ckc.is_empty() => {
            let boxed = ckc.into_boxed_slice();
            let len = boxed.len();
            let raw = Box::into_raw(boxed) as *mut u8;
            unsafe {
                *out_ckc_data = raw;
                *out_ckc_len = len;
            }
            0
        }
        Ok(_) => {
            write_c_err(out_err, out_err_cap, "Empty FairPlay CKC returned");
            -6
        }
        Err(e) => {
            write_c_err(out_err, out_err_cap, &e);
            -7
        }
    }
}

extern "C" fn rust_fairplay_free_cb(ptr: *mut u8, len: usize) {
    if ptr.is_null() || len == 0 {
        return;
    }
    unsafe {
        let slice_ptr = std::ptr::slice_from_raw_parts_mut(ptr, len);
        let _ = Box::from_raw(slice_ptr);
    }
}

pub struct MacosPlayerManager {
    app: AppHandle,
    diag_dir: PathBuf,
    play_seq: Arc<AtomicU64>,
    authorized: Arc<AtomicBool>,
    resolving: Arc<AtomicBool>,
    last_sig: Arc<Mutex<String>>,
    last_diag_sig: Arc<Mutex<String>>,
    cert_cache: Arc<Mutex<HashMap<String, Vec<u8>>>>,
}

impl MacosPlayerManager {
    pub fn new(app: AppHandle, diag_dir: PathBuf, initial_authorized: bool) -> Self {
        unsafe {
            am_mac_player_init(rust_fairplay_license_cb, rust_fairplay_free_cb);
        }

        let play_seq = Arc::new(AtomicU64::new(0));
        let authorized = Arc::new(AtomicBool::new(initial_authorized));
        let resolving = Arc::new(AtomicBool::new(false));
        let last_sig = Arc::new(Mutex::new(String::new()));
        let last_diag_sig = Arc::new(Mutex::new(String::new()));
        let cert_cache = Arc::new(Mutex::new(HashMap::new()));

        let mgr = Self {
            app: app.clone(),
            diag_dir: diag_dir.clone(),
            play_seq: Arc::clone(&play_seq),
            authorized: Arc::clone(&authorized),
            resolving: Arc::clone(&resolving),
            last_sig: Arc::clone(&last_sig),
            last_diag_sig: Arc::clone(&last_diag_sig),
            cert_cache,
        };

        tauri::async_runtime::spawn(async move {
            loop {
                let is_resolving = resolving.load(Ordering::SeqCst);
                let mut snap = AmMacPlayerState {
                    play_seq: 0,
                    state: 0,
                    is_playing: 0,
                    time: 0.0,
                    dur: 0.0,
                    err: [0; 256],
                };
                unsafe {
                    am_mac_player_get_state(&mut snap);
                }

                let active_seq = play_seq.load(Ordering::SeqCst);
                let active_playing = snap.is_playing != 0 || snap.state == 1 || snap.state == 2 || snap.state == 6;

                // Only emit snapshots belonging to the current playback sequence.
                if !is_resolving && (snap.play_seq == active_seq || active_seq == 0) && active_seq > 0 {
                    let raw_err = unsafe { CStr::from_ptr(snap.err.as_ptr()) }
                        .to_string_lossy()
                        .trim()
                        .to_string();
                    let err_val: Option<String> = if raw_err.is_empty() {
                        None
                    } else if raw_err.starts_with("PLAYBACK_ERROR:") {
                        Some(raw_err)
                    } else {
                        Some(format!("PLAYBACK_ERROR:{}", raw_err))
                    };

                    let auth = authorized.load(Ordering::SeqCst);
                    let pb_type = if snap.state != 0 || snap.dur > 0.0 { 3 } else { 0 };
                    let time_r = (snap.time * 100.0).round() / 100.0;
                    let dur_r = (snap.dur * 100.0).round() / 100.0;
                    let payload = serde_json::json!({
                        "ready": true,
                        "authorized": auth,
                        "isPlaying": snap.is_playing != 0,
                        "time": time_r,
                        "dur": dur_r,
                        "state": snap.state,
                        "playbackType": pb_type,
                        "drm": "com.apple.fps:native-avplayer",
                        "drmErr": serde_json::Value::Null,
                        "hasSub": auth,
                        "docType": "native",
                        "err": err_val,
                    });
                    let diag_key = format!(
                        "{}:{}:{}:{}:{}:{}:{}",
                        active_seq,
                        auth,
                        snap.state,
                        snap.is_playing,
                        pb_type,
                        snap.time >= 0.5,
                        err_val.as_deref().unwrap_or("")
                    );
                    emit_and_log(&app, &diag_dir, &last_sig, &last_diag_sig, &diag_key, payload, false);
                }

                let delay_ms = if active_playing || is_resolving { 250 } else { 1500 };
                tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
            }
        });

        mgr
    }

    pub fn emit_status(&self, authorized: bool) {
        self.authorized.store(authorized, Ordering::SeqCst);
        let payload = serde_json::json!({
            "ready": true,
            "authorized": authorized,
            "isPlaying": false,
            "time": 0,
            "dur": 0,
            "state": 0,
            "playbackType": 0,
            "drm": "com.apple.fps:native-avplayer",
            "drmErr": serde_json::Value::Null,
            "hasSub": authorized,
            "docType": "native",
            "err": serde_json::Value::Null,
        });
        let diag_key = format!("status:{}", authorized);
        emit_and_log(
            &self.app,
            &self.diag_dir,
            &self.last_sig,
            &self.last_diag_sig,
            &diag_key,
            payload,
            true,
        );
    }

    pub fn play(
        &self,
        http: reqwest::Client,
        user_token: Option<String>,
        storefront: String,
        catalog_id: Option<String>,
        library_id: Option<String>,
        title: Option<String>,
        artist: Option<String>,
        volume: f64,
    ) -> Result<(), String> {
        let tok = user_token.unwrap_or_default().trim().to_string();
        if tok.len() < 20 {
            self.authorized.store(false, Ordering::SeqCst);
            let payload = serde_json::json!({
                "ready": true,
                "authorized": false,
                "isPlaying": false,
                "time": 0,
                "dur": 0,
                "state": 0,
                "playbackType": 0,
                "drm": "com.apple.fps:native-avplayer",
                "drmErr": serde_json::Value::Null,
                "hasSub": false,
                "docType": "native",
                "err": "NOT_AUTHORIZED",
            });
            emit_and_log(
                &self.app,
                &self.diag_dir,
                &self.last_sig,
                &self.last_diag_sig,
                "not_auth",
                payload,
                true,
            );
            return Ok(());
        }

        self.authorized.store(true, Ordering::SeqCst);
        let seq = self.play_seq.fetch_add(1, Ordering::SeqCst) + 1;
        self.resolving.store(true, Ordering::SeqCst);

        // Emit immediate loading state so UI reflects playback start cleanly.
        let loading_payload = serde_json::json!({
            "ready": true,
            "authorized": true,
            "isPlaying": true,
            "time": 0,
            "dur": 0,
            "state": 1,
            "playbackType": 3,
            "drm": "com.apple.fps:native-avplayer",
            "drmErr": serde_json::Value::Null,
            "hasSub": true,
            "docType": "native",
            "err": serde_json::Value::Null,
        });
        let load_diag = format!("load:{}", seq);
        emit_and_log(
            &self.app,
            &self.diag_dir,
            &self.last_sig,
            &self.last_diag_sig,
            &load_diag,
            loading_payload,
            true,
        );

        let app = self.app.clone();
        let diag_dir = self.diag_dir.clone();
        let play_seq = Arc::clone(&self.play_seq);
        let resolving = Arc::clone(&self.resolving);
        let last_sig = Arc::clone(&self.last_sig);
        let last_diag_sig = Arc::clone(&self.last_diag_sig);
        let cert_cache = Arc::clone(&self.cert_cache);

        tauri::async_runtime::spawn(async move {
            let resolved = apple_api::resolve_catalog_playback(
                &http,
                &tok,
                &storefront,
                catalog_id.as_deref(),
                library_id.as_deref(),
                title.as_deref(),
                artist.as_deref(),
            )
            .await;

            if play_seq.load(Ordering::SeqCst) != seq {
                return;
            }

            let info = match resolved {
                Ok(i) => i,
                Err(err_msg) => {
                    resolving.store(false, Ordering::SeqCst);
                    let code = if err_msg == "NOT_AUTHORIZED" {
                        "NOT_AUTHORIZED".to_string()
                    } else {
                        format!("PLAYBACK_ERROR:{}", err_msg)
                    };
                    let err_payload = serde_json::json!({
                        "ready": true,
                        "authorized": err_msg != "NOT_AUTHORIZED",
                        "isPlaying": false,
                        "time": 0,
                        "dur": 0,
                        "state": 0,
                        "playbackType": 0,
                        "drm": "com.apple.fps:native-avplayer",
                        "drmErr": serde_json::Value::Null,
                        "hasSub": err_msg != "NOT_AUTHORIZED",
                        "docType": "native",
                        "err": code,
                    });
                    let err_diag = format!("resolve_err:{}:{}", seq, err_msg);
                    emit_and_log(&app, &diag_dir, &last_sig, &last_diag_sig, &err_diag, err_payload, true);
                    return;
                }
            };

            let cert_bytes = if info.is_encrypted {
                let cert_url = match info.cert_url.as_deref() {
                    Some(u) => u.to_string(),
                    None => {
                        resolving.store(false, Ordering::SeqCst);
                        emit_playback_err(&app, &diag_dir, &last_sig, &last_diag_sig, seq, "Missing FairPlay certificate URL");
                        return;
                    }
                };
                let cached = cert_cache
                    .lock()
                    .ok()
                    .and_then(|map| map.get(&cert_url).cloned());
                match cached {
                    Some(bytes) => bytes,
                    None => match apple_api::fetch_fairplay_cert(&http, &cert_url).await {
                        Ok(bytes) => {
                            if let Ok(mut map) = cert_cache.lock() {
                                map.insert(cert_url, bytes.clone());
                            }
                            bytes
                        }
                        Err(e) => {
                            resolving.store(false, Ordering::SeqCst);
                            emit_playback_err(&app, &diag_dir, &last_sig, &last_diag_sig, seq, &e);
                            return;
                        }
                    },
                }
            } else {
                Vec::new()
            };

            if play_seq.load(Ordering::SeqCst) != seq {
                return;
            }

            if info.is_encrypted {
                let Some(license_url) = info.license_url.clone() else {
                    resolving.store(false, Ordering::SeqCst);
                    emit_playback_err(&app, &diag_dir, &last_sig, &last_diag_sig, seq, "Missing FairPlay license URL");
                    return;
                };
                if let Ok(mut guard) = license_ctx_store().lock() {
                    *guard = Some(ActiveLicenseContext {
                        play_seq: seq,
                        http: http.clone(),
                        rt: tokio::runtime::Handle::current(),
                        license_url,
                        user_token: tok,
                        song_id: info.song_id.clone(),
                        is_library: info.is_library,
                    });
                }
            } else if let Ok(mut guard) = license_ctx_store().lock() {
                *guard = None;
            }

            let Ok(c_url) = CString::new(info.stream_url.as_str()) else {
                resolving.store(false, Ordering::SeqCst);
                emit_playback_err(&app, &diag_dir, &last_sig, &last_diag_sig, seq, "Invalid stream URL");
                return;
            };

            unsafe {
                am_mac_player_play(
                    seq,
                    c_url.as_ptr(),
                    if cert_bytes.is_empty() {
                        std::ptr::null()
                    } else {
                        cert_bytes.as_ptr()
                    },
                    cert_bytes.len(),
                    volume,
                    info.duration_sec,
                );
            }
            resolving.store(false, Ordering::SeqCst);
        });

        Ok(())
    }

    pub fn control(&self, action: &str, value: Option<f64>) {
        if action == "stop" {
            self.stop();
            return;
        }
        if let Ok(c_action) = CString::new(action) {
            unsafe {
                am_mac_player_control(c_action.as_ptr(), value.unwrap_or(0.0));
            }
        }
    }

    pub fn stop(&self) {
        self.play_seq.fetch_add(1, Ordering::SeqCst);
        self.resolving.store(false, Ordering::SeqCst);
        if let Ok(mut guard) = license_ctx_store().lock() {
            *guard = None;
        }
        if let Ok(c_stop) = CString::new("stop") {
            unsafe {
                am_mac_player_control(c_stop.as_ptr(), 0.0);
            }
        }
    }
}

fn emit_playback_err(
    app: &AppHandle,
    diag_dir: &PathBuf,
    last_sig: &Mutex<String>,
    last_diag_sig: &Mutex<String>,
    seq: u64,
    msg: &str,
) {
    let payload = serde_json::json!({
        "ready": true,
        "authorized": true,
        "isPlaying": false,
        "time": 0,
        "dur": 0,
        "state": 0,
        "playbackType": 0,
        "drm": "com.apple.fps:native-avplayer",
        "drmErr": serde_json::Value::Null,
        "hasSub": true,
        "docType": "native",
        "err": format!("PLAYBACK_ERROR:{}", msg),
    });
    let diag_key = format!("err:{}:{}", seq, msg);
    emit_and_log(app, diag_dir, last_sig, last_diag_sig, &diag_key, payload, true);
}

fn emit_and_log(
    app: &AppHandle,
    diag_dir: &PathBuf,
    last_sig: &Mutex<String>,
    last_diag_sig: &Mutex<String>,
    diag_key: &str,
    payload: serde_json::Value,
    force: bool,
) {
    let json_str = serde_json::to_string(&payload).unwrap_or_default();
    if !force {
        if let Ok(mut sig) = last_sig.lock() {
            if *sig == json_str {
                return;
            }
            *sig = json_str.clone();
        }
    } else if let Ok(mut sig) = last_sig.lock() {
        *sig = json_str.clone();
    }

    let should_log = if let Ok(mut dsig) = last_diag_sig.lock() {
        if *dsig != diag_key {
            *dsig = diag_key.to_string();
            true
        } else {
            false
        }
    } else {
        false
    };

    if should_log {
        use std::io::Write;
        let _ = std::fs::create_dir_all(diag_dir);
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(diag_dir.join("apple_web_diag.log"))
        {
            let _ = writeln!(f, "{}", json_str);
        }
    }

    let _ = app.emit("apple-web-state", payload);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fairplay_asset_prefers_highest_cbcp_flavor() {
        let song = serde_json::json!({
            "songId": "6851060788",
            "hls-key-cert-url": "https://s.mzstatic.com/skdtool_2021_certbundle.bin",
            "hls-key-server-url": "https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/acquireWebPlaybackLicense",
            "assets": [
                { "flavor": "34:cbcp64", "URL": "https://aod.example/low.m3u8", "metadata": { "duration": 230000 } },
                { "flavor": "28:ctrp256", "URL": "https://aod.example/wv.m3u8", "metadata": { "duration": 230000 } },
                { "flavor": "30:cbcp256", "URL": "https://aod.example/hq.m3u8", "metadata": { "duration": 230278 } }
            ]
        });
        let info = apple_api::select_fairplay_playback_asset(&song, false).unwrap();
        assert_eq!(info.song_id, "6851060788");
        assert_eq!(info.stream_url, "https://aod.example/hq.m3u8");
        assert!(info.is_encrypted);
        assert!((info.duration_sec - 230.278).abs() < 0.01);
    }

    #[test]
    fn native_avplayer_ffi_smoke_init_and_state() {
        unsafe {
            am_mac_player_init(rust_fairplay_license_cb, rust_fairplay_free_cb);
            let mut st = AmMacPlayerState {
                play_seq: 99,
                state: 99,
                is_playing: 1,
                time: 1.0,
                dur: 1.0,
                err: [0; 256],
            };
            am_mac_player_get_state(&mut st);
            assert_eq!(st.state, 0);
            assert_eq!(st.is_playing, 0);
        }
    }
}
