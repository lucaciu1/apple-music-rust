mod ai_lyrics;
mod apple_api;
mod audio_loopback;
mod db;
mod discord_rpc;
mod library;
mod models;
mod spotify_api;
mod stream;

use ai_lyrics::AiLyricsManager;
use db::{now_unix, AppState};
use discord_rpc::{DiscordPresenceInput, DiscordRpcManager};
use models::{
    AddAlbumResult, AlbumDetail, AnimatedCoverRule, AppSettings, AppleSession, ArtistDetail,
    CatalogAlbum, CatalogPlaylist, CatalogSearchResults, LyricsResult, MotionArtworkResult,
    PersistedStore, Playlist, RemoveAlbumResult, SpotifySession, TenorGifItem, Track,
    TrackMetadata,
};
use serde::Deserialize;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use stream::{ResolvedStream, StreamEngine};
use tauri::{AppHandle, Emitter, LogicalSize, Manager, Size, State, WebviewUrl, WebviewWindowBuilder};

struct MiniSyncState(Mutex<Option<serde_json::Value>>);

#[tauri::command]
fn get_bootstrap_state(state: State<'_, AppState>) -> Result<PersistedStore, String> {
    let guard = state.store.lock().map_err(|e| e.to_string())?;
    Ok(guard.clone())
}

#[tauri::command]
async fn scan_local_library(
    state: State<'_, AppState>,
    folders: Option<Vec<String>>,
) -> Result<Vec<Track>, String> {
    let target_folders = match folders {
        Some(f) if !f.is_empty() => f,
        _ => {
            let guard = state.store.lock().map_err(|e| e.to_string())?;
            guard.settings.music_folders.clone()
        }
    };

    let cache_dir = state.cache_art_dir.clone();
    let scanned = tokio::task::spawn_blocking(move || {
        library::scan_local_folders(&target_folders, &cache_dir)
    })
    .await
    .map_err(|e| e.to_string())?;

    state.merge_tracks(scanned)
}

#[tauri::command]
async fn add_music_folder(
    state: State<'_, AppState>,
    folder: String,
) -> Result<PersistedStore, String> {
    {
        let mut guard = state.store.lock().map_err(|e| e.to_string())?;
        if !guard.settings.music_folders.iter().any(|f| f.eq_ignore_ascii_case(&folder)) {
            guard.settings.music_folders.push(folder.clone());
        }
    }
    state.save()?;

    let cache_dir = state.cache_art_dir.clone();
    let scanned = tokio::task::spawn_blocking(move || {
        library::scan_local_folders(&[folder], &cache_dir)
    })
    .await
    .map_err(|e| e.to_string())?;

    state.merge_tracks(scanned)?;
    let guard = state.store.lock().map_err(|e| e.to_string())?;
    Ok(guard.clone())
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct UploadSyncReport {
    tracks: Vec<Track>,
    synced_to_apple_cloud: usize,
    auto_add_folder: Option<String>,
    apple_music_launched: bool,
}

#[tauri::command]
async fn import_dropped_files(
    state: State<'_, AppState>,
    paths: Vec<String>,
) -> Result<UploadSyncReport, String> {
    let path_bufs: Vec<PathBuf> = paths.into_iter().map(PathBuf::from).collect();
    let uploads_dir = state.uploads_dir.clone();
    let cache_dir = state.cache_art_dir.clone();
    let sync_cloud = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        guard.settings.sync_uploads_to_apple_cloud
    };

    let (imported, synced_count, auto_dir, launched) = tokio::task::spawn_blocking(move || {
        let tracks = library::import_audio_paths(&path_bufs, &uploads_dir, &cache_dir);
        let auto_dir = if sync_cloud {
            library::find_apple_auto_add_dir()
        } else {
            None
        };
        let mut synced = 0usize;
        if let Some(ref dir) = auto_dir {
            for t in &tracks {
                if let Some(ref ap) = t.audio_path {
                    if library::sync_file_to_apple_cloud_auto_add(Path::new(ap), dir).is_ok() {
                        synced += 1;
                    }
                }
            }
        }
        let launched = if synced > 0 && !library::is_apple_music_app_running() {
            library::ensure_apple_music_app_running()
        } else {
            false
        };
        (
            tracks,
            synced,
            auto_dir.map(|p| p.to_string_lossy().to_string()),
            launched,
        )
    })
    .await
    .map_err(|e| e.to_string())?;

    if !imported.is_empty() {
        state.merge_tracks(imported.clone())?;
    }
    Ok(UploadSyncReport {
        tracks: imported,
        synced_to_apple_cloud: synced_count,
        auto_add_folder: auto_dir,
        apple_music_launched: launched,
    })
}

#[tauri::command]
async fn sync_local_uploads_to_apple_cloud(
    state: State<'_, AppState>,
) -> Result<UploadSyncReport, String> {
    let uploads: Vec<Track> = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        guard
            .tracks
            .iter()
            .filter(|t| t.source_type == "local_upload" && t.audio_path.is_some())
            .cloned()
            .collect()
    };

    tokio::task::spawn_blocking(move || {
        let auto_dir = library::find_apple_auto_add_dir()
            .ok_or_else(|| "Apple Music Auto-Add folder not found on this PC".to_string())?;
        let mut synced = 0usize;
        for t in &uploads {
            if let Some(ref ap) = t.audio_path {
                if library::sync_file_to_apple_cloud_auto_add(Path::new(ap), &auto_dir).is_ok() {
                    synced += 1;
                }
            }
        }
        let launched = if synced > 0 && !library::is_apple_music_app_running() {
            library::ensure_apple_music_app_running()
        } else {
            false
        };
        Ok(UploadSyncReport {
            tracks: uploads,
            synced_to_apple_cloud: synced,
            auto_add_folder: Some(auto_dir.to_string_lossy().to_string()),
            apple_music_launched: launched,
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn import_apple_library(state: State<'_, AppState>) -> Result<Vec<Track>, String> {
    let tracks = library::import_apple_music_library(&state.http, &state.cache_art_dir).await?;
    state.merge_tracks(tracks)
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
fn assign_custom_cover_file(
    state: State<'_, AppState>,
    key: String,
    scope: String,
    label: String,
    file_path: String,
    shader_preset: Option<String>,
    shader_intensity: Option<f32>,
    glow_primary: Option<String>,
    glow_secondary: Option<String>,
) -> Result<AnimatedCoverRule, String> {
    let (stored_path, media_kind) = state.import_cover_asset(&file_path, &key)?;
    let rule = AnimatedCoverRule {
        key,
        scope,
        label,
        mode: "video".to_string(),
        file_path: Some(stored_path),
        media_kind: Some(media_kind),
        hls_url: None,
        hls_tall_url: None,
        shader_preset: shader_preset.unwrap_or_else(|| "none".to_string()),
        shader_intensity: shader_intensity.unwrap_or(1.0),
        glow_primary,
        glow_secondary,
        updated_at: now_unix(),
    };
    state.upsert_cover_rule(rule)
}

#[tauri::command]
fn save_cover_rule(
    state: State<'_, AppState>,
    rule: AnimatedCoverRule,
) -> Result<AnimatedCoverRule, String> {
    state.upsert_cover_rule(rule)
}

#[tauri::command]
fn delete_cover_rule(state: State<'_, AppState>, key: String) -> Result<(), String> {
    state.remove_cover_rule(&key)
}

#[tauri::command]
async fn search_tenor_gifs(
    state: State<'_, AppState>,
    query: String,
    limit: Option<usize>,
) -> Result<Vec<TenorGifItem>, String> {
    apple_api::search_tenor_gifs(&state.http, &query, limit.unwrap_or(18)).await
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
async fn save_remote_cover_rule(
    state: State<'_, AppState>,
    key: String,
    scope: String,
    label: String,
    url: String,
    shader_preset: Option<String>,
    shader_intensity: Option<f32>,
    glow_primary: Option<String>,
    glow_secondary: Option<String>,
) -> Result<AnimatedCoverRule, String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://") {
        return Err("Remote cover URL must start with https://".to_string());
    }

    let resp = state
        .http
        .get(trimmed)
        .header(
            "User-Agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36",
        )
        .send()
        .await
        .map_err(|e| format!("Failed to download remote cover: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("Remote cover download returned HTTP {}", resp.status()));
    }

    let content_type = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_lowercase();
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed to read remote cover bytes: {}", e))?;
    if bytes.len() > 30 * 1024 * 1024 {
        return Err("Remote cover exceeds 30 MB limit".to_string());
    }

    let path_lower = trimmed.split('?').next().unwrap_or("").to_lowercase();
    let ext = if path_lower.ends_with(".mp4") || content_type.contains("video/mp4") {
        "mp4"
    } else if path_lower.ends_with(".webm") || content_type.contains("video/webm") {
        "webm"
    } else if path_lower.ends_with(".webp") || content_type.contains("image/webp") {
        "webp"
    } else {
        "gif"
    };

    let (stored_path, media_kind) = state.import_cover_bytes(&bytes, ext, &key)?;
    let rule = AnimatedCoverRule {
        key,
        scope,
        label,
        mode: "video".to_string(),
        file_path: Some(stored_path),
        media_kind: Some(media_kind),
        hls_url: None,
        hls_tall_url: None,
        shader_preset: shader_preset.unwrap_or_else(|| "none".to_string()),
        shader_intensity: shader_intensity.unwrap_or(1.0),
        glow_primary,
        glow_secondary,
        updated_at: now_unix(),
    };
    state.upsert_cover_rule(rule)
}

#[tauri::command]
async fn search_catalog(
    state: State<'_, AppState>,
    query: String,
) -> Result<CatalogSearchResults, String> {
    let (sf, token) = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        (
            guard.session.storefront.clone(),
            guard.session.music_user_token.clone(),
        )
    };
    apple_api::search_catalog(&state.http, &query, &sf, token.as_deref()).await
}

#[tauri::command]
async fn get_album_detail(
    state: State<'_, AppState>,
    album_id: Option<String>,
    album_title: Option<String>,
    artist_name: Option<String>,
) -> Result<AlbumDetail, String> {
    let (sf, token) = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        (
            guard.session.storefront.clone(),
            guard.session.music_user_token.clone(),
        )
    };
    apple_api::get_album_detail(
        &state.http,
        album_id.as_deref(),
        album_title.as_deref(),
        artist_name.as_deref(),
        &sf,
        token.as_deref(),
    )
    .await
}

#[tauri::command]
async fn get_artist_detail(
    state: State<'_, AppState>,
    artist_id: Option<String>,
    artist_name: Option<String>,
) -> Result<ArtistDetail, String> {
    let (sf, token) = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        (
            guard.session.storefront.clone(),
            guard.session.music_user_token.clone(),
        )
    };
    apple_api::get_artist_detail(
        &state.http,
        artist_id.as_deref(),
        artist_name.as_deref(),
        &sf,
        token.as_deref(),
    )
    .await
}

#[tauri::command]
async fn get_charts_songs(state: State<'_, AppState>) -> Result<Vec<Track>, String> {
    let (sf, token) = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        (
            guard.session.storefront.clone(),
            guard.session.music_user_token.clone(),
        )
    };
    apple_api::get_charts_songs(&state.http, &sf, token.as_deref()).await
}

#[tauri::command]
async fn get_motion_artwork(
    state: State<'_, AppState>,
    album_id: Option<String>,
    term: Option<String>,
) -> Result<Option<MotionArtworkResult>, String> {
    let (sf, token) = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        (
            guard.session.storefront.clone(),
            guard.session.music_user_token.clone(),
        )
    };
    apple_api::get_motion_artwork(
        &state.http,
        album_id.as_deref(),
        term.as_deref(),
        &sf,
        token.as_deref(),
    )
    .await
}

