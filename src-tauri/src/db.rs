use crate::models::{
    AiLyricsCacheEntry, AnimatedCoverRule, AppSettings, AppleSession, CustomFontEntry,
    PersistedStore, Playlist, SpotifySession, Track,
};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

pub struct AppState {
    pub store: Mutex<PersistedStore>,
    pub store_path: PathBuf,
    pub covers_dir: PathBuf,
    pub cache_art_dir: PathBuf,
    pub uploads_dir: PathBuf,
    pub fonts_dir: PathBuf,
    pub lyrics_cache_path: PathBuf,
    pub lyrics_cache: Mutex<HashMap<String, AiLyricsCacheEntry>>,
    pub http: reqwest::Client,
}

impl AppState {
    pub fn new(app_data_dir: PathBuf) -> Result<Self, String> {
        fs::create_dir_all(&app_data_dir).map_err(|e| e.to_string())?;
        let covers_dir = app_data_dir.join("covers");
        let cache_art_dir = app_data_dir.join("cache_art");
        let uploads_dir = app_data_dir.join("uploads");
        let fonts_dir = app_data_dir.join("fonts");
        let lyrics_cache_path = app_data_dir.join("lyrics_cache.json");
        fs::create_dir_all(&covers_dir).map_err(|e| e.to_string())?;
        fs::create_dir_all(&cache_art_dir).map_err(|e| e.to_string())?;
        fs::create_dir_all(&uploads_dir).map_err(|e| e.to_string())?;
        fs::create_dir_all(&fonts_dir).map_err(|e| e.to_string())?;

        let lyrics_cache: HashMap<String, AiLyricsCacheEntry> = if lyrics_cache_path.exists() {
            let raw = fs::read_to_string(&lyrics_cache_path).unwrap_or_default();
            serde_json::from_str(&raw).unwrap_or_default()
        } else {
            HashMap::new()
        };

        let store_path = app_data_dir.join("store.json");
        let mut store = if store_path.exists() {
            let raw = fs::read_to_string(&store_path).unwrap_or_default();
            serde_json::from_str::<PersistedStore>(&raw).unwrap_or_default()
        } else {
            PersistedStore::default()
        };

        // Ensure sensible default music folders on Windows & macOS
        if store.settings.music_folders.is_empty() {
            if let Some(home) = crate::library::user_home_dir() {
                let music = home.join("Music");
                if music.exists() {
                    store
                        .settings
                        .music_folders
                        .push(music.to_string_lossy().to_string());
                }
            }
        }

        let http = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(12))
            .build()
            .map_err(|e| e.to_string())?;

