use crate::models::{normalize_key, Track, TrackMetadata};
use lofty::config::ParseOptions;
use lofty::file::{AudioFile, FileType, TaggedFileExt};
use lofty::picture::MimeType;
use lofty::probe::Probe;
use lofty::tag::{Accessor, ItemKey};
use rusqlite::{Connection, OpenFlags};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use walkdir::WalkDir;

const AUDIO_EXTENSIONS: &[&str] = &[
    "mp3", "m4a", "flac", "wav", "ogg", "aac", "opus", "aiff", "aif", "wma",
];

fn is_supported_audio(path: &Path) -> bool {
    path.extension()
        .and_then(|s| s.to_str())
        .map(|s| AUDIO_EXTENSIONS.contains(&s.to_lowercase().as_str()))
        .unwrap_or(false)
}

fn sanitize_filename(name: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric()
                || matches!(c, '-' | '_' | ' ' | '(' | ')' | '[' | ']' | '.' | ',' | '\'' | '&')
            {
                c
            } else {
                '_'
            }
        })
        .collect();
    let trimmed = cleaned.trim().trim_matches('.');
    if trimmed.is_empty() {
        "track".to_string()
    } else {
        trimmed.chars().take(80).collect()
    }
}

/// Imports dropped audio files or directories into `uploads_dir`, reads tags/artwork, and returns `Track` items.
pub fn import_audio_paths(paths: &[PathBuf], uploads_dir: &Path, cache_art_dir: &Path) -> Vec<Track> {
    let _ = fs::create_dir_all(uploads_dir);
    let _ = fs::create_dir_all(cache_art_dir);

    let mut source_files = Vec::new();
    let mut seen = HashSet::new();

    for p in paths {
        if !p.exists() {
            continue;
        }
        if p.is_file() {
            if is_supported_audio(p) {
                let key = p.to_string_lossy().to_string();
                if seen.insert(key) {
                    source_files.push(p.clone());
                }
            }
        } else if p.is_dir() {
            for entry in WalkDir::new(p)
                .follow_links(false)
                .into_iter()
                .filter_map(|e| e.ok())
            {
                if entry.file_type().is_file() && is_supported_audio(entry.path()) {
                    let key = entry.path().to_string_lossy().to_string();
                    if seen.insert(key) {
                        source_files.push(entry.path().to_path_buf());
                    }
                }
            }
        }
    }

    let mut imported = Vec::new();
    for src in source_files {
        let ext = src
            .extension()
            .and_then(|s| s.to_str())
            .map(|s| s.to_lowercase())
            .unwrap_or_else(|| "mp3".to_string());
        let stem = src
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("unreleased");
        let meta_len = fs::metadata(&src).map(|m| m.len()).unwrap_or(0);
        let id_hash = hash_id(&format!("{}::{}", stem.to_lowercase(), meta_len));
        let item_dir = uploads_dir.join(&id_hash[..12]);
        let dest = item_dir.join(format!("{}.{}", sanitize_filename(stem), ext));

        let target_path = if src.starts_with(uploads_dir) {
            src
        } else {
            let _ = fs::create_dir_all(&item_dir);
            if !dest.exists() {
                if fs::copy(&src, &dest).is_err() {
                    continue;
                }
            }
            dest
        };

        if let Some(mut track) = parse_audio_file_with_source(&target_path, cache_art_dir, "local_upload") {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or(0);
            track.added_at = Some(now);
            imported.push(track);
        }
    }

    imported
}

/// Returns the user's home directory across Windows (`USERPROFILE`) and macOS/Unix (`HOME`).
pub fn user_home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

/// Resolves an external CLI binary path, checking Homebrew/system folders on macOS.
pub fn locate_binary(name: &str, unix_candidates: &[&str]) -> String {
    #[cfg(not(windows))]
    {
        for p in unix_candidates {
            if Path::new(p).exists() {
                return (*p).to_string();
            }
        }
    }
    #[cfg(windows)]
    let _ = unix_candidates;
    name.to_string()
}