#[tauri::command]
async fn get_lyrics(
    state: State<'_, AppState>,
    artist: String,
    title: String,
    duration: Option<u64>,
    track_id: Option<String>,
    audio_path: Option<String>,
    source_type: Option<String>,
    track_key: Option<String>,
) -> Result<Option<LyricsResult>, String> {
    // 1. Check embedded lyrics for local files first
    let mut embedded_plain: Option<String> = None;
    if let Some(ref p) = audio_path {
        if let Some((synced, plain)) = library::read_local_embedded_lyrics(p) {
            if synced.is_some() {
                return Ok(Some(LyricsResult {
                    synced_lyrics: synced,
                    plain_lyrics: plain,
                    source: "embedded".to_string(),
                    provider: Some("Embedded Tag".to_string()),
                }));
            }
            if !plain.is_empty() {
                embedded_plain = Some(plain);
            }
        }
    }

    // 2. Check LRCLIB synced or plain lyrics
    let lrclib_res = apple_api::get_lyrics(&state.http, &artist, &title, duration)
        .await
        .ok()
        .flatten();
    if let Some(ref r) = lrclib_res {
        if r.synced_lyrics.is_some() {
            return Ok(Some(r.clone()));
        }
    }

    // 3. Check persistent AI Lyrics cache (for tracks missing synced LRCLIB lyrics)
    let synthetic_track = Track {
        id: track_id.unwrap_or_default(),
        title: title.clone(),
        artist: artist.clone(),
        album: String::new(),
        duration: duration.unwrap_or(0),
        source_type: source_type.unwrap_or_else(|| "catalog".to_string()),
        audio_path,
        preview_url: None,
        artwork_path: None,
        artwork_url: None,
        remote_id: None,
        explicit: false,
        track_number: None,
        album_key: String::new(),
        track_key: track_key.unwrap_or_else(|| models::normalize_key(&artist, &title)),
        added_at: None,
    };
    let cache_key = AppState::ai_lyrics_key(&synthetic_track);
    if let Some(cached) = state.get_cached_ai_lyrics(&cache_key) {
        return Ok(Some(LyricsResult {
            synced_lyrics: cached.lrc,
            plain_lyrics: cached.plain_lyrics,
            source: cached.source,
            provider: Some(cached.provider),
        }));
    }

    // 4. Fallback to unsynced LRCLIB, Genius lyrics (great for unreleased tracks!), or embedded plain lyrics
    if let Some(r) = lrclib_res {
        return Ok(Some(r));
    }
    if let Ok(Some(genius_res)) = apple_api::get_genius_lyrics(&state.http, &artist, &title).await {
        return Ok(Some(genius_res));
    }
    if let Some(plain) = embedded_plain {
        return Ok(Some(LyricsResult {
            synced_lyrics: None,
            plain_lyrics: plain,
            source: "embedded".to_string(),
            provider: Some("Embedded Tag".to_string()),
        }));
    }
    Ok(None)
}

#[tauri::command]
async fn generate_ai_lyrics(
    app: AppHandle,
    state: State<'_, AppState>,
    stream_engine: State<'_, Arc<StreamEngine>>,
    ai_mgr: State<'_, AiLyricsManager>,
    track: Track,
    plain_lyrics: Option<String>,
    force: Option<bool>,
) -> Result<LyricsResult, String> {
    let app_c = app.clone();
    ai_mgr
        .generate_for_track(
            &state,
            &stream_engine,
            &track,
            plain_lyrics.unwrap_or_default(),
            force.unwrap_or(false),
            |ev| {
                let _ = app_c.emit("am-ai-lyrics-status", ev);
            },
        )
        .await
}

#[tauri::command]
fn clear_ai_lyrics_cache(state: State<'_, AppState>, track: Track) -> Result<(), String> {
    let key = AppState::ai_lyrics_key(&track);
    state.clear_cached_ai_lyrics(&key)
}

#[tauri::command]
fn save_plain_lyrics_cache(
    state: State<'_, AppState>,
    track: Track,
    plain_lyrics: String,
) -> Result<LyricsResult, String> {
    let clean = plain_lyrics.trim().to_string();
    if clean.is_empty() {
        return Err("Lyrics text cannot be empty".to_string());
    }
    let key = AppState::ai_lyrics_key(&track);
    let entry = models::AiLyricsCacheEntry {
        key,
        lrc: None,
        plain_lyrics: clean.clone(),
        source: "pasted_plain".to_string(),
        provider: "Manual Paste".to_string(),
        created_at: now_unix(),
    };
    state.save_cached_ai_lyrics(entry)?;
    Ok(LyricsResult {
        synced_lyrics: None,
        plain_lyrics: clean,
        source: "pasted_plain".to_string(),
        provider: Some("Manual Paste".to_string()),
    })
}

#[tauri::command]
async fn toggle_favorite(
    state: State<'_, AppState>,
    track_id: String,
    track: Option<Track>,
) -> Result<Vec<String>, String> {
    let favs = state.toggle_favorite(&track_id, track.clone())?;
    let is_liked = favs.iter().any(|id| id == &track_id);
    if let Some(t) = track {
        let tok_opt = {
            let guard = state.store.lock().map_err(|e| e.to_string())?;
            guard.session.music_user_token.clone()
        };
        if let Some(tok) = tok_opt {
            let http = state.http.clone();
            tauri::async_runtime::spawn(async move {
                let _ = apple_api::sync_song_favorite_rating(&http, &tok, &t, is_liked).await;
            });
        }
    }
    Ok(favs)
}

#[tauri::command]
fn create_playlist(
    state: State<'_, AppState>,
    title: String,
    track_ids: Vec<String>,
) -> Result<Playlist, String> {
    state.create_playlist(title, track_ids)
}

#[tauri::command]
fn add_track_to_playlist(
    state: State<'_, AppState>,
    playlist_id: String,
    track_id: String,
) -> Result<Playlist, String> {
    state.add_track_to_playlist(&playlist_id, &track_id)
}

#[tauri::command]
fn update_session(
    state: State<'_, AppState>,
    session: AppleSession,
) -> Result<AppleSession, String> {
    state.update_session(session)
}

#[tauri::command]
fn update_settings(
    state: State<'_, AppState>,
    settings: AppSettings,
) -> Result<AppSettings, String> {
    state.update_settings(settings)
}

#[tauri::command]
fn import_custom_font(
    state: State<'_, AppState>,
    file_path: String,
    display_name: Option<String>,
) -> Result<AppSettings, String> {
    state.import_font_file(&file_path, display_name.as_deref())
}

#[tauri::command]
fn delete_custom_font(
    state: State<'_, AppState>,
    font_id: String,
) -> Result<AppSettings, String> {
    state.remove_custom_font(&font_id)
}

#[tauri::command]
async fn get_musickit_dev_token(state: State<'_, AppState>) -> Result<String, String> {
    Ok(apple_api::ensure_fresh_dev_token(&state.http).await)
}

#[tauri::command]
async fn login_with_token(
    app: AppHandle,
    state: State<'_, AppState>,
    token: String,
    user_name: Option<String>,
) -> Result<AppleSession, String> {
    let clean_tok = token.trim().to_string();
    let storefront = apple_api::verify_user_token(&state.http, &clean_tok).await?;
    let current_name = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        guard.session.user_name.clone()
    };
    let session = AppleSession {
        music_user_token: Some(clean_tok.clone()),
        user_name: user_name
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or(current_name),
        storefront: storefront.clone(),
        has_musickit_auth: true,
    };
    let saved = state.update_session(session)?;
    if let Some(w) = app.get_webview_window("apple-music-web") {
        let t_js = serde_json::to_string(&clean_tok).unwrap_or_else(|_| "\"\"".to_string());
        let sf_js = serde_json::to_string(&storefront).unwrap_or_else(|_| "\"us\"".to_string());
        let _ = w.eval(&format!("window.__amSetAuth && window.__amSetAuth({}, {});", t_js, sf_js));
    }
    Ok(saved)
}

#[tauri::command]
fn logout_apple(state: State<'_, AppState>) -> Result<AppleSession, String> {
    let (user_name, storefront) = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        (
            guard.session.user_name.clone(),
            guard.session.storefront.clone(),
        )
    };
    state.update_session(AppleSession {
        music_user_token: None,
        user_name,
        storefront,
        has_musickit_auth: false,
    })
}

async fn ensure_fresh_spotify_token(state: &AppState) -> Result<String, String> {
    let sess = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        guard.spotify_session.clone()
    };
    let tok = sess
        .access_token
        .clone()
        .filter(|t| !t.trim().is_empty())
        .ok_or_else(|| "Not signed in to Spotify".to_string())?;
    let now = now_unix();
    if sess.expires_at > 0 && now + 60 >= sess.expires_at {
        if let Some(ref rt) = sess.refresh_token.filter(|r| !r.trim().is_empty()) {
            if !sess.client_id.trim().is_empty() {
                if let Ok(refreshed) =
                    spotify_api::refresh_access_token(&state.http, &sess.client_id, rt).await
                {
                    let updated = SpotifySession {
                        client_id: sess.client_id,
                        access_token: Some(refreshed.access_token.clone()),
                        refresh_token: refreshed.refresh_token.or(Some(rt.clone())),
                        expires_at: now_unix() + refreshed.expires_in,
                        user_name: sess.user_name,
                        product: sess.product,
                        country: sess.country,
                        has_spotify_auth: true,
                    };
                    let _ = state.update_spotify_session(updated);
                    return Ok(refreshed.access_token);
                }
            }
        }
    }
    Ok(tok)
}

#[tauri::command]
async fn login_spotify_with_token(
    state: State<'_, AppState>,
    access_token: String,
    client_id: Option<String>,
) -> Result<SpotifySession, String> {
    let clean = access_token.trim().to_string();
    if clean.len() < 16 {
        return Err("Invalid Spotify OAuth access token".to_string());
    }
    let profile = spotify_api::verify_and_get_profile(&state.http, &clean).await?;
    let saved_cid = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        client_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| guard.spotify_session.client_id.clone())
    };
    let next = SpotifySession {
        client_id: saved_cid,
        access_token: Some(clean),
        refresh_token: None,
        expires_at: now_unix() + 3600,
        user_name: profile.display_name,
        product: profile.product,
        country: profile.country,
        has_spotify_auth: true,
    };
    state.update_spotify_session(next)
}