        Ok(Self {
            store: Mutex::new(store),
            store_path,
            covers_dir,
            cache_art_dir,
            uploads_dir,
            fonts_dir,
            lyrics_cache_path,
            lyrics_cache: Mutex::new(lyrics_cache),
            http,
        })
    }

    pub fn ai_lyrics_key(track: &Track) -> String {
        if track.audio_path.is_some()
            || track.source_type == "local"
            || track.source_type == "local_upload"
            || track.source_type == "cloud_upload"
        {
            format!("id:{}", track.id)
        } else {
            let bucket = (track.duration / 5) * 5;
            format!("meta:{}::{}", track.track_key, bucket)
        }
    }

    pub fn get_cached_ai_lyrics(&self, key: &str) -> Option<AiLyricsCacheEntry> {
        self.lyrics_cache.lock().ok().and_then(|g| {
            g.get(key).cloned().map(|mut e| {
                e.plain_lyrics = repair_utf8_mojibake(&e.plain_lyrics);
                e.lrc = e.lrc.map(|l| repair_utf8_mojibake(&l));
                e
            })
        })
    }

    pub fn save_cached_ai_lyrics(&self, entry: AiLyricsCacheEntry) -> Result<(), String> {
        let json = {
            let mut guard = self.lyrics_cache.lock().map_err(|e| e.to_string())?;
            guard.insert(entry.key.clone(), entry);
            serde_json::to_string_pretty(&*guard).map_err(|e| e.to_string())?
        };
        let tmp = self.lyrics_cache_path.with_extension("json.tmp");
        fs::write(&tmp, json).map_err(|e| e.to_string())?;
        fs::rename(&tmp, &self.lyrics_cache_path).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn clear_cached_ai_lyrics(&self, key: &str) -> Result<(), String> {
        let json = {
            let mut guard = self.lyrics_cache.lock().map_err(|e| e.to_string())?;
            guard.remove(key);
            serde_json::to_string_pretty(&*guard).map_err(|e| e.to_string())?
        };
        let tmp = self.lyrics_cache_path.with_extension("json.tmp");
        fs::write(&tmp, json).map_err(|e| e.to_string())?;
        fs::rename(&tmp, &self.lyrics_cache_path).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn save(&self) -> Result<(), String> {
        let guard = self.store.lock().map_err(|e| e.to_string())?;
        let json = serde_json::to_string_pretty(&*guard).map_err(|e| e.to_string())?;
        let tmp_path = self.store_path.with_extension("json.tmp");
        fs::write(&tmp_path, json).map_err(|e| e.to_string())?;
        fs::rename(&tmp_path, &self.store_path).map_err(|e| e.to_string())?;
        Ok(())
    }

    fn resolve_cover_ext_and_kind(ext_raw: &str) -> Result<(String, String), String> {
        let ext = ext_raw.trim().trim_start_matches('.').to_lowercase();
        let media_kind = match ext.as_str() {
            "mp4" | "webm" | "mov" | "m4v" => "video",
            "gif" | "webp" | "apng" | "png" | "jpg" | "jpeg" => "image",
            _ => return Err(format!("Unsupported animated cover format: .{}", ext)),
        };
        Ok((ext, media_kind.to_string()))
    }

    fn next_cover_dest(&self, ext: &str, rule_key: &str) -> PathBuf {
        let mut hasher = Sha256::new();
        hasher.update(rule_key.as_bytes());
        hasher.update(now_unix().to_le_bytes());
        let hash = hex::encode(hasher.finalize());
        let short_hash = &hash[..16];
        self.covers_dir.join(format!("{}.{}", short_hash, ext))
    }

    pub fn import_cover_asset(&self, source_path: &str, rule_key: &str) -> Result<(String, String), String> {
        let src = Path::new(source_path);
        if !src.exists() {
            return Err(format!("Cover file does not exist: {}", source_path));
        }

        let ext_raw = src
            .extension()
            .and_then(|e| e.to_str())
            .unwrap_or("mp4");
        let (ext, media_kind) = Self::resolve_cover_ext_and_kind(ext_raw)?;
        let dest = self.next_cover_dest(&ext, rule_key);
        fs::copy(src, &dest).map_err(|e| format!("Failed to copy cover file: {}", e))?;

        Ok((dest.to_string_lossy().to_string(), media_kind))
    }

    pub fn import_cover_bytes(
        &self,
        bytes: &[u8],
        ext_raw: &str,
        rule_key: &str,
    ) -> Result<(String, String), String> {
        let (ext, media_kind) = Self::resolve_cover_ext_and_kind(ext_raw)?;
        let dest = self.next_cover_dest(&ext, rule_key);
        fs::write(&dest, bytes).map_err(|e| format!("Failed to write cover file: {}", e))?;
        Ok((dest.to_string_lossy().to_string(), media_kind))
    }

    pub fn upsert_cover_rule(&self, mut rule: AnimatedCoverRule) -> Result<AnimatedCoverRule, String> {
        rule.updated_at = now_unix();
        {
            let mut guard = self.store.lock().map_err(|e| e.to_string())?;
            guard.cover_rules.insert(rule.key.clone(), rule.clone());
        }
        self.save()?;
        Ok(rule)
    }

    pub fn remove_cover_rule(&self, key: &str) -> Result<(), String> {
        {
            let mut guard = self.store.lock().map_err(|e| e.to_string())?;
            if let Some(removed) = guard.cover_rules.remove(key) {
                if let Some(fp) = removed.file_path {
                    let p = Path::new(&fp);
                    if p.starts_with(&self.covers_dir) && p.exists() {
                        let _ = fs::remove_file(p);
                    }
                }
            }
        }
        self.save()
    }

    pub fn merge_tracks(&self, new_tracks: Vec<Track>) -> Result<Vec<Track>, String> {
        {
            let mut guard = self.store.lock().map_err(|e| e.to_string())?;
            let mut insert_at = 0usize;
            for mut t in new_tracks {
                if let Some(existing) = guard.tracks.iter_mut().find(|x| x.id == t.id) {
                    if t.added_at.is_none() {
                        t.added_at = existing.added_at;
                    }
                    *existing = t;
                } else {
                    guard.tracks.insert(insert_at, t);
                    insert_at += 1;
                }
            }
        }
        self.save()?;
        let guard = self.store.lock().map_err(|e| e.to_string())?;
        Ok(guard.tracks.clone())
    }

    pub fn toggle_favorite(&self, track_id: &str, track: Option<Track>) -> Result<Vec<String>, String> {
        let favs = {
            let mut guard = self.store.lock().map_err(|e| e.to_string())?;
            if let Some(pos) = guard.favorites.iter().position(|id| id == track_id) {
                guard.favorites.remove(pos);
                guard.favorite_tracks.remove(track_id);
            } else {
                guard.favorites.insert(0, track_id.to_string());
                if let Some(t) = track {
                    guard.favorite_tracks.insert(track_id.to_string(), t);
                }
            }
            guard.favorites.clone()
        };
        self.save()?;
        Ok(favs)
    }

    pub fn create_playlist(&self, title: String, track_ids: Vec<String>) -> Result<Playlist, String> {
        let playlist = Playlist {
            id: format!("custom-{}", uuid::Uuid::new_v4()),
            title,
            curator: "You".to_string(),
            cover: None,
            track_ids,
            is_custom: true,
        };
        {
            let mut guard = self.store.lock().map_err(|e| e.to_string())?;
            guard.playlists.push(playlist.clone());
        }
        self.save()?;
        Ok(playlist)
    }

    pub fn add_track_to_playlist(&self, playlist_id: &str, track_id: &str) -> Result<Playlist, String> {
        let updated = {
            let mut guard = self.store.lock().map_err(|e| e.to_string())?;
            let pl = guard
                .playlists
                .iter_mut()
                .find(|p| p.id == playlist_id)
                .ok_or_else(|| "Playlist not found".to_string())?;
            if !pl.track_ids.iter().any(|id| id == track_id) {
                pl.track_ids.push(track_id.to_string());
            }
            pl.clone()
        };
        self.save()?;
        Ok(updated)
    }

    pub fn update_session(&self, session: AppleSession) -> Result<AppleSession, String> {
        {
            let mut guard = self.store.lock().map_err(|e| e.to_string())?;
            guard.session = session.clone();
        }
        self.save()?;
        Ok(session)
    }

    pub fn update_spotify_session(&self, session: SpotifySession) -> Result<SpotifySession, String> {
        {
            let mut guard = self.store.lock().map_err(|e| e.to_string())?;
            guard.spotify_session = session.clone();
        }
        self.save()?;
        Ok(session)
    }

    pub fn update_settings(&self, settings: AppSettings) -> Result<AppSettings, String> {
        {
            let mut guard = self.store.lock().map_err(|e| e.to_string())?;
            guard.settings = settings.clone();
        }
        self.save()?;
        Ok(settings)
    }

    pub fn toggle_pin_album(&self, album_key: &str) -> Result<Vec<String>, String> {
        let pinned = {
            let mut guard = self.store.lock().map_err(|e| e.to_string())?;
            if let Some(pos) = guard.pinned_albums.iter().position(|k| k == album_key) {
                guard.pinned_albums.remove(pos);
            } else {
                guard.pinned_albums.insert(0, album_key.to_string());
            }
            guard.pinned_albums.clone()
        };
        self.save()?;
        Ok(pinned)
    }

    pub fn remove_library_track(&self, track_id: &str) -> Result<Vec<Track>, String> {
        let (remaining, removed_path) = {
            let mut guard = self.store.lock().map_err(|e| e.to_string())?;
            let path_to_check = guard
                .tracks
                .iter()
                .find(|t| t.id == track_id)
                .and_then(|t| t.audio_path.clone());
            guard.tracks.retain(|t| t.id != track_id);
            guard.favorites.retain(|id| id != track_id);
            for pl in &mut guard.playlists {
                pl.track_ids.retain(|id| id != track_id);
            }
            let still_used = path_to_check
                .as_ref()
                .map(|p| guard.tracks.iter().any(|t| t.audio_path.as_deref() == Some(p.as_str())))
                .unwrap_or(false);
            (guard.tracks.clone(), if still_used { None } else { path_to_check })
        };
        if let Some(p_str) = removed_path {
            let p = Path::new(&p_str);
            if p.starts_with(&self.uploads_dir) && p.exists() {
                let _ = fs::remove_file(p);
            }
        }
        self.save()?;
        Ok(remaining)
    }

    pub fn remove_library_album(
        &self,
        album_key: &str,
        group_key: &str,
        title: &str,
        artist: &str,
    ) -> Result<(Vec<Track>, Vec<String>, Vec<String>, usize), String> {
        let extract_primary = |raw: &str| -> String {
            let low = raw.trim().to_ascii_lowercase();
            let mut best = low.as_str();
            for sep in [" feat.", " ft.", " featuring ", ",", ";", " & ", " x "] {
                if let Some(idx) = best.find(sep) {
                    best = best[..idx].trim();
                }
            }
            best.to_string()
        };
        let norm_title = title.trim().to_ascii_lowercase();
        let norm_artist = extract_primary(artist);

        let (remaining, pinned, favs, removed_count, orphan_paths) = {
            let mut guard = self.store.lock().map_err(|e| e.to_string())?;
            let mut removed_ids = std::collections::HashSet::new();
            let mut candidate_paths = Vec::new();

            guard.tracks.retain(|t| {
                let t_ak = if t.album_key.is_empty() {
                    crate::models::normalize_key(&t.artist, &t.album)
                } else {
                    t.album_key.clone()
                };
                let t_primary = extract_primary(&t.artist);
                let t_gk = crate::models::normalize_key(&t_primary, &t.album);
                let same_key = (!album_key.is_empty() && t_ak == album_key)
                    || (!group_key.is_empty() && t_gk == group_key);
                let same_title_artist = !norm_title.is_empty()
                    && t.album.trim().eq_ignore_ascii_case(&norm_title)
                    && (norm_artist.is_empty()
                        || t_primary == norm_artist
                        || t.artist.to_ascii_lowercase().contains(&norm_artist)
                        || norm_artist.contains(&t_primary));

                if same_key || same_title_artist {
                    removed_ids.insert(t.id.clone());
                    if let Some(ref p) = t.audio_path {
                        candidate_paths.push(p.clone());
                    }
                    false
                } else {
                    true
                }
            });

            let count = removed_ids.len();
            if count > 0 {
                guard.favorites.retain(|id| !removed_ids.contains(id));
                for pl in &mut guard.playlists {
                    pl.track_ids.retain(|id| !removed_ids.contains(id));
                }
            }
            guard.pinned_albums.retain(|k| {
                (album_key.is_empty() || k != album_key) && (group_key.is_empty() || k != group_key)
            });

            let orphans: Vec<String> = candidate_paths
                .into_iter()
                .filter(|p| !guard.tracks.iter().any(|t| t.audio_path.as_deref() == Some(p.as_str())))
                .collect();

            (
                guard.tracks.clone(),
                guard.pinned_albums.clone(),
                guard.favorites.clone(),
                count,
                orphans,
            )
        };

        for p_str in orphan_paths {
            let p = Path::new(&p_str);
            if p.starts_with(&self.uploads_dir) && p.exists() {
                let _ = fs::remove_file(p);
            }
        }
        self.save()?;
        Ok((remaining, pinned, favs, removed_count))
    }

    pub fn import_font_file(
        &self,
        source_path: &str,
        custom_name: Option<&str>,
    ) -> Result<AppSettings, String> {
        let src = Path::new(source_path);
        if !src.exists() {
            return Err(format!("Font file does not exist: {}", source_path));
        }

        let ext = src
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.trim().trim_start_matches('.').to_lowercase())
            .unwrap_or_default();
        let format = match ext.as_str() {
            "ttf" => "ttf",
            "otf" => "otf",
            "woff2" => "woff2",
            "woff" => "woff",
            _ => return Err(format!("Unsupported font format: .{} (use TTF, OTF, WOFF, or WOFF2)", ext)),
        };

        let raw_stem = src
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("Custom Font");
        let display_name = custom_name
            .map(|s| s.trim())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_string())
            .unwrap_or_else(|| {
                raw_stem
                    .replace(['_', '-'], " ")
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ")
            });
        let display_name = if display_name.is_empty() {
            "Custom Font".to_string()
        } else {
            display_name
        };

        let mut hasher = Sha256::new();
        hasher.update(display_name.as_bytes());
        hasher.update(now_unix().to_le_bytes());
        let hash = hex::encode(hasher.finalize());
        let id = format!("font-{}", &hash[..12]);
        let dest = self.fonts_dir.join(format!("{}.{}", &hash[..12], format));
        fs::copy(src, &dest).map_err(|e| format!("Failed to copy font file: {}", e))?;

        let entry = CustomFontEntry {
            id: id.clone(),
            name: display_name,
            file_path: dest.to_string_lossy().to_string(),
            format: format.to_string(),
            added_at: now_unix(),
        };

        let updated = {
            let mut guard = self.store.lock().map_err(|e| e.to_string())?;
            guard.settings.custom_fonts.retain(|f| f.name.to_lowercase() != entry.name.to_lowercase());
            guard.settings.custom_fonts.insert(0, entry);
            guard.settings.clone()
        };
        self.save()?;
        Ok(updated)
    }

    pub fn remove_custom_font(&self, font_id: &str) -> Result<AppSettings, String> {
        let (updated, removed_path) = {
            let mut guard = self.store.lock().map_err(|e| e.to_string())?;
            let removed = guard
                .settings
                .custom_fonts
                .iter()
                .find(|f| f.id == font_id)
                .cloned();
            guard.settings.custom_fonts.retain(|f| f.id != font_id);
            if let Some(ref f) = removed {
                let family_ref = format!("custom:{}", f.id);
                if guard.settings.active_ui_font.as_deref() == Some(family_ref.as_str())
                    || guard.settings.active_ui_font.as_deref() == Some(f.name.as_str())
                {
                    guard.settings.active_ui_font = None;
                }
                if guard.settings.active_lyrics_font.as_deref() == Some(family_ref.as_str())
                    || guard.settings.active_lyrics_font.as_deref() == Some(f.name.as_str())
                {
                    guard.settings.active_lyrics_font = None;
                }
            }
            (guard.settings.clone(), removed.map(|f| f.file_path))
        };
        if let Some(path_str) = removed_path {
            let p = Path::new(&path_str);
            if p.starts_with(&self.fonts_dir) && p.exists() {
                let _ = fs::remove_file(p);
            }
        }
        self.save()?;
        Ok(updated)
    }
}