pub fn locate_ffmpeg() -> String {
    locate_binary(
        "ffmpeg",
        &[
            "/opt/homebrew/bin/ffmpeg",
            "/usr/local/bin/ffmpeg",
            "/usr/bin/ffmpeg",
        ],
    )
}

/// Finds the Apple Music / iTunes "Automatically Add" watch folder on Windows or macOS.
pub fn find_apple_auto_add_dir() -> Option<PathBuf> {
    let home = user_home_dir()?;
    let candidates = [
        // Windows Apple Music / iTunes
        home.join("Music")
            .join("Apple Music")
            .join("Media")
            .join("Automatically Add to Apple Music"),
        home.join("Music")
            .join("iTunes")
            .join("iTunes Media")
            .join("Automatically Add to iTunes"),
        // macOS Music.app
        home.join("Music")
            .join("Music")
            .join("Media.localized")
            .join("Automatically Add to Music.localized"),
        home.join("Music")
            .join("Music")
            .join("Media")
            .join("Automatically Add to Music"),
    ];
    candidates.into_iter().find(|p| p.exists() && p.is_dir())
}

/// Stages an audio file into Apple Music's Auto-Add folder so iCloud Music Library uploads/syncs it.
/// Native formats (MP3/M4A/AAC/WAV/AIFF) are copied directly; FLAC/OGG/OPUS/WMA are transcoded to M4A via ffmpeg.
pub fn sync_file_to_apple_cloud_auto_add(
    src_audio: &Path,
    auto_add_dir: &Path,
) -> Result<PathBuf, String> {
    if !src_audio.exists() {
        return Err("Source audio file missing".to_string());
    }
    fs::create_dir_all(auto_add_dir).map_err(|e| e.to_string())?;
    let ext = src_audio
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_lowercase())
        .unwrap_or_default();
    let stem = src_audio
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("unreleased");
    let clean_stem = sanitize_filename(stem);

    if matches!(ext.as_str(), "mp3" | "m4a" | "aac" | "wav" | "aiff" | "aif") {
        let mut dest = auto_add_dir.join(format!("{}.{}", clean_stem, ext));
        if dest.exists() {
            let short = &hash_id(&src_audio.to_string_lossy())[..6];
            dest = auto_add_dir.join(format!("{} [{}].{}", clean_stem, short, ext));
        }
        fs::copy(src_audio, &dest).map_err(|e| format!("Failed copying to Apple Music Auto-Add: {}", e))?;
        return Ok(dest);
    }

    // Transcode unsupported formats (FLAC -> ALAC M4A, OGG/OPUS/WMA -> AAC 256k M4A)
    let mut dest = auto_add_dir.join(format!("{}.m4a", clean_stem));
    if dest.exists() {
        let short = &hash_id(&src_audio.to_string_lossy())[..6];
        dest = auto_add_dir.join(format!("{} [{}].m4a", clean_stem, short));
    }
    let audio_codec = if ext == "flac" { "alac" } else { "aac" };
    let mut cmd = std::process::Command::new(locate_ffmpeg());
    cmd.args(["-y", "-loglevel", "error", "-i"])
        .arg(src_audio)
        .args(["-map", "0:a", "-map", "0:v?", "-c:a", audio_codec]);
    if audio_codec == "aac" {
        cmd.args(["-b:a", "256k"]);
    }
    cmd.args(["-c:v", "copy", "-map_metadata", "0"]).arg(&dest);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let status = cmd
        .status()
        .map_err(|e| format!("ffmpeg error for Apple Music sync: {}", e))?;
    if !status.success() || !dest.exists() {
        return Err("ffmpeg conversion to M4A for Apple Music failed".to_string());
    }
    Ok(dest)
}