#[tauri::command]
fn logout_spotify(state: State<'_, AppState>) -> Result<SpotifySession, String> {
    let client_id = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        guard.spotify_session.client_id.clone()
    };
    state.update_spotify_session(SpotifySession {
        client_id,
        access_token: None,
        refresh_token: None,
        expires_at: 0,
        user_name: String::new(),
        product: String::new(),
        country: String::new(),
        has_spotify_auth: false,
    })
}

#[tauri::command]
async fn refresh_spotify_token(state: State<'_, AppState>) -> Result<SpotifySession, String> {
    let _ = ensure_fresh_spotify_token(&state).await?;
    let guard = state.store.lock().map_err(|e| e.to_string())?;
    Ok(guard.spotify_session.clone())
}

fn extract_query_param(query: &str, key: &str) -> Option<String> {
    for pair in query.split('&') {
        let mut it = pair.splitn(2, '=');
        let k = it.next()?;
        let v = it.next().unwrap_or("");
        if k == key {
            return Some(urlencoding::decode(v).ok()?.into_owned());
        }
    }
    None
}

#[tauri::command]
async fn start_spotify_oauth_login(
    app: AppHandle,
    state: State<'_, AppState>,
    client_id: String,
) -> Result<(), String> {
    let cid = client_id.trim().to_string();
    if cid.len() < 10 {
        return Err("Enter your Spotify App Client ID (from developer.spotify.com/dashboard)".to_string());
    }

    // Persist client_id immediately
    {
        let mut curr = {
            let guard = state.store.lock().map_err(|e| e.to_string())?;
            guard.spotify_session.clone()
        };
        curr.client_id = cid.clone();
        let _ = state.update_spotify_session(curr);
    }

    if let Some(existing) = app.get_webview_window("spotify-login") {
        let _ = existing.close();
        tokio::time::sleep(std::time::Duration::from_millis(120)).await;
    }

    let listener = tokio::net::TcpListener::bind("127.0.0.1:43821")
        .await
        .map_err(|e| format!("Could not open loopback callback port 43821: {}", e))?;

    let verifier = format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    );
    let expected_state = uuid::Uuid::new_v4().simple().to_string();
    let auth_url_str = spotify_api::build_authorize_url(&cid, &expected_state, &verifier);
    let auth_url = auth_url_str
        .parse::<tauri::Url>()
        .map_err(|e| e.to_string())?;

    let _win = WebviewWindowBuilder::new(&app, "spotify-login", WebviewUrl::External(auth_url))
        .title("Sign in with Spotify")
        .inner_size(520.0, 740.0)
        .center()
        .visible(true)
        .additional_browser_args(SHARED_BROWSER_ARGS)
        .build()
        .map_err(|e| e.to_string())?;

    let app_handle = app.clone();
    let http_client = state.http.clone();

    tauri::async_runtime::spawn(async move {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(180);

        loop {
            if app_handle.get_webview_window("spotify-login").is_none() {
                break;
            }
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                break;
            }
            let wait = remaining.min(std::time::Duration::from_millis(500));
            let Ok(Ok((mut socket, _))) = tokio::time::timeout(wait, listener.accept()).await else {
                continue;
            };

            let mut buf = [0u8; 4096];
            let Ok(n) = socket.read(&mut buf).await else {
                continue;
            };
            if n == 0 {
                continue;
            }
            let req_text = String::from_utf8_lossy(&buf[..n]);
            let first_line = req_text.lines().next().unwrap_or("");
            let path_and_q = first_line.split_whitespace().nth(1).unwrap_or("/");
            if !path_and_q.starts_with("/callback") {
                let _ = socket
                    .write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
                    .await;
                continue;
            }

            let query = path_and_q.splitn(2, '?').nth(1).unwrap_or("");
            let err_param = extract_query_param(query, "error");
            let code_param = extract_query_param(query, "code");
            let state_param = extract_query_param(query, "state");

            if let Some(err_str) = err_param {
                let html = format!("<html><body style='font-family:sans-serif;background:#141415;color:#ededed;padding:32px'><h2>Spotify authorization canceled</h2><p>{}</p></body></html>", err_str);
                let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", html.len(), html);
                let _ = socket.write_all(resp.as_bytes()).await;
                let _ = app_handle.emit("spotify-login-error", err_str);
                if let Some(w) = app_handle.get_webview_window("spotify-login") {
                    let _ = w.close();
                }
                break;
            }

            if let (Some(code), Some(st_val)) = (code_param, state_param) {
                if st_val != expected_state {
                    let _ = socket
                        .write_all(b"HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\nState mismatch")
                        .await;
                    let _ = app_handle.emit("spotify-login-error", "OAuth state mismatch");
                    if let Some(w) = app_handle.get_webview_window("spotify-login") {
                        let _ = w.close();
                    }
                    break;
                }

                let ok_html = "<html><body style='font-family:sans-serif;background:#141415;color:#ededed;padding:32px'><h2>Spotify connected</h2><p>Returning to RustTunes...</p></body></html>";
                let resp = format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", ok_html.len(), ok_html);
                let _ = socket.write_all(resp.as_bytes()).await;
                if let Some(w) = app_handle.get_webview_window("spotify-login") {
                    let _ = w.close();
                }

                match spotify_api::exchange_code_for_token(&http_client, &cid, &code, &verifier).await {
                    Ok(tok_res) => {
                        match spotify_api::verify_and_get_profile(&http_client, &tok_res.access_token).await {
                            Ok(profile) => {
                                let app_st = app_handle.state::<AppState>();
                                let saved_sess = SpotifySession {
                                    client_id: cid.clone(),
                                    access_token: Some(tok_res.access_token),
                                    refresh_token: tok_res.refresh_token,
                                    expires_at: now_unix() + tok_res.expires_in,
                                    user_name: profile.display_name,
                                    product: profile.product,
                                    country: profile.country,
                                    has_spotify_auth: true,
                                };
                                match app_st.update_spotify_session(saved_sess) {
                                    Ok(s) => {
                                        let _ = app_handle.emit("spotify-login-success", s);
                                    }
                                    Err(e) => {
                                        let _ = app_handle.emit("spotify-login-error", e);
                                    }
                                }
                            }
                            Err(e) => {
                                let _ = app_handle.emit("spotify-login-error", e);
                            }
                        }
                    }
                    Err(e) => {
                        let _ = app_handle.emit("spotify-login-error", e);
                    }
                }
                break;
            }
        }
    });

    Ok(())
}

#[tauri::command]
async fn get_spotify_playlists(state: State<'_, AppState>) -> Result<Vec<CatalogPlaylist>, String> {
    let tok = ensure_fresh_spotify_token(&state).await?;
    spotify_api::get_user_playlists(&state.http, &tok).await
}

#[tauri::command]
async fn get_spotify_playlist_tracks(
    state: State<'_, AppState>,
    playlist_id: String,
) -> Result<Vec<Track>, String> {
    let tok = ensure_fresh_spotify_token(&state).await?;
    spotify_api::get_playlist_tracks(&state.http, &tok, &playlist_id).await
}

#[tauri::command]
async fn get_spotify_saved_tracks(state: State<'_, AppState>) -> Result<Vec<Track>, String> {
    let tok = ensure_fresh_spotify_token(&state).await?;
    spotify_api::get_saved_tracks(&state.http, &tok).await
}

#[tauri::command]
async fn get_spotify_saved_albums(
    state: State<'_, AppState>,
) -> Result<Vec<CatalogAlbum>, String> {
    let tok = ensure_fresh_spotify_token(&state).await?;
    spotify_api::get_saved_albums(&state.http, &tok).await
}

#[tauri::command]
async fn get_spotify_recently_played(state: State<'_, AppState>) -> Result<Vec<Track>, String> {
    let tok = ensure_fresh_spotify_token(&state).await?;
    spotify_api::get_recently_played(&state.http, &tok).await
}

#[tauri::command]
async fn search_spotify_catalog(
    state: State<'_, AppState>,
    query: String,
) -> Result<CatalogSearchResults, String> {
    let tok = ensure_fresh_spotify_token(&state).await?;
    spotify_api::search_catalog(&state.http, &tok, &query).await
}

#[tauri::command]
async fn get_spotify_album_detail(
    state: State<'_, AppState>,
    album_id: String,
) -> Result<AlbumDetail, String> {
    let tok = ensure_fresh_spotify_token(&state).await?;
    spotify_api::get_album_detail(&state.http, &tok, &album_id).await
}

#[tauri::command]
async fn spotify_player_control(
    state: State<'_, AppState>,
    action: String,
    track_id: Option<String>,
    device_id: Option<String>,
    position_ms: Option<u64>,
    volume_pct: Option<u8>,
) -> Result<(), String> {
    let tok = ensure_fresh_spotify_token(&state).await?;
    spotify_api::player_control(
        &state.http,
        &tok,
        &action,
        track_id.as_deref(),
        device_id.as_deref(),
        position_ms,
        volume_pct,
    )
    .await
}

#[tauri::command]
async fn get_apple_playlists(state: State<'_, AppState>) -> Result<Vec<CatalogPlaylist>, String> {
    let token = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        guard.session.music_user_token.clone()
    };
    let tok = token.ok_or_else(|| "Not signed in to Apple Music".to_string())?;
    apple_api::get_user_playlists(&state.http, &tok).await
}

#[tauri::command]
async fn get_apple_playlist_tracks(
    state: State<'_, AppState>,
    playlist_id: String,
) -> Result<Vec<Track>, String> {
    let (sf, token) = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        (
            guard.session.storefront.clone(),
            guard.session.music_user_token.clone(),
        )
    };
    apple_api::get_playlist_tracks(&state.http, &playlist_id, &sf, token.as_deref()).await
}

#[tauri::command]
async fn get_apple_library_songs(state: State<'_, AppState>) -> Result<Vec<Track>, String> {
    let token = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        guard.session.music_user_token.clone()
    };
    let tok = token.ok_or_else(|| "Not signed in to Apple Music".to_string())?;
    let songs = apple_api::get_user_library_songs(&state.http, &tok).await?;
    state.merge_tracks(songs.clone())?;
    Ok(songs)
}

#[tauri::command]
async fn get_apple_library_albums(
    state: State<'_, AppState>,
) -> Result<Vec<CatalogAlbum>, String> {
    let token = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        guard.session.music_user_token.clone()
    };
    let tok = token.ok_or_else(|| "Not signed in to Apple Music".to_string())?;
    apple_api::get_user_library_albums(&state.http, &tok).await
}

#[tauri::command]
async fn get_apple_recent_played(state: State<'_, AppState>) -> Result<Vec<CatalogAlbum>, String> {
    let token = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        guard.session.music_user_token.clone()
    };
    let tok = token.ok_or_else(|| "Not signed in to Apple Music".to_string())?;
    apple_api::get_recent_played(&state.http, &tok).await
}