pub fn now_unix() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// Repairs UTF-8 strings that were previously mis-decoded as Latin-1/Windows-1252 once or twice (e.g. "PokÃƒÂ©" -> "Poké").
fn repair_utf8_mojibake(input: &str) -> String {
    let mut cur = input.to_string();
    for _ in 0..2 {
        if !(cur.contains('Ã') || cur.contains('Â') || cur.contains('â')) {
            break;
        }
        let mut bytes = Vec::with_capacity(cur.len());
        let mut ok = true;
        for ch in cur.chars() {
            let code = ch as u32;
            if code <= 0xFF {
                bytes.push(code as u8);
            } else if let Some(b) = cp1252_reverse_byte(ch) {
                bytes.push(b);
            } else {
                ok = false;
                break;
            }
        }
        if !ok {
            break;
        }
        if let Ok(decoded) = String::from_utf8(bytes) {
            if decoded == cur {
                break;
            }
            cur = decoded;
        } else {
            break;
        }
    }
    cur
}

fn cp1252_reverse_byte(ch: char) -> Option<u8> {
    match ch {
        '€' => Some(0x80),
        '‚' => Some(0x82),
        'ƒ' => Some(0x83),
        '„' => Some(0x84),
        '…' => Some(0x85),
        '†' => Some(0x86),
        '‡' => Some(0x87),
        'ˆ' => Some(0x88),
        '‰' => Some(0x89),
        'Š' => Some(0x8A),
        '‹' => Some(0x8B),
        'Œ' => Some(0x8C),
        'Ž' => Some(0x8E),
        '‘' => Some(0x91),
        '’' => Some(0x92),
        '“' => Some(0x93),
        '”' => Some(0x94),
        '•' => Some(0x95),
        '–' => Some(0x96),
        '—' => Some(0x97),
        '˜' => Some(0x98),
        '™' => Some(0x99),
        'š' => Some(0x9A),
        '›' => Some(0x9B),
        'œ' => Some(0x9C),
        'ž' => Some(0x9E),
        'Ÿ' => Some(0x9F),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::normalize_key;

    #[test]
    fn test_cover_rule_import_and_cleanup() {
        let tmp = std::env::temp_dir().join(format!("am_rust_test_{}", uuid::Uuid::new_v4()));
        let state = AppState::new(tmp.clone()).expect("create AppState");

        let src_gif = tmp.join("sample.gif");
        fs::write(&src_gif, b"GIF89a").expect("write dummy gif");

        let (stored, kind) = state
            .import_cover_asset(&src_gif.to_string_lossy(), "album:artist::album")
            .expect("import cover asset");
        assert_eq!(kind, "image");
        assert!(Path::new(&stored).exists());

        let rule = AnimatedCoverRule {
            key: "album:artist::album".to_string(),
            scope: "album".to_string(),
            label: "Album (Artist)".to_string(),
            mode: "video".to_string(),
            file_path: Some(stored.clone()),
            media_kind: Some(kind),
            hls_url: None,
            hls_tall_url: None,
            shader_preset: "none".to_string(),
            shader_intensity: 1.0,
            glow_primary: Some("#fa243c".to_string()),
            glow_secondary: Some("#7c3aed".to_string()),
            updated_at: 0,
        };

        state.upsert_cover_rule(rule).expect("upsert rule");
        {
            let guard = state.store.lock().unwrap();
            assert!(guard.cover_rules.contains_key("album:artist::album"));
        }

        state
            .remove_cover_rule("album:artist::album")
            .expect("remove rule");
        assert!(!Path::new(&stored).exists());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_normalize_key_consistency() {
        assert_eq!(
            normalize_key("  Ken Carson! ", "A Great Chaos "),
            "ken carson::a great chaos"
        );
    }

    #[test]
    fn test_pin_album_and_remove_track() {
        let tmp = std::env::temp_dir().join(format!("am_rust_pin_test_{}", uuid::Uuid::new_v4()));
        let state = AppState::new(tmp.clone()).expect("create AppState");

        let pinned = state.toggle_pin_album("artist::album").expect("pin album");
        assert_eq!(pinned, vec!["artist::album".to_string()]);
        let unpinned = state.toggle_pin_album("artist::album").expect("unpin album");
        assert!(unpinned.is_empty());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_toggle_favorite_prepends_newest_first() {
        let tmp = std::env::temp_dir().join(format!("am_rust_fav_test_{}", uuid::Uuid::new_v4()));
        let state = AppState::new(tmp.clone()).expect("create AppState");

        let make_track = |id: &str, title: &str| Track {
            id: id.to_string(),
            title: title.to_string(),
            artist: "Artist".to_string(),
            album: "Album".to_string(),
            duration: 120,
            source_type: "catalog".to_string(),
            audio_path: None,
            preview_url: None,
            artwork_path: None,
            artwork_url: None,
            remote_id: Some(id.to_string()),
            explicit: false,
            track_number: Some(1),
            album_key: "artist::album".to_string(),
            track_key: format!("artist::{}", title.to_lowercase()),
            added_at: None,
        };

        let f1 = state
            .toggle_favorite("song-1", Some(make_track("song-1", "First")))
            .expect("like first");
        assert_eq!(f1, vec!["song-1".to_string()]);

        let f2 = state
            .toggle_favorite("song-2", Some(make_track("song-2", "Second")))
            .expect("like second");
        assert_eq!(f2, vec!["song-2".to_string(), "song-1".to_string()]);

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_repair_utf8_mojibake() {
        assert_eq!(repair_utf8_mojibake("Put you in a PokÃƒÂ© Ball"), "Put you in a Poké Ball");
        assert_eq!(repair_utf8_mojibake("GURA ÃŽNCHISÄ‚"), "GURA ÎNCHISĂ");
        assert_eq!(repair_utf8_mojibake("Plain ASCII lyrics"), "Plain ASCII lyrics");
    }

    #[test]
    fn test_custom_font_import_and_remove() {
        let tmp = std::env::temp_dir().join(format!("am_rust_font_test_{}", uuid::Uuid::new_v4()));
        let state = AppState::new(tmp.clone()).expect("create AppState");

        let src_ttf = tmp.join("My_Cool-Font.ttf");
        fs::write(&src_ttf, b"dummy-ttf-bytes").expect("write dummy ttf");

        let settings = state
            .import_font_file(&src_ttf.to_string_lossy(), None)
            .expect("import custom font");
        assert_eq!(settings.custom_fonts.len(), 1);
        let font = settings.custom_fonts[0].clone();
        assert_eq!(font.name, "My Cool Font");
        assert_eq!(font.format, "ttf");
        assert!(Path::new(&font.file_path).exists());

        {
            let mut guard = state.store.lock().unwrap();
            guard.settings.active_ui_font = Some(format!("custom:{}", font.id));
        }

        let after_del = state.remove_custom_font(&font.id).expect("remove font");
        assert!(after_del.custom_fonts.is_empty());
        assert_eq!(after_del.active_ui_font, None);
        assert!(!Path::new(&font.file_path).exists());

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn test_remove_library_album_cleans_tracks_favorites_and_pins() {
        let tmp = std::env::temp_dir().join(format!("am_rust_rm_alb_{}", uuid::Uuid::new_v4()));
        let state = AppState::new(tmp.clone()).expect("create AppState");

        let mk = |id: &str, alb: &str, key: &str| Track {
            id: id.to_string(),
            title: format!("Track {}", id),
            artist: "Nine Vicious".to_string(),
            album: alb.to_string(),
            duration: 120,
            source_type: "catalog".to_string(),
            audio_path: None,
            preview_url: None,
            artwork_path: None,
            artwork_url: None,
            remote_id: Some(id.to_string()),
            explicit: false,
            track_number: Some(1),
            album_key: key.to_string(),
            track_key: format!("nine vicious::track {}", id),
            added_at: None,
        };

        state
            .merge_tracks(vec![
                mk("a1", "B4FN - EP", "nine vicious::b4fn - ep"),
                mk("a2", "B4FN - EP", "nine vicious::b4fn - ep"),
                mk("b1", "Other Album", "nine vicious::other album"),
            ])
            .expect("merge tracks");
        state.toggle_favorite("a1", None).expect("fav a1");
        state.toggle_favorite("b1", None).expect("fav b1");
        state.toggle_pin_album("nine vicious::b4fn - ep").expect("pin");

        let (rem, pins, favs, count) = state
            .remove_library_album(
                "nine vicious::b4fn - ep",
                "nine vicious::b4fn - ep",
                "B4FN - EP",
                "Nine Vicious",
            )
            .expect("remove album");

        assert_eq!(count, 2);
        assert_eq!(rem.len(), 1);
        assert_eq!(rem[0].id, "b1");
        assert!(pins.is_empty());
        assert_eq!(favs, vec!["b1".to_string()]);

        let _ = fs::remove_dir_all(&tmp);
    }
}
