use crate::db::now_unix;
use crate::models::{
    normalize_key, AlbumDetail, CatalogAlbum, CatalogPlaylist, CatalogSearchResults, Track,
};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub const SPOTIFY_REDIRECT_URI: &str = "http://127.0.0.1:43821/callback";
pub const SPOTIFY_SCOPES: &str = concat!(
    "user-read-private ",
    "user-read-email ",
    "user-library-read ",
    "playlist-read-private ",
    "playlist-read-collaborative ",
    "user-read-recently-played ",
    "streaming ",
    "user-modify-playback-state ",
    "user-read-playback-state"
);

#[derive(Debug, Clone)]
pub struct SpotifyTokenResponse {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_in: u64,
}

#[derive(Debug, Clone)]
pub struct SpotifyProfile {
    pub display_name: String,
    pub product: String,
    pub country: String,
}

pub fn base64_url_no_pad(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity((input.len() * 4 + 2) / 3);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        }
    }
    out
}

pub fn pkce_code_challenge(verifier: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(verifier.as_bytes());
    let digest = hasher.finalize();
    base64_url_no_pad(&digest)
}

pub fn build_authorize_url(client_id: &str, state: &str, code_verifier: &str) -> String {
    let challenge = pkce_code_challenge(code_verifier);
    format!(
        "https://accounts.spotify.com/authorize?response_type=code&client_id={}&scope={}&redirect_uri={}&state={}&code_challenge_method=S256&code_challenge={}&show_dialog=true",
        urlencoding::encode(client_id.trim()),
        urlencoding::encode(SPOTIFY_SCOPES),
        urlencoding::encode(SPOTIFY_REDIRECT_URI),
        urlencoding::encode(state),
        urlencoding::encode(&challenge),
    )
}

pub async fn exchange_code_for_token(
    http: &reqwest::Client,
    client_id: &str,
    code: &str,
    code_verifier: &str,
) -> Result<SpotifyTokenResponse, String> {
    let params = [
        ("client_id", client_id.trim()),
        ("grant_type", "authorization_code"),
        ("code", code.trim()),
        ("redirect_uri", SPOTIFY_REDIRECT_URI),
        ("code_verifier", code_verifier.trim()),
    ];
    let resp = http
        .post("https://accounts.spotify.com/api/token")
        .form(&params)
        .send()
        .await
        .map_err(|e| format!("Spotify token exchange failed: {}", e))?;

    let status = resp.status();
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid Spotify token response: {}", e))?;
    if !status.is_success() {
        let msg = body
            .get("error_description")
            .or_else(|| body.get("error"))
            .and_then(|v| v.as_str())
            .unwrap_or("Token request rejected");
        return Err(format!("Spotify OAuth error ({}): {}", status.as_u16(), msg));
    }

    let access_token = body
        .get("access_token")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "Spotify response missing access_token".to_string())?;
    let refresh_token = body
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let expires_in = body
        .get("expires_in")
        .and_then(|v| v.as_u64())
        .unwrap_or(3600);

    Ok(SpotifyTokenResponse {
        access_token,
        refresh_token,
        expires_in,
    })
}

pub async fn refresh_access_token(
    http: &reqwest::Client,
    client_id: &str,
    refresh_token: &str,
) -> Result<SpotifyTokenResponse, String> {
    let params = [
        ("client_id", client_id.trim()),
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token.trim()),
    ];
    let resp = http
        .post("https://accounts.spotify.com/api/token")
        .form(&params)
        .send()
        .await
        .map_err(|e| format!("Spotify token refresh failed: {}", e))?;

    let status = resp.status();
    let body: Value = resp
        .json()
        .await
        .map_err(|e| format!("Invalid Spotify refresh response: {}", e))?;
    if !status.is_success() {
        let msg = body
            .get("error_description")
            .or_else(|| body.get("error"))
            .and_then(|v| v.as_str())
            .unwrap_or("Refresh rejected");
        return Err(format!("Spotify refresh error ({}): {}", status.as_u16(), msg));
    }

    let access_token = body
        .get("access_token")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| "Spotify refresh response missing access_token".to_string())?;
    let new_refresh = body
        .get("refresh_token")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let expires_in = body
        .get("expires_in")
        .and_then(|v| v.as_u64())
        .unwrap_or(3600);

    Ok(SpotifyTokenResponse {
        access_token,
        refresh_token: new_refresh,
        expires_in,
    })
}