#[tauri::command]
async fn add_album_to_library(
    state: State<'_, AppState>,
    album_id: Option<String>,
    title: String,
    artist: String,
    cover: Option<String>,
    tracks: Option<Vec<Track>>,
) -> Result<AddAlbumResult, String> {
    let (sf, token) = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        (
            guard.session.storefront.clone(),
            guard.session.music_user_token.clone(),
        )
    };

    let mut album_tracks = tracks.unwrap_or_default();
    let mut resolved_cover = cover.unwrap_or_default();
    let mut resolved_id = album_id.clone().unwrap_or_default();

    if album_tracks.len() <= 1 {
        if let Ok(detail) = apple_api::get_album_detail(
            &state.http,
            album_id.as_deref(),
            Some(&title),
            Some(&artist),
            &sf,
            token.as_deref(),
        )
        .await
        {
            if !detail.tracks.is_empty() {
                album_tracks = detail.tracks;
            }
            if resolved_cover.is_empty() && !detail.cover.is_empty() {
                resolved_cover = detail.cover;
            }
            if resolved_id.is_empty() && !detail.id.is_empty() {
                resolved_id = detail.id;
            }
        }
    }

    let mut cloud_synced = false;
    if let Some(tok) = token.as_deref().filter(|t| !t.trim().is_empty()) {
        if !resolved_id.is_empty() && !resolved_id.starts_with("l.") && !resolved_id.starts_with("i.") {
            if let Ok(ok) = apple_api::add_album_to_apple_library(&state.http, tok, &resolved_id).await {
                cloud_synced = ok;
            }
        }
    }

    if album_tracks.is_empty() {
        return Err("No tracks found for this album".to_string());
    }

    let now = now_unix();
    let fallback_album_key = models::normalize_key(&artist, &title);
    for t in &mut album_tracks {
        t.added_at = Some(now);
        if t.album_key.is_empty() {
            t.album_key = fallback_album_key.clone();
        }
        if t.artwork_url.is_none() && !resolved_cover.is_empty() {
            t.artwork_url = Some(resolved_cover.clone());
        }
    }

    let added_count = album_tracks.len();
    let merged = state.merge_tracks(album_tracks)?;
    Ok(AddAlbumResult {
        tracks: merged,
        added_count,
        cloud_synced,
    })
}

#[tauri::command]
async fn get_apple_favorites_tracks(state: State<'_, AppState>) -> Result<Vec<Track>, String> {
    let (sf, token) = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        (
            guard.session.storefront.clone(),
            guard.session.music_user_token.clone(),
        )
    };
    let tok = token.ok_or_else(|| "Not signed in to Apple Music".to_string())?;
    apple_api::get_favorite_playlist_tracks(&state.http, &sf, &tok).await
}

#[tauri::command]
async fn resolve_full_stream(
    stream_engine: State<'_, Arc<StreamEngine>>,
    artist: String,
    title: String,
) -> Result<ResolvedStream, String> {
    stream_engine.resolve_full_stream(&artist, &title).await
}

#[tauri::command]
async fn resolve_local_file_stream(
    stream_engine: State<'_, Arc<StreamEngine>>,
    file_path: String,
) -> Result<ResolvedStream, String> {
    stream_engine.register_local_file(&file_path).await
}

#[tauri::command]
async fn resolve_cloud_upload_stream(
    state: State<'_, AppState>,
    stream_engine: State<'_, Arc<StreamEngine>>,
    library_id: String,
) -> Result<ResolvedStream, String> {
    if let Some(cached) = stream_engine.get_cached_external_stream(&library_id).await {
        return Ok(cached);
    }
    let token = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        guard.session.music_user_token.clone()
    };
    let tok = token.ok_or_else(|| "Not signed in to Apple Music".to_string())?;
    let (remote_url, duration, title) =
        apple_api::resolve_cloud_upload_url(&state.http, &library_id, &tok).await?;
    Ok(stream_engine
        .register_external_stream(&library_id, remote_url, duration, title)
        .await)
}

#[tauri::command]
async fn invalidate_stream(
    stream_engine: State<'_, Arc<StreamEngine>>,
    artist: String,
    title: String,
    library_id: Option<String>,
) -> Result<(), String> {
    stream_engine
        .invalidate(&artist, &title, library_id.as_deref())
        .await;
    Ok(())
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PrefetchTrackItem {
    id: String,
    artist: String,
    title: String,
    source_type: String,
}

#[tauri::command]
async fn prefetch_streams(
    state: State<'_, AppState>,
    stream_engine: State<'_, Arc<StreamEngine>>,
    items: Vec<PrefetchTrackItem>,
) -> Result<(), String> {
    let token = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        guard.session.music_user_token.clone()
    };
    let http = state.http.clone();
    let engine = stream_engine.inner().clone();

    tauri::async_runtime::spawn(async move {
        for item in items.into_iter().take(6) {
            let eng = engine.clone();
            let http_c = http.clone();
            let tok_c = token.clone();
            tauri::async_runtime::spawn(async move {
                let _permit = match eng.prefetch_sem.clone().acquire_owned().await {
                    Ok(p) => p,
                    Err(_) => return,
                };
                let is_cloud =
                    item.source_type == "cloud_upload" || item.id.starts_with("am-i.");
                if is_cloud {
                    if let Some(tok) = tok_c {
                        if eng.get_cached_external_stream(&item.id).await.is_some() {
                            return;
                        }
                        if let Ok((url, dur, title)) =
                            apple_api::resolve_cloud_upload_url(&http_c, &item.id, &tok).await
                        {
                            let _ = eng
                                .register_external_stream(&item.id, url, dur, title)
                                .await;
                            return;
                        }
                    }
                }
                if !eng.has_cached_query(&item.artist, &item.title).await {
                    let _ = eng.resolve_full_stream(&item.artist, &item.title).await;
                }
            });
        }
    });

    Ok(())
}

#[tauri::command]
async fn get_track_metadata(
    state: State<'_, AppState>,
    track: Track,
) -> Result<TrackMetadata, String> {
    if let Some(ref audio_path) = track.audio_path {
        if let Ok(mut local_meta) = library::read_local_track_metadata(
            audio_path,
            &track.title,
            &track.artist,
            &track.album,
        ) {
            local_meta.explicit = track.explicit;
            return Ok(local_meta);
        }
    }
    let (sf, token) = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        (
            guard.session.storefront.clone(),
            guard.session.music_user_token.clone(),
        )
    };
    Ok(apple_api::get_catalog_track_metadata(
        &state.http,
        &track,
        &sf,
        token.as_deref(),
    )
    .await)
}

#[tauri::command]
fn toggle_pin_album(state: State<'_, AppState>, album_key: String) -> Result<Vec<String>, String> {
    state.toggle_pin_album(&album_key)
}

#[tauri::command]
fn remove_library_track(state: State<'_, AppState>, track_id: String) -> Result<Vec<Track>, String> {
    state.remove_library_track(&track_id)
}

#[tauri::command]
fn remove_album_from_library(
    state: State<'_, AppState>,
    album_key: Option<String>,
    group_key: Option<String>,
    title: String,
    artist: String,
) -> Result<RemoveAlbumResult, String> {
    let fallback_key = models::normalize_key(&artist, &title);
    let ak = album_key
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback_key.clone());
    let gk = group_key
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| fallback_key);
    let (tracks, pinned_albums, favorites, removed_count) =
        state.remove_library_album(&ak, &gk, &title, &artist)?;
    Ok(RemoveAlbumResult {
        tracks,
        pinned_albums,
        favorites,
        removed_count,
    })
}