pub fn is_apple_music_app_running() -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if let Ok(out) = std::process::Command::new("tasklist")
            .args(["/FI", "IMAGENAME eq AppleMusic.exe", "/NH"])
            .creation_flags(0x08000000)
            .output()
        {
            let txt = String::from_utf8_lossy(&out.stdout);
            return txt.to_ascii_lowercase().contains("applemusic.exe");
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let Ok(status) = std::process::Command::new("pgrep")
            .args(["-x", "Music"])
            .status()
        {
            return status.success();
        }
    }
    false
}

pub fn ensure_apple_music_app_running() -> bool {
    if is_apple_music_app_running() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if std::process::Command::new("explorer.exe")
            .arg("shell:AppsFolder\\AppleInc.AppleMusicWin_nzyj5cx40ttqa!App")
            .creation_flags(0x08000000)
            .spawn()
            .is_ok()
        {
            return true;
        }
    }
    #[cfg(target_os = "macos")]
    {
        if std::process::Command::new("open")
            .args(["-a", "Music"])
            .spawn()
            .is_ok()
        {
            return true;
        }
    }
    false
}

fn hash_id(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    hex::encode(hasher.finalize())[..16].to_string()
}

pub fn scan_local_folders(folders: &[String], cache_art_dir: &Path) -> Vec<Track> {
    let mut tracks = Vec::new();
    let mut seen_paths = HashSet::new();

    for folder in folders {
        let root = Path::new(folder);
        if !root.exists() {
            continue;
        }

        for entry in WalkDir::new(root)
            .follow_links(false)
            .into_iter()
            .filter_map(|e| e.ok())
        {
            if !entry.file_type().is_file() {
                continue;
            }
            let path = entry.path();
            let ext = path
                .extension()
                .and_then(|s| s.to_str())
                .map(|s| s.to_lowercase())
                .unwrap_or_default();

            if !AUDIO_EXTENSIONS.contains(&ext.as_str()) {
                continue;
            }

            let path_str = path.to_string_lossy().to_string();
            if !seen_paths.insert(path_str.clone()) {
                continue;
            }

            if let Some(track) = parse_audio_file(path, cache_art_dir) {
                tracks.push(track);
            }
        }
    }

    tracks
}

fn parse_audio_file(path: &Path, cache_art_dir: &Path) -> Option<Track> {
    parse_audio_file_with_source(path, cache_art_dir, "local")
}

fn parse_audio_file_with_source(path: &Path, cache_art_dir: &Path, source_type: &str) -> Option<Track> {
    let path_str = path.to_string_lossy().to_string();
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Unknown Track")
        .to_string();

    let (fallback_artist, fallback_title) = if let Some((a, t)) = stem.split_once(" - ") {
        (a.trim().to_string(), t.trim().to_string())
    } else {
        ("Local Artist".to_string(), stem.clone())
    };

    let mut title = fallback_title;
    let mut artist = fallback_artist;
    let mut album = "Local Library".to_string();
    let mut duration: u64 = 0;
    let mut track_number: Option<u32> = None;
    let mut artwork_path: Option<String> = None;

    if let Ok(probe) = Probe::open(path) {
        if let Ok(tagged_file) = probe.options(ParseOptions::new()).read() {
            duration = tagged_file.properties().duration().as_secs();
            if let Some(tag) = tagged_file.primary_tag().or_else(|| tagged_file.first_tag()) {
                if let Some(t) = tag.title() {
                    if !t.trim().is_empty() {
                        title = t.to_string();
                    }
                }
                if let Some(a) = tag.artist() {
                    if !a.trim().is_empty() {
                        artist = a.to_string();
                    }
                }
                if let Some(al) = tag.album() {
                    if !al.trim().is_empty() {
                        album = al.to_string();
                    }
                }
                track_number = tag.track();

                if let Some(pic) = tag.pictures().first() {
                    let ext = match pic.mime_type() {
                        Some(MimeType::Png) => "png",
                        Some(MimeType::Gif) => "gif",
                        Some(MimeType::Unknown(m)) if m.contains("webp") => "webp",
                        _ => "jpg",
                    };
                    let art_key = hash_id(&format!("{}::{}", artist.to_lowercase(), album.to_lowercase()));
                    let dest = cache_art_dir.join(format!("local_{}.{}", art_key, ext));
                    if !dest.exists() {
                        let _ = fs::write(&dest, pic.data());
                    }
                    if dest.exists() {
                        artwork_path = Some(dest.to_string_lossy().to_string());
                    }
                }
            }
        }
    }

    let album_key = normalize_key(&artist, &album);
    let track_key = normalize_key(&artist, &title);
    let added_at = fs::metadata(path)
        .ok()
        .and_then(|m| m.created().or_else(|_| m.modified()).ok())
        .and_then(|st| st.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_secs());

    Some(Track {
        id: format!("{}-{}", if source_type == "local_upload" { "upload" } else { "local" }, hash_id(&path_str)),
        title,
        artist,
        album,
        duration,
        source_type: source_type.to_string(),
        audio_path: Some(path_str),
        preview_url: None,
        artwork_path,
        artwork_url: None,
        remote_id: None,
        explicit: false,
        track_number,
        album_key,
        track_key,
        added_at,
    })
}