pub async fn verify_and_get_profile(
    http: &reqwest::Client,
    access_token: &str,
) -> Result<SpotifyProfile, String> {
    let resp = http
        .get("https://api.spotify.com/v1/me")
        .bearer_auth(access_token.trim())
        .send()
        .await
        .map_err(|e| format!("Spotify profile check failed: {}", e))?;

    let status = resp.status();
    if !status.is_success() {
        return Err(format!("Spotify auth rejected (HTTP {})", status.as_u16()));
    }
    let body: Value = resp.json().await.map_err(|e| e.to_string())?;
    let display_name = body
        .get("display_name")
        .and_then(|v| v.as_str())
        .filter(|s| !s.trim().is_empty())
        .or_else(|| body.get("id").and_then(|v| v.as_str()))
        .unwrap_or("Spotify User")
        .to_string();
    let product = body
        .get("product")
        .and_then(|v| v.as_str())
        .unwrap_or("free")
        .to_lowercase();
    let country = body
        .get("country")
        .and_then(|v| v.as_str())
        .unwrap_or("US")
        .to_uppercase();

    Ok(SpotifyProfile {
        display_name,
        product,
        country,
    })
}

fn best_image_url(images: Option<&Value>) -> String {
    images
        .and_then(|v| v.as_array())
        .and_then(|arr| arr.first())
        .and_then(|img| img.get("url"))
        .and_then(|u| u.as_str())
        .unwrap_or("")
        .to_string()
}

pub fn parse_spotify_track_node(item: &Value, added_at_unix: Option<u64>) -> Option<Track> {
    let raw_id = item.get("id").and_then(|v| v.as_str())?.trim();
    if raw_id.is_empty() {
        return None;
    }
    let title = item
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("Unknown Track")
        .trim()
        .to_string();
    let artists = item
        .get("artists")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|a| a.get("name").and_then(|n| n.as_str()))
                .collect::<Vec<_>>()
                .join(", ")
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "Unknown Artist".to_string());
    let album_obj = item.get("album");
    let album = album_obj
        .and_then(|a| a.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or("Single")
        .trim()
        .to_string();
    let artwork_url = {
        let u = best_image_url(album_obj.and_then(|a| a.get("images")));
        if u.is_empty() {
            None
        } else {
            Some(u)
        }
    };
    let duration = item
        .get("duration_ms")
        .and_then(|v| v.as_u64())
        .map(|ms| (ms + 500) / 1000)
        .unwrap_or(0);
    let preview_url = item
        .get("preview_url")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    let explicit = item
        .get("explicit")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let track_number = item
        .get("track_number")
        .and_then(|v| v.as_u64())
        .map(|n| n as u32);
    let album_key = normalize_key(&artists, &album);
    let track_key = normalize_key(&artists, &title);

    Some(Track {
        id: format!("sp-{}", raw_id),
        title,
        artist: artists,
        album,
        duration,
        source_type: "spotify".to_string(),
        audio_path: None,
        preview_url,
        artwork_path: None,
        artwork_url,
        remote_id: Some(raw_id.to_string()),
        explicit,
        track_number,
        album_key,
        track_key,
        added_at: added_at_unix,
    })
}

async fn api_get_json(
    http: &reqwest::Client,
    access_token: &str,
    url: &str,
) -> Result<Value, String> {
    let resp = http
        .get(url)
        .bearer_auth(access_token.trim())
        .send()
        .await
        .map_err(|e| format!("Spotify request failed: {}", e))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("Spotify API error (HTTP {})", status.as_u16()));
    }
    resp.json::<Value>().await.map_err(|e| e.to_string())
}