async fn ensure_apple_web_window(
    app: &AppHandle,
    state: &State<'_, AppState>,
    show: bool,
) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("apple-music-web") {
        if show {
            let _ = existing.show();
            let _ = existing.set_focus();
        }
        let _ = existing.eval("window.__amForcePush && window.__amForcePush();");
        return Ok(());
    }

    let (user_token, storefront) = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        (
            guard.session.music_user_token.clone().unwrap_or_default(),
            if guard.session.storefront.trim().is_empty() {
                "us".to_string()
            } else {
                guard.session.storefront.clone()
            },
        )
    };
    let live_dev = apple_api::ensure_fresh_dev_token(&state.http).await;
    let tok_json = serde_json::to_string(&user_token).unwrap_or_else(|_| "\"\"".to_string());
    let sf_json = serde_json::to_string(&storefront).unwrap_or_else(|_| "\"us\"".to_string());
    let dev_json = serde_json::to_string(&live_dev).unwrap_or_else(|_| "\"\"".to_string());

    let url = "https://music.apple.com/robots.txt"
        .parse::<tauri::Url>()
        .map_err(|e| e.to_string())?;

    let helper_script = format!(
        r#"
        (function() {{
            if (window.__amRustHelperInjected) return;
            window.__amRustHelperInjected = true;
            const DEV_TOK = {dev_json};
            let ACTIVE_TOK = {tok_json};
            let ACTIVE_SF = {sf_json};
            function applyTokenToPage(tok, sf) {{
                const t = (tok || ACTIVE_TOK || '').trim();
                const s = (sf || ACTIVE_SF || 'us').trim().toLowerCase();
                if (!t || t.length < 20) return;
                ACTIVE_TOK = t;
                ACTIVE_SF = s;
                try {{
                    document.cookie = 'media-user-token=' + t + '; domain=.apple.com; path=/; max-age=15552000; Secure';
                    document.cookie = 'media-user-token=' + t + '; path=/; max-age=15552000; Secure';
                    document.cookie = 'itua=' + s + '; domain=.apple.com; path=/; max-age=15552000; Secure';
                }} catch (_) {{}}
                try {{
                    localStorage.setItem('music.ampwebplay.media-user-token', t);
                    localStorage.setItem('music.ampwebplay.itua', s);
                    localStorage.setItem('music.ampwebplay.u', t);
                }} catch (_) {{}}
            }}
            applyTokenToPage(ACTIVE_TOK, ACTIVE_SF);

            window.__amLastErr = null;
            window.__amHasSub = null;
            window.__amDrmKey = null;
            window.__amDrmErr = null;
            let lastSig = '';
            let attachedMk = false;
            let configuredMk = false;

            // WebView2 & WKWebView EME compatibility shim:
            // - On Windows WebView2: if strict Widevine/PlayReady request fails, retry with relaxed capabilities.
            // - On macOS WKWebView: support FairPlay Streaming (com.apple.fps* with sinf/skd) and WebKitMediaKeys.
            if (typeof window.WebKitMediaKeys === 'function') {{
                try {{
                    if (window.WebKitMediaKeys.isTypeSupported('com.apple.fps.1_0', 'video/mp4') ||
                        window.WebKitMediaKeys.isTypeSupported('com.apple.fps.1_0', 'audio/mp4')) {{
                        window.__amDrmKey = window.__amDrmKey || 'com.apple.fps.1_0:webkit';
                    }}
                }} catch (_) {{}}
            }}
            if (navigator && typeof navigator.requestMediaKeySystemAccess === 'function' && !window.__amEmeWrapped) {{
                window.__amEmeWrapped = true;
                const origReqMksa = navigator.requestMediaKeySystemAccess.bind(navigator);
                navigator.requestMediaKeySystemAccess = async function(keySystem, configs) {{
                    try {{
                        const acc = await origReqMksa(keySystem, configs);
                        window.__amDrmKey = keySystem;
                        window.__amDrmErr = null;
                        return acc;
                    }} catch (firstErr) {{
                        const base = Array.isArray(configs) && configs[0] ? configs[0] : {{}};
                        const ksLow = String(keySystem || '').toLowerCase();
                        const isPlayReady = ksLow.indexOf('playready') !== -1;
                        const isFairPlay = ksLow.indexOf('com.apple.fps') !== -1;
                        const cleanCaps = (caps) => Array.isArray(caps)
                            ? caps.map((c) => {{
                                const copy = Object.assign({{}}, c);
                                if ((isPlayReady && copy.robustness === 'SW_SECURE_CRYPTO') || isFairPlay) {{
                                    delete copy.robustness;
                                }}
                                return copy;
                            }})
                            : undefined;
                        const defaultInitTypes = isFairPlay ? ['sinf', 'skd', 'cenc'] : ['keyids', 'cenc'];
                        const candidates = [
                            [Object.assign({{}}, base, {{
                                persistentState: 'optional',
                                distinctiveIdentifier: 'optional',
                                videoCapabilities: cleanCaps(base.videoCapabilities),
                                audioCapabilities: cleanCaps(base.audioCapabilities),
                            }})],
                            [{{
                                initDataTypes: base.initDataTypes || defaultInitTypes,
                                distinctiveIdentifier: 'optional',
                                persistentState: isFairPlay ? 'optional' : 'required',
                                audioCapabilities: [{{ contentType: 'audio/mp4;codecs="mp4a.40.2"' }}],
                            }}],
                            [{{
                                initDataTypes: base.initDataTypes || defaultInitTypes,
                                distinctiveIdentifier: 'optional',
                                persistentState: 'optional',
                                audioCapabilities: [{{ contentType: 'audio/mp4;codecs="mp4a.40.2"' }}],
                            }}],
                        ];
                        for (const cand of candidates) {{
                            try {{
                                const acc = await origReqMksa(keySystem, cand);
                                window.__amDrmKey = keySystem + ':relaxed';
                                return acc;
                            }} catch (_) {{}}
                        }}
                        window.__amDrmErr = String((firstErr && (firstErr.name + ':' + firstErr.message)) || firstErr);
                        throw firstErr;
                    }}
                }};
            }}

            function pushState() {{
                const mk = window.MusicKit && window.MusicKit.getInstance ? (() => {{ try {{ return window.MusicKit.getInstance(); }} catch (_) {{ return null; }} }})() : null;
                let payload;
                if (!mk) {{
                    payload = {{
                        ready: false,
                        authorized: false,
                        isPlaying: false,
                        time: 0,
                        dur: 0,
                        state: 0,
                        playbackType: 0,
                        drm: window.__amDrmKey,
                        drmErr: window.__amDrmErr,
                        hasSub: window.__amHasSub,
                        docType: document.contentType || '',
                        err: window.__amLastErr
                    }};
                }} else {{
                    const st = mk.playbackState || 0;
                    const playing = !!(mk.isPlaying || st === 2 || st === 1 || st === 6 || st === 8);
                    const pbType = mk.nowPlayingItem && typeof mk.nowPlayingItem.playbackType === 'number'
                        ? mk.nowPlayingItem.playbackType
                        : 0;
                    payload = {{
                        ready: true,
                        authorized: !!mk.isAuthorized,
                        isPlaying: playing,
                        time: Number(mk.currentPlaybackTime || 0),
                        dur: Number(mk.currentPlaybackDuration || 0),
                        state: st,
                        playbackType: pbType,
                        drm: window.__amDrmKey,
                        drmErr: window.__amDrmErr,
                        hasSub: window.__amHasSub,
                        docType: document.contentType || '',
                        err: window.__amLastErr
                    }};
                }}
                const json = JSON.stringify(payload);
                if (json !== lastSig) {{
                    lastSig = json;
                    document.title = '__AM_BRIDGE__:' + json;
                }}
                const stEl = document.getElementById('am-eng-status');
                if (stEl) {{
                    stEl.textContent = mk
                        ? (mk.isAuthorized ? 'Authorized & Ready (' + ACTIVE_SF.toUpperCase() + ')' : 'Waiting for token authorization...')
                        : (window.__amLastErr ? 'Engine error: ' + window.__amLastErr : 'Loading MusicKit v3 engine...');
                }}
            }}

            function getStoreKit(mk) {{
                if (!mk) return null;
                return mk.storekit
                    || (mk.apiManager && mk.apiManager.store && mk.apiManager.store.storekit)
                    || (mk._services && mk._services.apiManager && mk._services.apiManager.store && mk._services.apiManager.store.storekit)
                    || null;
            }}

            function seedMusicKitAuth(mk, tok, sf, force = false) {{
                const t = (tok || ACTIVE_TOK || '').trim();
                const s = (sf || ACTIVE_SF || 'us').trim().toLowerCase();
                if (!mk || !t || t.length < 20) return;
                if (mk.isAuthorized && !force) return;
                applyTokenToPage(t, s);
                try {{
                    mk.storefrontId = s;
                    const sk = getStoreKit(mk);
                    if (sk) {{
                        sk.storefrontCountryCode = s;
                        if (typeof sk.runTokenValidations === 'function') {{
                            sk.runTokenValidations(t, true);
                        }}
                        sk.userToken = t;
                    }}
                    mk.musicUserToken = t;
                }} catch (_) {{}}
            }}

            async function refreshSubStatus(mk) {{
                const sk = getStoreKit(mk);
                if (!sk || typeof sk.hasMusicSubscription !== 'function') {{
                    window.__amHasSub = null;
                    return;
                }}
                try {{
                    window.__amHasSub = await Promise.race([
                        sk.hasMusicSubscription().then((v) => !!v),
                        new Promise((_, rej) => setTimeout(() => rej(new Error('SUB_TIMEOUT_5S')), 5000))
                    ]);
                }} catch (subErr) {{
                    window.__amHasSub = false;
                    window.__amLastErr = 'SUB_CHECK:' + String((subErr && subErr.message) || subErr);
                }}
                pushState();
            }}

            async function initEngineInstance() {{
                if (configuredMk || !window.MusicKit) return;
                configuredMk = true;
                try {{
                    let mk = null;
                    try {{ mk = window.MusicKit.getInstance(); }} catch (_) {{}}
                    if (!mk) {{
                        await window.MusicKit.configure({{
                            developerToken: DEV_TOK,
                            app: {{ name: 'Apple Music', build: '4.0' }},
                            storefrontId: ACTIVE_SF,
                        }});
                        mk = window.MusicKit.getInstance();
                    }}
                    if (mk) {{
                        seedMusicKitAuth(mk, ACTIVE_TOK, ACTIVE_SF, true);
                        attachEvents(mk);
                        await refreshSubStatus(mk);
                    }}
                }} catch (e) {{
                    configuredMk = false;
                    window.__amLastErr = 'MK_INIT:' + String((e && e.message) || e);
                    pushState();
                }}
            }}

            window.__amSetAuth = function(tok, sf) {{
                applyTokenToPage(tok, sf);
                const mk = window.MusicKit && window.MusicKit.getInstance ? (() => {{ try {{ return window.MusicKit.getInstance(); }} catch (_) {{ return null; }} }})() : null;
                if (mk) seedMusicKitAuth(mk, tok, sf, true);
                pushState();
            }};

            window.__amForcePush = function() {{
                lastSig = '';
                pushState();
            }};

            window.__amPlaySeq = 0;
            window.__amPlayCtx = null;

            async function resolveEquivalentSongId(cid, sf) {{
                if (!cid || cid.startsWith('i.') || cid.startsWith('l.')) return null;
                try {{
                    const url = 'https://amp-api.music.apple.com/v1/catalog/' + encodeURIComponent(sf)
                        + '/songs?filter[equivalents]=' + encodeURIComponent(cid);
                    const r = await fetch(url, {{
                        headers: {{
                            'Authorization': 'Bearer ' + DEV_TOK,
                            'Music-User-Token': ACTIVE_TOK,
                        }},
                    }});
                    if (!r.ok) return null;
                    const j = await r.json();
                    const eq = j && j.data && j.data[0] && j.data[0].id ? String(j.data[0].id) : null;
                    return (eq && eq !== cid) ? eq : null;
                }} catch (_) {{
                    return null;
                }}
            }}

            async function searchStorefrontSongId(title, artist, sf) {{
                const term = ((artist || '') + ' ' + (title || '')).trim();
                if (!term) return null;
                try {{
                    const url = 'https://amp-api.music.apple.com/v1/catalog/' + encodeURIComponent(sf)
                        + '/search?types=songs&limit=5&term=' + encodeURIComponent(term);
                    const r = await fetch(url, {{
                        headers: {{
                            'Authorization': 'Bearer ' + DEV_TOK,
                            'Music-User-Token': ACTIVE_TOK,
                        }},
                    }});
                    if (!r.ok) return null;
                    const j = await r.json();
                    const arr = j && j.results && j.results.songs && j.results.songs.data;
                    if (!Array.isArray(arr) || !arr.length) return null;
                    const tLow = (title || '').trim().toLowerCase();
                    const match = arr.find((s) => String((s && s.attributes && s.attributes.name) || '').trim().toLowerCase() === tLow) || arr[0];
                    return match && match.id ? String(match.id) : null;
                }} catch (_) {{
                    return null;
                }}
            }}

            async function recoverEquivalentPlayback(mk) {{
                const ctx = window.__amPlayCtx;
                if (!mk || !ctx || ctx.seq !== window.__amPlaySeq || ctx.recovering) return false;
                ctx.recovering = true;
                try {{
                    while (ctx.step < 3 && ctx.seq === window.__amPlaySeq) {{
                        ctx.step += 1;
                        let targetQueue = null;
                        if (ctx.step === 1 && ctx.lid && ctx.lid.startsWith('i.') && !ctx.triedLib) {{
                            ctx.triedLib = true;
                            targetQueue = {{ librarySong: ctx.lid }};
                        }} else if (ctx.step === 2 && ctx.cid && !ctx.cid.startsWith('i.') && !ctx.cid.startsWith('l.')) {{
                            const eqId = await resolveEquivalentSongId(ctx.cid, ctx.sf);
                            if (eqId && !ctx.triedIds.has(eqId)) {{
                                ctx.triedIds.add(eqId);
                                targetQueue = {{ song: eqId }};
                            }}
                        }} else if (ctx.step === 3 && (ctx.title || ctx.artist)) {{
                            const foundId = await searchStorefrontSongId(ctx.title, ctx.artist, ctx.sf);
                            if (foundId && !ctx.triedIds.has(foundId)) {{
                                ctx.triedIds.add(foundId);
                                targetQueue = {{ song: foundId }};
                            }}
                        }}
                        if (!targetQueue) continue;
                        window.__amLastErr = null;
                        try {{
                            await mk.setQueue(targetQueue);
                            if (typeof ctx.volume === 'number') {{
                                mk.volume = Math.max(0, Math.min(1, ctx.volume));
                            }}
                            await mk.play();
                            pushState();
                            return true;
                        }} catch (recErr) {{
                            const msg = String((recErr && (recErr.errorCode || recErr.message)) || recErr);
                            if (!msg.includes('CONTENT_EQUIVALENT')) {{
                                window.__amLastErr = 'PLAYBACK_ERROR:' + msg;
                                pushState();
                                return false;
                            }}
                        }}
                    }}
                }} finally {{
                    ctx.recovering = false;
                }}
                return false;
            }}

            function attachEvents(mk) {{
                if (!mk || attachedMk) return;
                attachedMk = true;
                try {{
                    ['playbackStateDidChange', 'playbackTimeDidChange', 'playbackDurationDidChange', 'authorizationStatusDidChange', 'mediaItemStateDidChange']
                        .forEach((ev) => mk.addEventListener(ev, pushState));
                    mk.addEventListener('mediaPlaybackError', async (err) => {{
                        const code = String((err && (err.errorCode || err.code || err.message)) || err);
                        if (code.includes('CONTENT_EQUIVALENT')) {{
                            const ok = await recoverEquivalentPlayback(mk);
                            if (ok) return;
                        }}
                        window.__amLastErr = 'PLAYBACK_ERROR:' + code;
                        pushState();
                    }});
                }} catch (_) {{}}
                pushState();
            }}

            let pollTimer = null;
            function schedulePoll() {{
                const mk = window.MusicKit && window.MusicKit.getInstance ? (() => {{ try {{ return window.MusicKit.getInstance(); }} catch (_) {{ return null; }} }})() : null;
                const delay = (mk && mk.isPlaying) ? 380 : 2000;
                pollTimer = setTimeout(() => {{
                    initEngineInstance();
                    pushState();
                    schedulePoll();
                }}, delay);
            }}
            schedulePoll();

            window.__amWebPlay = async function(opts) {{
                window.__amLastErr = null;
                if (opts && opts.userToken) {{
                    applyTokenToPage(opts.userToken, opts.storefront || ACTIVE_SF);
                }}
                await initEngineInstance();
                let mk = null;
                for (let i = 0; i < 32; i++) {{
                    await initEngineInstance();
                    try {{ mk = window.MusicKit && window.MusicKit.getInstance ? window.MusicKit.getInstance() : null; }} catch (_) {{}}
                    if (mk) break;
                    await new Promise((r) => setTimeout(r, 200));
                }}
                if (!mk) {{
                    window.__amLastErr = 'MUSICKIT_NOT_READY';
                    pushState();
                    return;
                }}
                seedMusicKitAuth(mk, (opts && opts.userToken) || ACTIVE_TOK, (opts && opts.storefront) || ACTIVE_SF, true);
                if (!mk.isAuthorized) {{
                    window.__amLastErr = 'NOT_AUTHORIZED';
                    pushState();
                    return;
                }}
                if (window.__amHasSub !== true) {{
                    await refreshSubStatus(mk);
                }}

                const cid = opts && opts.catalogId ? String(opts.catalogId).trim() : '';
                const lid = opts && opts.libraryId ? String(opts.libraryId).replace(/^am-/, '').trim() : '';
                const sf = (opts && opts.storefront ? String(opts.storefront) : ACTIVE_SF).trim().toLowerCase() || 'us';
                const seq = (window.__amPlaySeq || 0) + 1;
                window.__amPlaySeq = seq;
                window.__amPlayCtx = {{
                    seq,
                    cid,
                    lid,
                    sf,
                    title: opts && opts.title ? String(opts.title) : '',
                    artist: opts && opts.artist ? String(opts.artist) : '',
                    volume: opts && typeof opts.volume === 'number' ? opts.volume : 0.85,
                    step: 0,
                    recovering: false,
                    triedLib: !(cid && !cid.startsWith('i.') && !cid.startsWith('l.')),
                    triedIds: new Set(cid ? [cid] : []),
                }};

                try {{
                    if (cid && !cid.startsWith('i.') && !cid.startsWith('l.')) {{
                        await mk.setQueue({{ song: cid }});
                    }} else if (lid) {{
                        await mk.setQueue({{ librarySong: lid }});
                    }}
                    if (opts && typeof opts.volume === 'number') {{
                        mk.volume = Math.max(0, Math.min(1, opts.volume));
                    }}
                    await mk.play();
                    const np = mk.nowPlayingItem;
                    if (np && np.playbackType === 1 && !window.__amLastErr) {{
                        window.__amLastErr = 'PREVIEW_ONLY:drm=' + String(window.__amDrmKey || 'none')
                            + ';sub=' + String(window.__amHasSub)
                            + ';drmErr=' + String(window.__amDrmErr || '');
                    }}
                    pushState();
                }} catch (e) {{
                    const errStr = String((e && (e.errorCode || e.message)) || e);
                    if (errStr.includes('CONTENT_EQUIVALENT')) {{
                        const ok = await recoverEquivalentPlayback(mk);
                        if (ok) return;
                    }}
                    window.__amLastErr = 'PLAYBACK_ERROR:' + errStr;
                    pushState();
                }}
            }};

            window.__amWebControl = async function(action, value) {{
                let mk = null;
                try {{ mk = window.MusicKit && window.MusicKit.getInstance ? window.MusicKit.getInstance() : null; }} catch (_) {{}}
                if (!mk) return;
                try {{
                    if (action === 'play') await mk.play();
                    else if (action === 'pause') await mk.pause();
                    else if (action === 'stop') await mk.stop();
                    else if (action === 'seek' && typeof value === 'number') await mk.seekToTime(value);
                    else if (action === 'volume' && typeof value === 'number') mk.volume = Math.max(0, Math.min(1, value));
                }} catch (_) {{}}
                pushState();
            }};

            let engineDomBooted = false;
            function bootEngineDom() {{
                if (engineDomBooted) return;
                engineDomBooted = true;
                if (document.body) {{
                    document.body.innerHTML = '';
                    document.body.style.cssText = 'margin:0;min-height:100vh;display:grid;place-items:center;background:#14161a;color:#f3f4f6;font-family:system-ui,Segoe UI,sans-serif;';
                    const card = document.createElement('div');
                    card.style.cssText = 'padding:24px 28px;border-radius:14px;background:#1e2128;border:1px solid rgba(255,255,255,0.12);text-align:center;max-width:420px;box-shadow:0 16px 40px rgba(0,0,0,0.45);';
                    const h = document.createElement('h2');
                    h.textContent = 'Apple Music Audio Engine';
                    h.style.cssText = 'margin:0 0 8px;font-size:18px;';
                    const st = document.createElement('p');
                    st.id = 'am-eng-status';
                    st.textContent = 'Initializing MusicKit v3...';
                    st.style.cssText = 'margin:0 0 18px;font-size:13px;color:#a5b4fc;';
                    const hideBtn = document.createElement('button');
                    hideBtn.textContent = 'Return to iTunes UI';
                    hideBtn.style.cssText = 'background:#2d73d6;color:#fff;border:none;border-radius:8px;padding:8px 16px;font-size:13px;font-weight:600;cursor:pointer;';
                    hideBtn.onclick = () => window.close();
                    card.appendChild(h);
                    card.appendChild(st);
                    card.appendChild(hideBtn);
                    document.body.appendChild(card);
                }}

                if (!document.querySelector('script[data-am-mk]')) {{
                    const s = document.createElement('script');
                    s.setAttribute('data-am-mk', '1');
                    s.src = 'https://js-cdn.music.apple.com/musickit/v3/musickit.js';
                    s.async = true;
                    s.onload = () => initEngineInstance();
                    s.onerror = () => {{
                        window.__amLastErr = 'MK_SCRIPT_ERR:Failed to load musickit.js';
                        pushState();
                    }};
                    const headEl = document.head || document.getElementsByTagName('head')[0] || document.documentElement;
                    headEl.appendChild(s);
                }}
                pushState();
            }}

            document.addEventListener('musickitloaded', () => initEngineInstance());
            if (document.readyState === 'loading') {{
                window.addEventListener('DOMContentLoaded', bootEngineDom, {{ once: true }});
            }} else {{
                bootEngineDom();
            }}
        }})();
    "#
    );

    let app_handle = app.clone();
    #[allow(unused_mut)]
    let mut builder = WebviewWindowBuilder::new(app, "apple-music-web", WebviewUrl::External(url))
        .title("Apple Music Web Audio Engine (Replay Sign-In)")
        .inner_size(1160.0, 760.0)
        .visible(show)
        .background_throttling(tauri::utils::config::BackgroundThrottlingPolicy::Disabled)
        .additional_browser_args(SHARED_BROWSER_ARGS)
        .initialization_script(&helper_script)
        .on_document_title_changed(move |_window, title| {
            if let Some(json_str) = title.strip_prefix("__AM_BRIDGE__:") {
                if let Ok(diag_dir) = app_handle.path().app_local_data_dir() {
                    use std::io::Write;
                    let _ = std::fs::create_dir_all(&diag_dir);
                    if let Ok(mut f) = std::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(diag_dir.join("apple_web_diag.log"))
                    {
                        let _ = writeln!(f, "{}", json_str);
                    }
                }
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(json_str) {
                    let _ = app_handle.emit("apple-web-state", val);
                }
            }
        });
    #[cfg(target_os = "macos")]
    {
        builder = builder.user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15");
    }
    let win = builder.build().map_err(|e| e.to_string())?;

    let win_clone = win.clone();
    win.on_window_event(move |ev| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = ev {
            api.prevent_close();
            let _ = win_clone.hide();
        }
    });

    Ok(())
}