pub async fn import_apple_music_library(
    http: &reqwest::Client,
    cache_art_dir: &Path,
) -> Result<Vec<Track>, String> {
    let home = user_home_dir().ok_or_else(|| "Home directory not found".to_string())?;
    let candidates = [
        home.join("Music")
            .join("Apple Music")
            .join("Apple Music Library.musiclibrary"),
        home.join("Music")
            .join("Music")
            .join("Music Library.musiclibrary"),
        home.join("Music")
            .join("iTunes")
            .join("iTunes Library.musiclibrary"),
    ];
    let music_lib_dir = candidates
        .into_iter()
        .find(|p| p.join("artwork.sqlite").exists())
        .ok_or_else(|| {
            format!(
                "Apple Music artwork.sqlite not found under {}",
                home.join("Music").display()
            )
        })?;
    let db_path = music_lib_dir.join("artwork.sqlite");
    let art_dir = music_lib_dir.join("artwork");

    // Copy sqlite files to temp cache to avoid lock conflicts if Apple Music is open
    let temp_db = cache_art_dir.join("artwork_snapshot.sqlite");
    fs::copy(&db_path, &temp_db).map_err(|e| format!("Could not snapshot artwork.sqlite: {}", e))?;
    for suffix in ["-wal", "-shm"] {
        let src_aux = PathBuf::from(format!("{}{}", db_path.display(), suffix));
        let dst_aux = PathBuf::from(format!("{}{}", temp_db.display(), suffix));
        if src_aux.exists() {
            let _ = fs::copy(&src_aux, &dst_aux);
        }
    }

    let rows: Vec<(i64, String)> = {
        let conn = Connection::open_with_flags(&temp_db, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| format!("SQLite open failed: {}", e))?;
        let mut stmt = conn
            .prepare(
                "SELECT remote_id, artwork_id
                 FROM item_to_artwork
                 WHERE remote_id > 100000000
                 GROUP BY artwork_id
                 ORDER BY rowid DESC
                 LIMIT 60",
            )
            .map_err(|e| format!("SQLite query prepare failed: {}", e))?;

        let iter = stmt
            .query_map([], |row| {
                let rid: i64 = row.get(0)?;
                let aid: String = row.get(1)?;
                Ok((rid, aid))
            })
            .map_err(|e| format!("SQLite query failed: {}", e))?;

        iter.filter_map(|r| r.ok()).collect()
    };

    let mut candidates: Vec<(i64, String)> = Vec::new();
    for (remote_id, artwork_id) in rows {
        let jpeg = art_dir.join(format!("{}_sk1.jpeg", artwork_id));
        let png = art_dir.join(format!("{}_sk1.png", artwork_id));
        let art_file = if jpeg.exists() {
            Some(jpeg)
        } else if png.exists() {
            Some(png)
        } else {
            None
        };
        if let Some(af) = art_file {
            candidates.push((remote_id, af.to_string_lossy().to_string()));
        }
        if candidates.len() >= 40 {
            break;
        }
    }

    if candidates.is_empty() {
        return Ok(Vec::new());
    }

    // Batch lookup via iTunes Lookup API (chunks of 20)
    let mut meta_map: HashMap<i64, Value> = HashMap::new();
    for chunk in candidates.chunks(20) {
        let ids: Vec<String> = chunk.iter().map(|(id, _)| id.to_string()).collect();
        let joined = ids.join(",");
        for country in ["ro", "us"] {
            let url = format!("https://itunes.apple.com/lookup?id={}&country={}", joined, country);
            if let Ok(resp) = http
                .get(&url)
                .header("User-Agent", "AppleMusicRust/1.0")
                .send()
                .await
            {
                if let Ok(json) = resp.json::<Value>().await {
                    if let Some(arr) = json.get("results").and_then(|v| v.as_array()) {
                        for item in arr {
                            if let Some(tid) = item.get("trackId").and_then(|v| v.as_i64()) {
                                meta_map.entry(tid).or_insert_with(|| item.clone());
                            } else if let Some(cid) = item.get("collectionId").and_then(|v| v.as_i64()) {
                                meta_map.entry(cid).or_insert_with(|| item.clone());
                            }
                        }
                    }
                }
            }
        }
    }

    let mut result = Vec::new();
    for (remote_id, artwork_path) in candidates {
        if let Some(meta) = meta_map.get(&remote_id) {
            let title = meta
                .get("trackName")
                .or_else(|| meta.get("collectionName"))
                .and_then(|v| v.as_str())
                .unwrap_or("Apple Music Track")
                .to_string();
            let artist = meta
                .get("artistName")
                .and_then(|v| v.as_str())
                .unwrap_or("Unknown Artist")
                .to_string();
            let album = meta
                .get("collectionName")
                .and_then(|v| v.as_str())
                .unwrap_or("Unknown Album")
                .to_string();
            let preview_url = meta
                .get("previewUrl")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string());
            let duration = meta
                .get("trackTimeMillis")
                .and_then(|v| v.as_u64())
                .map(|ms| ms / 1000)
                .unwrap_or(180);
            let explicit = meta
                .get("trackExplicitness")
                .and_then(|v| v.as_str())
                .map(|s| s == "explicit")
                .unwrap_or(false);
            let artwork_url = meta
                .get("artworkUrl100")
                .and_then(|v| v.as_str())
                .map(|s| s.replace("100x100bb", "600x600bb"));

            let album_key = normalize_key(&artist, &album);
            let track_key = normalize_key(&artist, &title);

            result.push(Track {
                id: format!("amlib-{}", remote_id),
                title,
                artist,
                album,
                duration,
                source_type: "apple_library".to_string(),
                audio_path: None,
                preview_url,
                artwork_path: Some(artwork_path),
                artwork_url,
                remote_id: Some(remote_id.to_string()),
                explicit,
                track_number: meta
                    .get("trackNumber")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as u32),
                album_key,
                track_key,
                added_at: None,
            });
        }
    }

    Ok(result)
}