pub async fn get_user_playlists(
    http: &reqwest::Client,
    access_token: &str,
) -> Result<Vec<CatalogPlaylist>, String> {
    let v = api_get_json(http, access_token, "https://api.spotify.com/v1/me/playlists?limit=50").await?;
    let mut out = Vec::new();
    if let Some(items) = v.get("items").and_then(|x| x.as_array()) {
        for p in items {
            let id = p.get("id").and_then(|x| x.as_str()).unwrap_or("").trim();
            if id.is_empty() {
                continue;
            }
            let title = p
                .get("name")
                .and_then(|x| x.as_str())
                .unwrap_or("Spotify Playlist")
                .to_string();
            let curator = p
                .get("owner")
                .and_then(|o| o.get("display_name"))
                .and_then(|x| x.as_str())
                .unwrap_or("Spotify")
                .to_string();
            let cover = best_image_url(p.get("images"));
            let track_count = p
                .get("tracks")
                .and_then(|t| t.get("total"))
                .and_then(|x| x.as_u64())
                .unwrap_or(0) as u32;
            out.push(CatalogPlaylist {
                id: id.to_string(),
                title,
                curator,
                cover,
                track_count,
            });
        }
    }
    Ok(out)
}

pub async fn get_playlist_tracks(
    http: &reqwest::Client,
    access_token: &str,
    playlist_id: &str,
) -> Result<Vec<Track>, String> {
    let url = format!(
        "https://api.spotify.com/v1/playlists/{}/tracks?limit=100",
        urlencoding::encode(playlist_id.trim())
    );
    let v = api_get_json(http, access_token, &url).await?;
    let mut out = Vec::new();
    if let Some(items) = v.get("items").and_then(|x| x.as_array()) {
        for row in items {
            let item = row.get("track").unwrap_or(row);
            if let Some(t) = parse_spotify_track_node(item, None) {
                out.push(t);
            }
        }
    }
    Ok(out)
}

pub async fn get_saved_tracks(
    http: &reqwest::Client,
    access_token: &str,
) -> Result<Vec<Track>, String> {
    let v = api_get_json(http, access_token, "https://api.spotify.com/v1/me/tracks?limit=50").await?;
    let mut out = Vec::new();
    if let Some(items) = v.get("items").and_then(|x| x.as_array()) {
        for row in items {
            let item = row.get("track").unwrap_or(row);
            if let Some(t) = parse_spotify_track_node(item, Some(now_unix())) {
                out.push(t);
            }
        }
    }
    Ok(out)
}

pub async fn get_saved_albums(
    http: &reqwest::Client,
    access_token: &str,
) -> Result<Vec<CatalogAlbum>, String> {
    let v = api_get_json(http, access_token, "https://api.spotify.com/v1/me/albums?limit=50").await?;
    let mut out = Vec::new();
    if let Some(items) = v.get("items").and_then(|x| x.as_array()) {
        for row in items {
            let alb = row.get("album").unwrap_or(row);
            let id = alb.get("id").and_then(|x| x.as_str()).unwrap_or("").trim();
            if id.is_empty() {
                continue;
            }
            let title = alb
                .get("name")
                .and_then(|x| x.as_str())
                .unwrap_or("Album")
                .to_string();
            let artist = alb
                .get("artists")
                .and_then(|a| a.as_array())
                .and_then(|arr| arr.first())
                .and_then(|a| a.get("name"))
                .and_then(|n| n.as_str())
                .unwrap_or("Artist")
                .to_string();
            let cover = best_image_url(alb.get("images"));
            let track_count = alb
                .get("total_tracks")
                .and_then(|x| x.as_u64())
                .unwrap_or(0) as u32;
            let release_date = alb
                .get("release_date")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            out.push(CatalogAlbum {
                id: format!("sp-alb-{}", id),
                title,
                artist,
                cover,
                track_count,
                release_date,
                added_at: None,
            });
        }
    }
    Ok(out)
}

pub async fn get_recently_played(
    http: &reqwest::Client,
    access_token: &str,
) -> Result<Vec<Track>, String> {
    let v = api_get_json(
        http,
        access_token,
        "https://api.spotify.com/v1/me/player/recently-played?limit=25",
    )
    .await?;
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    if let Some(items) = v.get("items").and_then(|x| x.as_array()) {
        for row in items {
            let item = row.get("track").unwrap_or(row);
            if let Some(t) = parse_spotify_track_node(item, None) {
                if seen.insert(t.id.clone()) {
                    out.push(t);
                }
            }
        }
    }
    Ok(out)
}

