use serde::Serialize;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager, State};

#[cfg(desktop)]
use tauri_plugin_updater::UpdaterExt;

pub const PLACEHOLDER_PUBKEY: &str = "REPLACE_WITH_TAURI_SIGNING_PUBLIC_KEY";

pub struct PendingUpdate {
    #[cfg(desktop)]
    inner: Mutex<Option<tauri_plugin_updater::Update>>,
    #[cfg(not(desktop))]
    _marker: Mutex<()>,
}

impl Default for PendingUpdate {
    fn default() -> Self {
        Self::new()
    }
}

impl PendingUpdate {
    pub fn new() -> Self {
        Self {
            #[cfg(desktop)]
            inner: Mutex::new(None),
            #[cfg(not(desktop))]
            _marker: Mutex::new(()),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub available: bool,
    pub current_version: String,
    pub version: Option<String>,
    pub date: Option<String>,
    pub body: Option<String>,
    pub not_configured: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateProgressEvent {
    pub stage: String, // "downloading" | "installing" | "installed" | "error"
    pub downloaded: u64,
    pub total: Option<u64>,
    pub percent: Option<u8>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInstallResult {
    pub installed: bool,
    pub needs_relaunch: bool,
    pub version: String,
}

pub fn is_pubkey_configured(pubkey: Option<&str>) -> bool {
    matches!(
        pubkey.map(str::trim),
        Some(key) if !key.is_empty() && key != PLACEHOLDER_PUBKEY
    )
}

fn configured_pubkey(app: &AppHandle) -> Option<String> {
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|v| v.get("pubkey"))
        .and_then(|v| v.as_str())
        .map(str::to_string)
}

fn compute_percent(downloaded: u64, total: Option<u64>) -> Option<u8> {
    total.and_then(|t| {
        if t > 0 {
            Some(((downloaded.saturating_mul(100)) / t).min(100) as u8)
        } else {
            None
        }
    })
}

#[tauri::command]
pub fn get_app_version(app: AppHandle) -> String {
    app.package_info().version.to_string()
}

#[tauri::command]
pub async fn check_for_update(
    app: AppHandle,
    pending: State<'_, PendingUpdate>,
) -> Result<UpdateCheckResult, String> {
    let current_version = app.package_info().version.to_string();
    let pubkey = configured_pubkey(&app);
    if !is_pubkey_configured(pubkey.as_deref()) {
        return Ok(UpdateCheckResult {
            available: false,
            current_version,
            version: None,
            date: None,
            body: None,
            not_configured: true,
        });
    }

    #[cfg(desktop)]
    {
        let updater = app
            .updater()
            .map_err(|e| format!("Failed to initialize updater: {}", e))?;
        let found = updater
            .check()
            .await
            .map_err(|e| format!("Update check failed: {}", e))?;

        match found {
            Some(update) => {
                let result = UpdateCheckResult {
                    available: true,
                    current_version,
                    version: Some(update.version.clone()),
                    date: update.date.map(|d| d.to_string()),
                    body: update.body.clone(),
                    not_configured: false,
                };
                if let Ok(mut guard) = pending.inner.lock() {
                    *guard = Some(update);
                }
                Ok(result)
            }
            None => {
                if let Ok(mut guard) = pending.inner.lock() {
                    *guard = None;
                }
                Ok(UpdateCheckResult {
                    available: false,
                    current_version,
                    version: None,
                    date: None,
                    body: None,
                    not_configured: false,
                })
            }
        }
    }

    #[cfg(not(desktop))]
    {
        let _ = pending;
        Ok(UpdateCheckResult {
            available: false,
            current_version,
            version: None,
            date: None,
            body: None,
            not_configured: true,
        })
    }
}

#[tauri::command]
pub async fn download_and_install_update(
    app: AppHandle,
    pending: State<'_, PendingUpdate>,
) -> Result<UpdateInstallResult, String> {
    let pubkey = configured_pubkey(&app);
    if !is_pubkey_configured(pubkey.as_deref()) {
        return Err("Auto-updater signing public key is not configured yet.".to_string());
    }

    #[cfg(desktop)]
    {
        let cached = pending
            .inner
            .lock()
            .map_err(|e| e.to_string())?
            .clone();

        let update = match cached {
            Some(u) => u,
            None => {
                let updater = app
                    .updater()
                    .map_err(|e| format!("Failed to initialize updater: {}", e))?;
                updater
                    .check()
                    .await
                    .map_err(|e| format!("Update check failed: {}", e))?
                    .ok_or_else(|| "No update is currently available.".to_string())?
            }
        };

        let target_version = update.version.clone();
        let _ = app.emit(
            "am-update-progress",
            UpdateProgressEvent {
                stage: "downloading".to_string(),
                downloaded: 0,
                total: None,
                percent: Some(0),
                message: Some(format!("Downloading v{}...", target_version)),
            },
        );

        let downloaded_acc = Arc::new(AtomicU64::new(0));
        let downloaded_prog = Arc::clone(&downloaded_acc);
        let downloaded_done = Arc::clone(&downloaded_acc);
        let mut last_emitted_pct: Option<u8> = Some(0);
        let mut last_emitted_bytes: u64 = 0;
        let app_prog = app.clone();
        let app_done = app.clone();
        let ver_prog = target_version.clone();

        let bytes = update
            .download(
                move |chunk_len, content_len| {
                    let downloaded = downloaded_prog
                        .fetch_add(chunk_len as u64, Ordering::Relaxed)
                        .saturating_add(chunk_len as u64);
                    let pct = compute_percent(downloaded, content_len);
                    let should_emit = match pct {
                        Some(p) => last_emitted_pct != Some(p),
                        None => downloaded.saturating_sub(last_emitted_bytes) >= 65_536,
                    };
                    if should_emit {
                        last_emitted_pct = pct;
                        last_emitted_bytes = downloaded;
                        let _ = app_prog.emit(
                            "am-update-progress",
                            UpdateProgressEvent {
                                stage: "downloading".to_string(),
                                downloaded,
                                total: content_len,
                                percent: pct,
                                message: Some(match pct {
                                    Some(p) => format!("Downloading v{} ({}%)...", ver_prog, p),
                                    None => format!("Downloading v{}...", ver_prog),
                                }),
                            },
                        );
                    }
                },
                move || {
                    let total_bytes = downloaded_done.load(Ordering::Relaxed);
                    let _ = app_done.emit(
                        "am-update-progress",
                        UpdateProgressEvent {
                            stage: "installing".to_string(),
                            downloaded: total_bytes,
                            total: Some(total_bytes),
                            percent: Some(100),
                            message: Some("Verifying signature & installing update...".to_string()),
                        },
                    );
                },
            )
            .await
            .map_err(|e| {
                let msg = format!("Update download failed: {}", e);
                let _ = app.emit(
                    "am-update-progress",
                    UpdateProgressEvent {
                        stage: "error".to_string(),
                        downloaded: 0,
                        total: None,
                        percent: None,
                        message: Some(msg.clone()),
                    },
                );
                msg
            })?;

        // On Windows, `update.install` launches the NSIS installer (/P /UPDATE /R) and exits
        // the process immediately. Tear down the hidden apple-music-web WebView2 window first
        // so no secondary process holds file locks during NSIS replacement.
        #[cfg(target_os = "windows")]
        if let Some(w) = app.get_webview_window("apple-music-web") {
            let _ = w.destroy();
        }

        let install_res = tokio::task::spawn_blocking(move || update.install(&bytes))
            .await
            .map_err(|e| format!("Update installer task failed: {}", e))?;

        if let Err(err) = install_res {
            let msg = format!("Update installation failed: {}", err);
            let _ = app.emit(
                "am-update-progress",
                UpdateProgressEvent {
                    stage: "error".to_string(),
                    downloaded: 0,
                    total: None,
                    percent: None,
                    message: Some(msg.clone()),
                },
            );
            return Err(msg);
        }

        if let Ok(mut guard) = pending.inner.lock() {
            *guard = None;
        }

        let _ = app.emit(
            "am-update-progress",
            UpdateProgressEvent {
                stage: "installed".to_string(),
                downloaded: 0,
                total: None,
                percent: Some(100),
                message: Some(format!("Update v{} installed. Restart to apply.", target_version)),
            },
        );

        Ok(UpdateInstallResult {
            installed: true,
            needs_relaunch: !cfg!(target_os = "windows"),
            version: target_version,
        })
    }

    #[cfg(not(desktop))]
    {
        let _ = pending;
        Err("In-app updates are only supported on desktop platforms.".to_string())
    }
}

#[tauri::command]
pub fn relaunch_app(app: AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    if let Some(mp) = app.try_state::<crate::macos_player::MacosPlayerManager>() {
        mp.stop();
    }
    // Destroy the hidden apple-music-web window first so its CloseRequested prevent_close()
    // handler does not block shutdown or leave an orphan WebKit/WebView2 process.
    if let Some(w) = app.get_webview_window("apple-music-web") {
        let _ = w.destroy();
    }
    app.request_restart();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pubkey_guard_rejects_empty_and_placeholder() {
        assert!(!is_pubkey_configured(None));
        assert!(!is_pubkey_configured(Some("")));
        assert!(!is_pubkey_configured(Some("   ")));
        assert!(!is_pubkey_configured(Some(PLACEHOLDER_PUBKEY)));
        assert!(is_pubkey_configured(Some("dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWdu")));
    }

    #[test]
    fn progress_percent_clamps_safely() {
        assert_eq!(compute_percent(0, None), None);
        assert_eq!(compute_percent(50, Some(0)), None);
        assert_eq!(compute_percent(50, Some(100)), Some(50));
        assert_eq!(compute_percent(150, Some(100)), Some(100));
    }

    #[test]
    fn check_result_serializes_camel_case() {
        let res = UpdateCheckResult {
            available: false,
            current_version: "0.1.4".to_string(),
            version: None,
            date: None,
            body: None,
            not_configured: true,
        };
        let json = serde_json::to_value(&res).expect("serialize");
        assert_eq!(json["currentVersion"], "0.1.4");
        assert_eq!(json["notConfigured"], true);
    }
}