pub fn read_local_embedded_lyrics(path_str: &str) -> Option<(Option<String>, String)> {
    let p = Path::new(path_str);
    if !p.exists() {
        return None;
    }
    let probe = Probe::open(p).ok()?;
    let tagged = probe.options(ParseOptions::new()).read().ok()?;
    let tag = tagged.primary_tag().or_else(|| tagged.first_tag())?;
    let raw = tag
        .get_strings(&ItemKey::Lyrics)
        .find(|s| !s.trim().is_empty())?
        .trim()
        .to_string();
    let has_lrc = raw.lines().any(|line| {
        let l = line.trim_start();
        l.starts_with('[')
            && l.find(']').map(|idx| idx >= 5 && l[1..idx].contains(':')).unwrap_or(false)
    });
    if has_lrc {
        Some((Some(raw.clone()), raw))
    } else {
        Some((None, raw))
    }
}

pub fn read_local_track_metadata(path_str: &str, fallback_title: &str, fallback_artist: &str, fallback_album: &str) -> Result<TrackMetadata, String> {
    let p = Path::new(path_str);
    let file_size_bytes = fs::metadata(p).ok().map(|m| m.len());
    let mut meta = TrackMetadata {
        title: fallback_title.to_string(),
        artist: fallback_artist.to_string(),
        album: fallback_album.to_string(),
        kind: "Local Audio File".to_string(),
        file_size_bytes,
        file_path: Some(path_str.to_string()),
        ..Default::default()
    };

    if let Ok(probe) = Probe::open(p) {
        if let Ok(tagged) = probe.options(ParseOptions::new()).read() {
            let props = tagged.properties();
            meta.duration = props.duration().as_secs();
            meta.bitrate_kbps = props.audio_bitrate();
            meta.sample_rate_hz = props.sample_rate();
            meta.channels = props.channels();
            meta.codec = Some(match tagged.file_type() {
                FileType::Mpeg => "MPEG Audio (MP3)".to_string(),
                FileType::Mp4 => "AAC / ALAC (MP4)".to_string(),
                FileType::Flac => "FLAC Lossless".to_string(),
                FileType::Wav => "WAV PCM".to_string(),
                FileType::Opus => "Opus".to_string(),
                FileType::Vorbis => "Ogg Vorbis".to_string(),
                other => format!("{:?}", other),
            });
            meta.kind = meta.codec.clone().unwrap_or_else(|| "Local Audio".to_string());

            if let Some(tag) = tagged.primary_tag().or_else(|| tagged.first_tag()) {
                if let Some(t) = tag.title() {
                    if !t.trim().is_empty() { meta.title = t.to_string(); }
                }
                if let Some(a) = tag.artist() {
                    if !a.trim().is_empty() { meta.artist = a.to_string(); }
                }
                if let Some(al) = tag.album() {
                    if !al.trim().is_empty() { meta.album = al.to_string(); }
                }
                meta.genre = tag.genre().map(|g| g.to_string());
                meta.track_number = tag.track();
                meta.disc_number = tag.disk();
                if let Some(y) = tag.year() {
                    meta.release_date = Some(y.to_string());
                }
            }
        }
    }
    Ok(meta)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_import_audio_paths_copies_valid_and_skips_invalid() {
        let base = std::env::temp_dir().join(format!("am_upload_test_{}", uuid::Uuid::new_v4()));
        let src_dir = base.join("src");
        let uploads_dir = base.join("uploads");
        let art_dir = base.join("art");
        fs::create_dir_all(&src_dir).unwrap();

        let txt = src_dir.join("notes.txt");
        let mp3 = src_dir.join("Playboi Carti - Rockstar Made (Demo).mp3");
        fs::write(&txt, b"not audio").unwrap();
        fs::write(&mp3, b"ID3dummy-audio-payload").unwrap();

        let tracks = import_audio_paths(&[txt, mp3], &uploads_dir, &art_dir);
        assert_eq!(tracks.len(), 1);
        assert_eq!(tracks[0].source_type, "local_upload");
        assert_eq!(tracks[0].artist, "Playboi Carti");
        assert_eq!(tracks[0].title, "Rockstar Made (Demo)");
        assert!(tracks[0].audio_path.as_deref().unwrap_or("").contains("uploads"));

        let _ = fs::remove_dir_all(&base);
    }
}