pub async fn get_album_detail(
    http: &reqwest::Client,
    access_token: &str,
    album_id: &str,
) -> Result<AlbumDetail, String> {
    let clean_id = album_id.trim().strip_prefix("sp-alb-").unwrap_or(album_id.trim());
    let url = format!(
        "https://api.spotify.com/v1/albums/{}",
        urlencoding::encode(clean_id)
    );
    let alb = api_get_json(http, access_token, &url).await?;
    let title = alb
        .get("name")
        .and_then(|x| x.as_str())
        .unwrap_or("Album")
        .to_string();
    let artist = alb
        .get("artists")
        .and_then(|a| a.as_array())
        .and_then(|arr| arr.first())
        .and_then(|a| a.get("name"))
        .and_then(|n| n.as_str())
        .unwrap_or("Artist")
        .to_string();
    let artist_id = alb
        .get("artists")
        .and_then(|a| a.as_array())
        .and_then(|arr| arr.first())
        .and_then(|a| a.get("id"))
        .and_then(|n| n.as_str())
        .map(|s| format!("sp-art-{}", s));
    let cover = best_image_url(alb.get("images"));
    let release_date = alb
        .get("release_date")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();

    let mut tracks = Vec::new();
    if let Some(items) = alb
        .get("tracks")
        .and_then(|t| t.get("items"))
        .and_then(|x| x.as_array())
    {
        for item in items {
            let mut enriched = item.clone();
            if enriched.get("album").is_none() {
                enriched["album"] = serde_json::json!({
                    "name": title,
                    "images": [{ "url": cover }],
                });
            }
            if let Some(t) = parse_spotify_track_node(&enriched, None) {
                tracks.push(t);
            }
        }
    }

    Ok(AlbumDetail {
        id: format!("sp-alb-{}", clean_id),
        title,
        artist,
        artist_id,
        cover,
        release_date,
        tracks,
    })
}

pub async fn search_catalog(
    http: &reqwest::Client,
    access_token: &str,
    query: &str,
) -> Result<CatalogSearchResults, String> {
    let url = format!(
        "https://api.spotify.com/v1/search?q={}&type=track,album,playlist&limit=15",
        urlencoding::encode(query.trim())
    );
    let v = api_get_json(http, access_token, &url).await?;
    let mut res = CatalogSearchResults::default();

    if let Some(items) = v
        .get("tracks")
        .and_then(|t| t.get("items"))
        .and_then(|x| x.as_array())
    {
        for item in items {
            if let Some(t) = parse_spotify_track_node(item, None) {
                res.songs.push(t);
            }
        }
    }
    if let Some(items) = v
        .get("albums")
        .and_then(|a| a.get("items"))
        .and_then(|x| x.as_array())
    {
        for alb in items {
            let id = alb.get("id").and_then(|x| x.as_str()).unwrap_or("").trim();
            if id.is_empty() {
                continue;
            }
            let title = alb
                .get("name")
                .and_then(|x| x.as_str())
                .unwrap_or("Album")
                .to_string();
            let artist = alb
                .get("artists")
                .and_then(|a| a.as_array())
                .and_then(|arr| arr.first())
                .and_then(|a| a.get("name"))
                .and_then(|n| n.as_str())
                .unwrap_or("Artist")
                .to_string();
            let cover = best_image_url(alb.get("images"));
            let track_count = alb
                .get("total_tracks")
                .and_then(|x| x.as_u64())
                .unwrap_or(0) as u32;
            let release_date = alb
                .get("release_date")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .to_string();
            res.albums.push(CatalogAlbum {
                id: format!("sp-alb-{}", id),
                title,
                artist,
                cover,
                track_count,
                release_date,
                added_at: None,
            });
        }
    }
    if let Some(items) = v
        .get("playlists")
        .and_then(|p| p.get("items"))
        .and_then(|x| x.as_array())
    {
        for pl in items {
            let id = pl.get("id").and_then(|x| x.as_str()).unwrap_or("").trim();
            if id.is_empty() {
                continue;
            }
            let title = pl
                .get("name")
                .and_then(|x| x.as_str())
                .unwrap_or("Playlist")
                .to_string();
            let curator = pl
                .get("owner")
                .and_then(|o| o.get("display_name"))
                .and_then(|x| x.as_str())
                .unwrap_or("Spotify")
                .to_string();
            let cover = best_image_url(pl.get("images"));
            let track_count = pl
                .get("tracks")
                .and_then(|t| t.get("total"))
                .and_then(|x| x.as_u64())
                .unwrap_or(0) as u32;
            res.playlists.push(CatalogPlaylist {
                id: id.to_string(),
                title,
                curator,
                cover,
                track_count,
            });
        }
    }
    Ok(res)
}