const SHARED_BROWSER_ARGS: &str = "--autoplay-policy=no-user-gesture-required";

#[tauri::command]
async fn apple_web_init(
    app: AppHandle,
    state: State<'_, AppState>,
    show: Option<bool>,
) -> Result<(), String> {
    ensure_apple_web_window(&app, &state, show.unwrap_or(false)).await
}

#[tauri::command]
async fn apple_web_play(
    app: AppHandle,
    state: State<'_, AppState>,
    catalog_id: Option<String>,
    library_id: Option<String>,
    title: Option<String>,
    artist: Option<String>,
    volume: Option<f64>,
) -> Result<(), String> {
    ensure_apple_web_window(&app, &state, false).await?;
    let w = app
        .get_webview_window("apple-music-web")
        .ok_or("Apple Music Web engine unavailable")?;
    let (user_token, storefront) = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        (
            guard.session.music_user_token.clone(),
            guard.session.storefront.clone(),
        )
    };
    let payload = serde_json::json!({
        "catalogId": catalog_id,
        "libraryId": library_id,
        "title": title,
        "artist": artist,
        "volume": volume.unwrap_or(0.85),
        "userToken": user_token,
        "storefront": storefront,
    });
    let js = format!("window.__amWebPlay && window.__amWebPlay({});", payload);
    w.eval(&js).map_err(|e| e.to_string())
}

