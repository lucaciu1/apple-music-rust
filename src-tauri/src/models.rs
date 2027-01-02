use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub album: String,
    pub duration: u64,
    pub source_type: String, // "local" | "apple_library" | "catalog"
    pub audio_path: Option<String>,
    pub preview_url: Option<String>,
    pub artwork_path: Option<String>,
    pub artwork_url: Option<String>,
    pub remote_id: Option<String>,
    pub explicit: bool,
    pub track_number: Option<u32>,
    pub album_key: String,
    pub track_key: String,
    #[serde(default)]
    pub added_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnimatedCoverRule {
    pub key: String,   // "track:<track_key>" or "album:<album_key>"
    pub scope: String, // "track" | "album"
    pub label: String,
    pub mode: String, // "video" | "hls" | "shader" | "auto"
    pub file_path: Option<String>,
    pub media_kind: Option<String>, // "video" | "image"
    pub hls_url: Option<String>,
    pub hls_tall_url: Option<String>,
    pub shader_preset: String, // "liquid_pulse" | "vinyl_spin" | "aurora_mesh" | "chromatic_bloom" | "ken_burns" | "none"
    pub shader_intensity: f32,
    pub glow_primary: Option<String>,
    pub glow_secondary: Option<String>,
    pub updated_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Playlist {
    pub id: String,
    pub title: String,
    pub curator: String,
    pub cover: Option<String>,
    pub track_ids: Vec<String>,
    pub is_custom: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppleSession {
    pub music_user_token: Option<String>,
    pub user_name: String,
    pub storefront: String,
    pub has_musickit_auth: bool,
}

impl Default for AppleSession {
    fn default() -> Self {
        Self {
            music_user_token: None,
            user_name: "lucaciu".to_string(),
            storefront: "us".to_string(),
            has_musickit_auth: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SpotifySession {
    pub client_id: String,
    pub access_token: Option<String>,
    pub refresh_token: Option<String>,
    pub expires_at: u64,
    pub user_name: String,
    pub product: String,
    pub country: String,
    pub has_spotify_auth: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomFontEntry {
    pub id: String,
    pub name: String,
    pub file_path: String,
    pub format: String,
    pub added_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomColorTheme {
    pub start_color: String,
    pub end_color: String,
    pub angle: u16,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub music_folders: Vec<String>,
    pub default_shader_preset: String,
    pub auto_apple_motion: bool,
    pub ambient_glow_intensity: f32,
    pub audio_reactive_covers: bool,
    #[serde(default = "default_theme")]
    pub theme: String,
    #[serde(default)]
    pub dark_mode: bool,
    #[serde(default = "default_true")]
    pub discord_rpc_enabled: bool,
    #[serde(default = "default_discord_client_id")]
    pub discord_client_id: String,
    #[serde(default = "default_discord_display_mode")]
    pub discord_display_mode: String,
    #[serde(default = "default_true")]
    pub discord_show_unreleased: bool,
    #[serde(default)]
    pub ai_lyrics_auto: bool,
    #[serde(default = "default_ai_device")]
    pub ai_lyrics_device: String,
    #[serde(default = "default_ai_model")]
    pub ai_lyrics_model: String,
    #[serde(default = "default_true")]
    pub sync_uploads_to_apple_cloud: bool,
    #[serde(default)]
    pub auto_tenor_covers: bool,
    #[serde(default)]
    pub custom_fonts: Vec<CustomFontEntry>,
    #[serde(default)]
    pub active_ui_font: Option<String>,
    #[serde(default)]
    pub active_lyrics_font: Option<String>,
    #[serde(default)]
    pub color_theme: Option<String>,
    #[serde(default)]
    pub custom_color_theme: Option<CustomColorTheme>,
    #[serde(default)]
    pub automix_enabled: bool,
    #[serde(default = "default_automix_seconds")]
    pub automix_seconds: u8,
    #[serde(default)]
    pub wmp_skin: Option<String>,
}

fn default_ai_device() -> String {
    "auto".to_string()
}

fn default_ai_model() -> String {
    "base".to_string()
}

fn default_theme() -> String {
    "itunes".to_string()
}

fn default_true() -> bool {
    true
}

fn default_discord_client_id() -> String {
    "1066220978406953012".to_string()
}

fn default_discord_display_mode() -> String {
    "app".to_string()
}

fn default_automix_seconds() -> u8 {
    6
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            music_folders: Vec::new(),
            default_shader_preset: "liquid_pulse".to_string(),
            auto_apple_motion: true,
            ambient_glow_intensity: 0.85,
            audio_reactive_covers: true,
            theme: default_theme(),
            dark_mode: false,
            discord_rpc_enabled: true,
            discord_client_id: default_discord_client_id(),
            discord_display_mode: default_discord_display_mode(),
            discord_show_unreleased: true,
            ai_lyrics_auto: false,
            ai_lyrics_device: default_ai_device(),
            ai_lyrics_model: default_ai_model(),
            sync_uploads_to_apple_cloud: true,
            auto_tenor_covers: false,
            custom_fonts: Vec::new(),
            active_ui_font: None,
            active_lyrics_font: None,
            color_theme: None,
            custom_color_theme: None,
            automix_enabled: false,
            automix_seconds: default_automix_seconds(),
            wmp_skin: None,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct PersistedStore {
    pub tracks: Vec<Track>,
    pub cover_rules: HashMap<String, AnimatedCoverRule>,
    pub playlists: Vec<Playlist>,
    pub favorites: Vec<String>,
    #[serde(default)]
    pub favorite_tracks: HashMap<String, Track>,
    #[serde(default)]
    pub pinned_albums: Vec<String>,
    pub session: AppleSession,
    #[serde(default)]
    pub spotify_session: SpotifySession,
    pub settings: AppSettings,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MotionArtworkResult {
    pub square: Option<String>,
    pub tall: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TenorGifItem {
    pub id: String,
    pub title: String,
    pub gif_url: String,
    pub preview_url: String,
    pub mp4_url: Option<String>,
    pub width: u32,
    pub height: u32,
    pub score: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricsResult {
    pub synced_lyrics: Option<String>,
    pub plain_lyrics: String,
    #[serde(default = "default_lyrics_source")]
    pub source: String, // "lrclib" | "embedded" | "ai_synced" | "ai_generated" | "instrumental"
    #[serde(default)]
    pub provider: Option<String>,
}

fn default_lyrics_source() -> String {
    "lrclib".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiLyricsCacheEntry {
    pub key: String,
    pub lrc: Option<String>,
    pub plain_lyrics: String,
    pub source: String, // "ai_synced" | "ai_generated" | "instrumental"
    pub provider: String,
    pub created_at: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogAlbum {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub cover: String,
    pub track_count: u32,
    pub release_date: String,
    #[serde(default)]
    pub added_at: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddAlbumResult {
    pub tracks: Vec<Track>,
    pub added_count: usize,
    pub cloud_synced: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveAlbumResult {
    pub tracks: Vec<Track>,
    pub pinned_albums: Vec<String>,
    pub favorites: Vec<String>,
    pub removed_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogArtist {
    pub id: String,
    pub name: String,
    pub genre: String,
    pub cover: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogPlaylist {
    pub id: String,
    pub title: String,
    pub curator: String,
    pub cover: String,
    pub track_count: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CatalogSearchResults {
    pub songs: Vec<Track>,
    pub albums: Vec<CatalogAlbum>,
    pub artists: Vec<CatalogArtist>,
    pub playlists: Vec<CatalogPlaylist>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AlbumDetail {
    pub id: String,
    pub title: String,
    pub artist: String,
    pub artist_id: Option<String>,
    pub cover: String,
    pub release_date: String,
    pub tracks: Vec<Track>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ArtistDetail {
    pub id: String,
    pub name: String,
    pub genre: String,
    pub cover: String,
    pub top_songs: Vec<Track>,
    pub albums: Vec<CatalogAlbum>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct TrackMetadata {
    pub title: String,
    pub artist: String,
    pub album: String,
    pub genre: Option<String>,
    pub release_date: Option<String>,
    pub composer: Option<String>,
    pub track_number: Option<u32>,
    pub disc_number: Option<u32>,
    pub isrc: Option<String>,
    pub kind: String,
    pub codec: Option<String>,
    pub bitrate_kbps: Option<u32>,
    pub sample_rate_hz: Option<u32>,
    pub channels: Option<u8>,
    pub file_size_bytes: Option<u64>,
    pub file_path: Option<String>,
    pub remote_id: Option<String>,
    pub duration: u64,
    pub explicit: bool,
    pub artwork_url: Option<String>,
}

pub fn normalize_key(a: &str, b: &str) -> String {
    let clean = |s: &str| -> String {
        s.trim()
            .to_lowercase()
            .chars()
            .filter(|c| c.is_alphanumeric() || c.is_whitespace())
            .collect::<String>()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    format!("{}::{}", clean(a), clean(b))
}