pub async fn player_control(
    http: &reqwest::Client,
    access_token: &str,
    action: &str,
    track_id: Option<&str>,
    device_id: Option<&str>,
    position_ms: Option<u64>,
    volume_pct: Option<u8>,
) -> Result<(), String> {
    let dev_q = device_id
        .map(|d| format!("?device_id={}", urlencoding::encode(d)))
        .unwrap_or_default();

    let req = match action {
        "play" => {
            let url = format!("https://api.spotify.com/v1/me/player/play{}", dev_q);
            let mut body = serde_json::Map::new();
            if let Some(tid) = track_id.filter(|s| !s.trim().is_empty()) {
                let clean = tid.trim().strip_prefix("sp-").unwrap_or(tid.trim());
                body.insert(
                    "uris".to_string(),
                    serde_json::json!([format!("spotify:track:{}", clean)]),
                );
            }
            http.put(url).bearer_auth(access_token).json(&Value::Object(body))
        }
        "pause" => {
            let url = format!("https://api.spotify.com/v1/me/player/pause{}", dev_q);
            http.put(url)
                .bearer_auth(access_token)
                .header("Content-Length", "0")
        }
        "seek" => {
            let sep = if dev_q.is_empty() { "?" } else { "&" };
            let url = format!(
                "https://api.spotify.com/v1/me/player/seek{}{}position_ms={}",
                dev_q,
                sep,
                position_ms.unwrap_or(0)
            );
            http.put(url)
                .bearer_auth(access_token)
                .header("Content-Length", "0")
        }
        "volume" => {
            let sep = if dev_q.is_empty() { "?" } else { "&" };
            let url = format!(
                "https://api.spotify.com/v1/me/player/volume{}{}volume_percent={}",
                dev_q,
                sep,
                volume_pct.unwrap_or(80).min(100)
            );
            http.put(url)
                .bearer_auth(access_token)
                .header("Content-Length", "0")
        }
        other => return Err(format!("Unsupported Spotify player action: {}", other)),
    };

    let resp = req
        .send()
        .await
        .map_err(|e| format!("Spotify playback request failed: {}", e))?;
    let status = resp.status();
    if status.is_success() {
        return Ok(());
    }
    let text = resp.text().await.unwrap_or_default();
    Err(format!(
        "Spotify playback error (HTTP {}): {}",
        status.as_u16(),
        text.chars().take(160).collect::<String>()
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pkce_challenge_matches_rfc7636_vector() {
        // RFC 7636 Appendix B test vector
        let verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
        let expected = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
        assert_eq!(pkce_code_challenge(verifier), expected);
    }

    #[test]
    fn authorize_url_contains_pkce_and_scopes() {
        let url = build_authorize_url("demo_client_123", "st99", "verifier_abc");
        assert!(url.starts_with("https://accounts.spotify.com/authorize?"));
        assert!(url.contains("client_id=demo_client_123"));
        assert!(url.contains("code_challenge_method=S256"));
        assert!(url.contains("state=st99"));
        assert!(url.contains("streaming"));
    }

    #[test]
    fn parses_spotify_track_json_cleanly() {
        let raw = serde_json::json!({
            "id": "4cOdK2wGLETKBW3PvgPWqT",
            "name": "Never Gonna Give You Up",
            "duration_ms": 213573,
            "explicit": false,
            "track_number": 1,
            "preview_url": "https://p.scdn.co/mp3-preview/abc",
            "artists": [{ "name": "Rick Astley" }],
            "album": {
                "name": "Whenever You Need Somebody",
                "images": [{ "url": "https://i.scdn.co/image/cover1" }]
            }
        });
        let tr = parse_spotify_track_node(&raw, Some(1000)).expect("parsed spotify track");
        assert_eq!(tr.id, "sp-4cOdK2wGLETKBW3PvgPWqT");
        assert_eq!(tr.source_type, "spotify");
        assert_eq!(tr.artist, "Rick Astley");
        assert_eq!(tr.album, "Whenever You Need Somebody");
        assert_eq!(tr.duration, 214);
        assert_eq!(tr.remote_id.as_deref(), Some("4cOdK2wGLETKBW3PvgPWqT"));
        assert_eq!(tr.artwork_url.as_deref(), Some("https://i.scdn.co/image/cover1"));
    }
}