#[tauri::command]
async fn apple_web_control(
    app: AppHandle,
    action: String,
    value: Option<f64>,
) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("apple-music-web") {
        if action == "show" {
            let _ = w.show();
            let _ = w.set_focus();
            return Ok(());
        }
        if action == "hide" {
            let _ = w.hide();
            return Ok(());
        }
        let act_json = serde_json::to_string(&action).unwrap_or_else(|_| "\"\"".to_string());
        let val_json = serde_json::to_string(&value).unwrap_or_else(|_| "null".to_string());
        let js = format!(
            "window.__amWebControl && window.__amWebControl({}, {});",
            act_json, val_json
        );
        w.eval(&js).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
async fn open_apple_music_web(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    ensure_apple_web_window(&app, &state, true).await
}

#[tauri::command]
async fn open_apple_login_window(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    if let Some(existing) = app.get_webview_window("apple-music-login") {
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let url = "https://music.apple.com"
        .parse::<tauri::Url>()
        .map_err(|e| e.to_string())?;
    let probe_url = "https://music.apple.com"
        .parse::<tauri::Url>()
        .map_err(|e| e.to_string())?;

    let login_watcher_script = r#"
        (function() {
            if (window.__amLoginWatch) return;
            window.__amLoginWatch = true;
            setInterval(() => {
                try {
                    const lsTok = localStorage.getItem('music.ampwebplay.media-user-token') || '';
                    if (lsTok && lsTok.length > 24 && window.__amLastSeenLoginTok !== lsTok) {
                        window.__amLastSeenLoginTok = lsTok;
                        document.title = '__AM_LOGIN_TOK__:' + lsTok;
                    }
                } catch (_) {}
            }, 900);
        })();
    "#;

    let ls_tok_holder: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
    let ls_tok_for_title = Arc::clone(&ls_tok_holder);

    #[allow(unused_mut)]
    let mut login_builder = WebviewWindowBuilder::new(&app, "apple-music-login", WebviewUrl::External(url))
        .title("Sign in to Apple Music")
        .inner_size(980.0, 740.0)
        .center()
        .visible(true)
        .additional_browser_args(SHARED_BROWSER_ARGS)
        .initialization_script(login_watcher_script)
        .on_document_title_changed(move |_w, title| {
            if let Some(tok) = title.strip_prefix("__AM_LOGIN_TOK__:") {
                let clean = tok.trim().to_string();
                if clean.len() > 24 {
                    if let Ok(mut g) = ls_tok_for_title.lock() {
                        *g = Some(clean);
                    }
                }
            }
        });
    #[cfg(target_os = "macos")]
    {
        login_builder = login_builder.user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15");
    }
    let win = login_builder.build().map_err(|e| e.to_string())?;

    let app_handle = app.clone();
    let http_client = state.http.clone();
    let old_tok = state
        .store
        .lock()
        .ok()
        .and_then(|g| g.session.music_user_token.clone())
        .unwrap_or_default();

    tauri::async_runtime::spawn(async move {
        let mut checked = std::collections::HashSet::<String>::new();
        if !old_tok.is_empty() {
            // Allow re-verifying old_tok once just in case it became valid, otherwise track tested tokens
        }
        loop {
            tokio::time::sleep(std::time::Duration::from_millis(900)).await;
            let Some(login_win) = app_handle.get_webview_window("apple-music-login") else {
                break;
            };

            let mut candidate: Option<String> = None;
            if let Ok(cookies) = login_win.cookies_for_url(probe_url.clone()) {
                for c in cookies {
                    if c.name() == "media-user-token" {
                        let val = c.value().trim().to_string();
                        if val.len() > 24 && !checked.contains(&val) {
                            candidate = Some(val);
                            break;
                        }
                    }
                }
            }
            if candidate.is_none() {
                if let Ok(g) = ls_tok_holder.lock() {
                    if let Some(ref val) = *g {
                        if val.len() > 24 && !checked.contains(val) {
                            candidate = Some(val.clone());
                        }
                    }
                }
            }

            if let Some(tok) = candidate {
                checked.insert(tok.clone());
                if let Ok(storefront) = apple_api::verify_user_token(&http_client, &tok).await {
                    let st = app_handle.state::<AppState>();
                    let current_name = st
                        .store
                        .lock()
                        .map(|g| g.session.user_name.clone())
                        .unwrap_or_else(|_| "lucaciu".to_string());
                    let new_sess = AppleSession {
                        music_user_token: Some(tok.clone()),
                        user_name: current_name,
                        storefront: storefront.clone(),
                        has_musickit_auth: true,
                    };
                    if let Ok(saved) = st.update_session(new_sess) {
                        if let Some(w) = app_handle.get_webview_window("apple-music-web") {
                            let t_js = serde_json::to_string(&tok).unwrap_or_else(|_| "\"\"".to_string());
                            let sf_js = serde_json::to_string(&storefront).unwrap_or_else(|_| "\"us\"".to_string());
                            let _ = w.eval(&format!("window.__amSetAuth && window.__amSetAuth({}, {});", t_js, sf_js));
                        }
                        let _ = app_handle.emit("am-login-success", saved);
                    }
                    let _ = login_win.close();
                    break;
                }
            }
        }
        drop(win);
    });

    Ok(())
}

fn launch_system_uri(uri: &str) -> Result<(), String> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        std::process::Command::new("cmd")
            .args(["/C", "start", "", uri])
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(uri)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        std::process::Command::new("xdg-open")
            .arg(uri)
            .spawn()
            .map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ShareLinkInfo {
    url: String,
    artwork_url: Option<String>,
    resolved_catalog: bool,
}

#[tauri::command]
async fn resolve_share_link(
    state: State<'_, AppState>,
    rpc: State<'_, DiscordRpcManager>,
    kind: String,
    remote_id: Option<String>,
    title: Option<String>,
    artist: Option<String>,
    album: Option<String>,
    artwork_url: Option<String>,
) -> Result<ShareLinkInfo, String> {
    let sf = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        if guard.session.storefront.trim().is_empty() {
            "us".to_string()
        } else {
            guard.session.storefront.clone()
        }
    };

    let clean_id = remote_id
        .as_deref()
        .map(|s| s.trim())
        .filter(|s| !s.is_empty() && !s.starts_with("i.") && !s.starts_with("l."));
    let title_s = title.as_deref().unwrap_or("").trim();
    let artist_s = artist.as_deref().unwrap_or("").trim();
    let album_s = album.as_deref().unwrap_or("").trim();

    if kind == "album" || kind == "artist" {
        let entity = if kind == "album" { "album" } else { "musicArtist" };
        let url_field = if kind == "album" { "collectionViewUrl" } else { "artistLinkUrl" };
        let fallback_url = if let Some(cid) = clean_id {
            format!("https://music.apple.com/{}/{}/{}", sf, kind, cid)
        } else {
            let q = if kind == "album" {
                format!("{} {}", artist_s, title_s)
            } else {
                artist_s.to_string()
            };
            format!(
                "https://music.apple.com/{}/search?term={}",
                sf,
                urlencoding::encode(q.trim())
            )
        };

        let query_url = if let Some(cid) = clean_id {
            format!(
                "https://itunes.apple.com/lookup?id={}&country={}",
                urlencoding::encode(cid),
                sf
            )
        } else {
            let term = if kind == "album" {
                format!("{} {}", artist_s, if title_s.is_empty() { album_s } else { title_s })
            } else {
                artist_s.to_string()
            };
            format!(
                "https://itunes.apple.com/search?term={}&country={}&entity={}&limit=1",
                urlencoding::encode(term.trim()),
                sf,
                entity
            )
        };

        if let Ok(resp) = state.http.get(&query_url).send().await {
            if let Ok(val) = resp.json::<serde_json::Value>().await {
                if let Some(it) = val.pointer("/results/0") {
                    if let Some(found_url) = it.get(url_field).and_then(|v| v.as_str()) {
                        let art = it
                            .get("artworkUrl100")
                            .and_then(|v| v.as_str())
                            .map(|s| s.replace("100x100bb", "600x600bb"))
                            .or(artwork_url);
                        return Ok(ShareLinkInfo {
                            url: found_url.to_string(),
                            artwork_url: art,
                            resolved_catalog: true,
                        });
                    }
                }
            }
        }

        return Ok(ShareLinkInfo {
            url: fallback_url,
            artwork_url,
            resolved_catalog: clean_id.is_some(),
        });
    }

    let entry = rpc
        .resolve_apple_links(
            &state.http,
            &sf,
            remote_id.as_deref(),
            artist_s,
            title_s,
            artwork_url.as_deref(),
        )
        .await;
    let url = entry.song_url.unwrap_or_else(|| {
        let q = format!("{} {}", artist_s, title_s);
        format!(
            "https://music.apple.com/{}/search?term={}",
            sf,
            urlencoding::encode(q.trim())
        )
    });
    let resolved_catalog = !url.contains("/search?term=");
    Ok(ShareLinkInfo {
        url,
        artwork_url: entry.artwork_url.or(artwork_url),
        resolved_catalog,
    })
}

#[tauri::command]
fn open_external_url(url: String) -> Result<(), String> {
    let trimmed = url.trim();
    if !trimmed.starts_with("https://") && !trimmed.starts_with("http://") {
        return Err("External URL must start with http:// or https://".to_string());
    }
    launch_system_uri(trimmed)
}

#[tauri::command]
fn open_in_apple_music_app(
    state: State<'_, AppState>,
    catalog_id: Option<String>,
    title: Option<String>,
    artist: Option<String>,
) -> Result<(), String> {
    let sf = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        if guard.session.storefront.trim().is_empty() {
            "us".to_string()
        } else {
            guard.session.storefront.clone()
        }
    };
    let uri = if let Some(cid) = catalog_id.as_deref().filter(|s| !s.is_empty() && !s.starts_with("i.") && !s.starts_with("l.")) {
        format!("musics://music.apple.com/{}/song/{}", sf, cid)
    } else {
        let q = format!("{} {}", artist.unwrap_or_default(), title.unwrap_or_default());
        format!(
            "musics://music.apple.com/{}/search?term={}",
            sf,
            urlencoding::encode(q.trim())
        )
    };
    launch_system_uri(&uri)
}

#[tauri::command]
fn window_minimize(window: tauri::WebviewWindow) -> Result<(), String> {
    window.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_toggle_maximize(app: AppHandle) -> Result<bool, String> {
    if let Some(w) = app.get_webview_window("main") {
        let is_max = w.is_maximized().map_err(|e| e.to_string())?;
        if is_max {
            w.unmaximize().map_err(|e| e.to_string())?;
            return Ok(false);
        } else {
            w.maximize().map_err(|e| e.to_string())?;
            return Ok(true);
        }
    }
    Ok(false)
}

#[tauri::command]
async fn update_discord_presence(
    state: State<'_, AppState>,
    rpc: State<'_, DiscordRpcManager>,
    mut presence: DiscordPresenceInput,
) -> Result<(), String> {
    let (enabled, show_unreleased, display_mode, client_id, sf) = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        (
            guard.settings.discord_rpc_enabled,
            guard.settings.discord_show_unreleased,
            guard.settings.discord_display_mode.clone(),
            guard.settings.discord_client_id.clone(),
            guard.session.storefront.clone(),
        )
    };
    if !enabled || (presence.is_unreleased && !show_unreleased) {
        return rpc.clear(&client_id).await;
    }
    if presence.storefront.is_none() && !sf.trim().is_empty() {
        presence.storefront = Some(sf);
    }
    if presence.display_mode.is_none() && !display_mode.trim().is_empty() {
        presence.display_mode = Some(display_mode);
    }
    let _ = rpc.update(&state.http, &client_id, presence).await;
    Ok(())
}

#[tauri::command]
async fn clear_discord_presence(
    state: State<'_, AppState>,
    rpc: State<'_, DiscordRpcManager>,
) -> Result<(), String> {
    let client_id = {
        let guard = state.store.lock().map_err(|e| e.to_string())?;
        guard.settings.discord_client_id.clone()
    };
    let _ = rpc.clear(&client_id).await;
    Ok(())
}

#[tauri::command]
async fn set_mini_player_mode(
    app: AppHandle,
    enabled: bool,
    expanded: Option<bool>,
) -> Result<bool, String> {
    let target_h = if expanded.unwrap_or(false) { 620.0 } else { 154.0 };
    if enabled {
        if let Some(w) = app.get_webview_window("miniplayer") {
            let _ = w.set_size(Size::Logical(LogicalSize::new(350.0, target_h)));
            let _ = w.show();
            let _ = w.unminimize();
            let _ = w.set_focus();
            let _ = app.emit_to("main", "mini-window-state", serde_json::json!({ "open": true }));
            return Ok(true);
        }

        let mut builder = WebviewWindowBuilder::new(
            &app,
            "miniplayer",
            WebviewUrl::App("index.html?mini=1".into()),
        )
        .title("RustTunes MiniPlayer")
        .inner_size(350.0, target_h)
        .min_inner_size(310.0, 140.0)
        .decorations(false)
        .always_on_top(true)
        .resizable(true)
        .visible(true)
        .focused(true)
        .skip_taskbar(false)
        .background_color(tauri::window::Color(20, 20, 22, 255))
        .additional_browser_args(SHARED_BROWSER_ARGS)
        .initialization_script("window.__IS_MINIPLAYER_WINDOW = true;");

        if let Some(main_win) = app.get_webview_window("main") {
            if let (Ok(pos), Ok(size), Ok(sf)) = (
                main_win.outer_position(),
                main_win.outer_size(),
                main_win.scale_factor(),
            ) {
                let scale = sf.max(0.5);
                let mx = pos.x as f64 / scale;
                let my = pos.y as f64 / scale;
                let mw = size.width as f64 / scale;
                let init_x = (mx + mw - 374.0).max(24.0);
                let init_y = my + 72.0;
                builder = builder.position(init_x, init_y);
            }
        }

        let w = builder.build().map_err(|e| e.to_string())?;
        let app_h = app.clone();
        w.on_window_event(move |ev| {
            if matches!(ev, tauri::WindowEvent::Destroyed) {
                let _ = app_h.emit_to("main", "mini-window-state", serde_json::json!({ "open": false }));
            }
        });
        let _ = w.show();
        let _ = w.set_focus();
        let _ = app.emit_to("main", "mini-window-state", serde_json::json!({ "open": true }));
        Ok(true)
    } else {
        if let Some(w) = app.get_webview_window("miniplayer") {
            let _ = w.destroy();
        }
        let _ = app.emit_to("main", "mini-window-state", serde_json::json!({ "open": false }));
        Ok(false)
    }
}

#[tauri::command]
async fn set_mini_player_size(app: AppHandle, expanded: bool) -> Result<(), String> {
    let Some(w) = app.get_webview_window("miniplayer") else {
        return Ok(());
    };
    let scale = w.scale_factor().unwrap_or(1.0).max(0.5);
    let cur_w = w
        .inner_size()
        .ok()
        .map(|s| s.to_logical::<f64>(scale).width)
        .filter(|width| *width >= 310.0 && *width <= 520.0)
        .unwrap_or(350.0);
    let target_h = if expanded { 620.0 } else { 154.0 };
    let _ = w.set_size(Size::Logical(LogicalSize::new(cur_w, target_h)));
    Ok(())
}

#[tauri::command]
async fn focus_main_window(app: AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
    }
    Ok(())
}

#[tauri::command]
fn sync_mini_state(
    app: AppHandle,
    mini_sync: State<'_, MiniSyncState>,
    payload: serde_json::Value,
) -> Result<(), String> {
    if let Ok(mut guard) = mini_sync.0.lock() {
        *guard = Some(payload.clone());
    }
    let _ = app.emit_to("miniplayer", "mini-state-sync", payload);
    Ok(())
}

#[tauri::command]
fn get_mini_sync_snapshot(mini_sync: State<'_, MiniSyncState>) -> Option<serde_json::Value> {
    mini_sync.0.lock().ok().and_then(|g| g.clone())
}

#[tauri::command]
fn dispatch_mini_command(app: AppHandle, payload: serde_json::Value) -> Result<(), String> {
    let _ = app.emit_to("main", "mini-command", payload);
    Ok(())
}

#[tauri::command]
fn set_fullscreen_mode(app: AppHandle, enabled: bool) -> Result<bool, String> {
    if let Some(w) = app.get_webview_window("main") {
        let cur = w.is_fullscreen().unwrap_or(false);
        if cur != enabled {
            w.set_fullscreen(enabled).map_err(|e| e.to_string())?;
        }
        return Ok(w.is_fullscreen().unwrap_or(enabled));
    }
    Ok(false)
}

#[tauri::command]
fn window_close(app: AppHandle, window: tauri::WebviewWindow) -> Result<(), String> {
    if window.label() == "miniplayer" {
        let _ = window.destroy();
        let _ = app.emit_to("main", "mini-window-state", serde_json::json!({ "open": false }));
        return Ok(());
    }
    if let Some(w) = app.get_webview_window("miniplayer") {
        let _ = w.destroy();
    }
    if let Some(w) = app.get_webview_window("apple-music-web") {
        let _ = w.destroy();
    }
    if let Some(w) = app.get_webview_window("main") {
        w.close().map_err(|e| e.to_string())?;
    }
    app.exit(0);
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
#[tauri::command]
fn get_audio_telemetry() -> audio_loopback::AudioTelemetry {
    audio_loopback::poll_audio_telemetry()
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let app_data_dir = app
                .path()
                .app_data_dir()
                .map_err(|e| e.to_string())?;
            let state = AppState::new(app_data_dir.clone())?;
            let ai_mgr = AiLyricsManager::new(&app_data_dir)?;
            let stream_engine = Arc::new(StreamEngine::start(app_data_dir)?);
            let discord_rpc = DiscordRpcManager::new();
            app.manage(state);
            app.manage(ai_mgr);
            app.manage(stream_engine);
            app.manage(discord_rpc);
            app.manage(MiniSyncState(Mutex::new(None)));
            if let Some(main_win) = app.get_webview_window("main") {
                let h = app.handle().clone();
                main_win.on_window_event(move |ev| {
                    match ev {
                        tauri::WindowEvent::CloseRequested { .. } => {
                            if let Some(w) = h.get_webview_window("miniplayer") {
                                let _ = w.destroy();
                            }
                            if let Some(w) = h.get_webview_window("apple-music-web") {
                                let _ = w.destroy();
                            }
                            h.exit(0);
                        }
                        tauri::WindowEvent::DragDrop(drop_ev) => match drop_ev {
                            tauri::DragDropEvent::Enter { paths, .. } => {
                                let str_paths: Vec<String> = paths
                                    .iter()
                                    .map(|p| p.to_string_lossy().to_string())
                                    .collect();
                                let _ = h.emit("am-drag-enter", str_paths);
                            }
                            tauri::DragDropEvent::Leave => {
                                let _ = h.emit("am-drag-leave", ());
                            }
                            tauri::DragDropEvent::Drop { paths, .. } => {
                                let str_paths: Vec<String> = paths
                                    .iter()
                                    .map(|p| p.to_string_lossy().to_string())
                                    .collect();
                                let _ = h.emit("am-file-drop", str_paths);
                            }
                            _ => {}
                        },
                        _ => {}
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_bootstrap_state,
            scan_local_library,
            add_music_folder,
            import_dropped_files,
            sync_local_uploads_to_apple_cloud,
            import_apple_library,
            assign_custom_cover_file,
            save_cover_rule,
            save_remote_cover_rule,
            delete_cover_rule,
            search_tenor_gifs,
            search_catalog,
            get_album_detail,
            get_artist_detail,
            get_track_metadata,
            get_charts_songs,
            get_motion_artwork,
            get_lyrics,
            generate_ai_lyrics,
            clear_ai_lyrics_cache,
            save_plain_lyrics_cache,
            toggle_favorite,
            toggle_pin_album,
            remove_library_track,
            create_playlist,
            add_track_to_playlist,
            update_session,
            update_settings,
            import_custom_font,
            delete_custom_font,
            get_musickit_dev_token,
            login_with_token,
            logout_apple,
            get_apple_playlists,
            get_apple_playlist_tracks,
            get_apple_library_songs,
            get_apple_library_albums,
            add_album_to_library,
            remove_album_from_library,
            get_apple_recent_played,
            get_apple_favorites_tracks,
            start_spotify_oauth_login,
            login_spotify_with_token,
            logout_spotify,
            refresh_spotify_token,
            get_spotify_playlists,
            get_spotify_playlist_tracks,
            get_spotify_saved_tracks,
            get_spotify_saved_albums,
            get_spotify_recently_played,
            search_spotify_catalog,
            get_spotify_album_detail,
            spotify_player_control,
            resolve_full_stream,
            resolve_local_file_stream,
            resolve_cloud_upload_stream,
            invalidate_stream,
            prefetch_streams,
            apple_web_init,
            apple_web_play,
            apple_web_control,
            open_in_apple_music_app,
            resolve_share_link,
            open_external_url,
            open_apple_music_web,
            open_apple_login_window,
            update_discord_presence,
            clear_discord_presence,
            window_minimize,
            window_toggle_maximize,
            set_mini_player_mode,
            set_mini_player_size,
            focus_main_window,
            sync_mini_state,
            get_mini_sync_snapshot,
            dispatch_mini_command,
            set_fullscreen_mode,
            window_close,
            get_audio_telemetry,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Apple Music Rust");
}
