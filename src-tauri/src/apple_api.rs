use crate::models::{
    normalize_key, AlbumDetail, ArtistDetail, CatalogAlbum, CatalogArtist, CatalogPlaylist,
    CatalogSearchResults, LyricsResult, MotionArtworkResult, TenorGifItem, Track, TrackMetadata,
};
use serde_json::Value;

pub const DEV_TOKEN: &str = "eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiIsImtpZCI6IldlYlBsYXlLaWQifQ.eyJpc3MiOiJBTVBXZWJQbGF5IiwiaWF0IjoxNzkyNzgwNTM0LCJleHAiOjE3OTg4Mjg1MzQsInJvb3RfaHR0cHNfb3JpZ2luIjpbImFwcGxlLmNvbSJdfQ.wcf_7U-zcgUjY2L8d4HWFkdxP1YSJCkkqEpEtVPKpRARrlaag0DHyIpRcoUEWZU8kJlvx5Q7ZNp04OabfuiuAw";

fn format_artwork(raw: Option<&str>, size: u32) -> String {
    match raw {
        Some(url) => url
            .replace("{w}", &size.to_string())
            .replace("{h}", &size.to_string())
            .replace("{f}", "jpg"),
        None => String::new(),
    }
}

pub fn parse_iso8601_unix(raw: &str) -> Option<u64> {
    let s = raw.trim();
    let date_part = s.get(0..10)?;
    let y: i64 = date_part.get(0..4)?.parse().ok()?;
    let m: u32 = date_part.get(5..7)?.parse().ok()?;
    let d: u32 = date_part.get(8..10)?.parse().ok()?;
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    let (hh, mm, ss): (i64, i64, i64) =
        if s.len() >= 19 && (s.as_bytes()[10] == b'T' || s.as_bytes()[10] == b' ') {
            (
                s.get(11..13)?.parse().ok()?,
                s.get(14..16)?.parse().ok()?,
                s.get(17..19)?.parse().ok()?,
            )
        } else {
            (0, 0, 0)
        };
    let y_adj = y - if m <= 2 { 1 } else { 0 };
    let era = if y_adj >= 0 { y_adj } else { y_adj - 399 } / 400;
    let yoe = y_adj - era * 400;
    let doy = (153 * (m as i64 + if m > 2 { -3 } else { 9 }) + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    let total = days * 86400 + hh * 3600 + mm * 60 + ss;
    if total >= 0 {
        Some(total as u64)
    } else {
        None
    }
}

fn build_apple_method_request(
    client: &reqwest::Client,
    method: reqwest::Method,
    url: &str,
    user_token: Option<&str>,
) -> reqwest::RequestBuilder {
    let mut req = client
        .request(method, url)
        .header("Authorization", format!("Bearer {}", DEV_TOKEN))
        .header("Origin", "https://music.apple.com")
        .header("Referer", "https://music.apple.com/")
        .header("Accept", "application/json");
    if let Some(tok) = user_token {
        if tok.trim().len() > 20 {
            req = req
                .header("music-user-token", tok.trim())
                .header("media-user-token", tok.trim());
        }
    }
    req
}

fn build_apple_request(
    client: &reqwest::Client,
    url: &str,
    user_token: Option<&str>,
) -> reqwest::RequestBuilder {
    build_apple_method_request(client, reqwest::Method::GET, url, user_token)
}

pub async fn verify_user_token(client: &reqwest::Client, token: &str) -> Result<String, String> {
    let tok = token.trim();
    if tok.len() < 20 {
        return Err("Token is too short to be a valid Apple Music user token.".to_string());
    }
    let url = "https://amp-api.music.apple.com/v1/me/storefront";
    let resp = build_apple_request(client, url, Some(tok))
        .send()
        .await
        .map_err(|e| format!("Network error verifying token: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!(
            "Apple Music rejected token (HTTP {}). Make sure you copied the full music-user-token.",
            resp.status().as_u16()
        ));
    }

    let data = resp.json::<Value>().await.map_err(|e| e.to_string())?;
    let sf = data
        .pointer("/data/0/id")
        .and_then(|v| v.as_str())
        .unwrap_or("us")
        .to_string();
    Ok(sf)
}

fn parse_apple_track_node(s: &Value, default_source: &str) -> Option<Track> {
    let attr = s.get("attributes")?;
    let title = attr
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if title.is_empty() {
        return None;
    }
    let artist = attr
        .get("artistName")
        .and_then(|v| v.as_str())
        .unwrap_or("Unknown Artist")
        .to_string();
    let album = attr
        .get("albumName")
        .and_then(|v| v.as_str())
        .unwrap_or("Unknown Album")
        .to_string();

    let raw_id = s
        .get("id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();

    let catalog_rel = s.pointer("/relationships/catalog/data/0");
    let has_catalog_id = attr
        .pointer("/playParams/catalogId")
        .and_then(|v| v.as_str())
        .is_some()
        || catalog_rel.and_then(|c| c.get("id")).is_some();

    let catalog_id = attr
        .pointer("/playParams/catalogId")
        .and_then(|v| v.as_str())
        .or_else(|| catalog_rel.and_then(|c| c.get("id")).and_then(|v| v.as_str()))
        .or_else(|| attr.pointer("/playParams/id").and_then(|v| v.as_str()))
        .unwrap_or(&raw_id)
        .to_string();

    let source_type = if !has_catalog_id && raw_id.starts_with("i.") {
        "cloud_upload".to_string()
    } else {
        default_source.to_string()
    };

    let cover = format_artwork(
        catalog_rel
            .and_then(|c| c.pointer("/attributes/artwork/url"))
            .or_else(|| attr.pointer("/artwork/url"))
            .and_then(|v| v.as_str()),
        600,
    );

    let preview = catalog_rel
        .and_then(|c| c.pointer("/attributes/previews/0/url"))
        .or_else(|| attr.pointer("/previews/0/url"))
        .and_then(|v| v.as_str())
        .map(|u| u.to_string());

    let duration = attr
        .get("durationInMillis")
        .and_then(|v| v.as_u64())
        .map(|ms| ms / 1000)
        .unwrap_or(180);

    let explicit = attr
        .get("contentRating")
        .and_then(|v| v.as_str())
        .map(|r| r == "explicit")
        .unwrap_or(false);

    let album_key = normalize_key(&artist, &album);
    let track_key = normalize_key(&artist, &title);
    let added_at = attr
        .get("dateAdded")
        .or_else(|| attr.get("lastModifiedDate"))
        .or_else(|| s.pointer("/relationships/albums/data/0/attributes/dateAdded"))
        .and_then(|v| v.as_str())
        .and_then(parse_iso8601_unix);

    Some(Track {
        id: if raw_id.is_empty() {
            format!("am-{}", catalog_id)
        } else {
            format!("am-{}", raw_id)
        },
        title,
        artist,
        album,
        duration,
        source_type,
        audio_path: None,
        preview_url: preview,
        artwork_path: None,
        artwork_url: if cover.is_empty() { None } else { Some(cover) },
        remote_id: if catalog_id.is_empty() {
            None
        } else {
            Some(catalog_id)
        },
        explicit,
        track_number: attr
            .get("trackNumber")
            .and_then(|v| v.as_u64())
            .map(|n| n as u32),
        album_key,
        track_key,
        added_at,
    })
}

pub async fn get_user_playlists(
    client: &reqwest::Client,
    user_token: &str,
) -> Result<Vec<CatalogPlaylist>, String> {
    let url = "https://amp-api.music.apple.com/v1/me/library/playlists?limit=100";
    let resp = build_apple_request(client, url, Some(user_token))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!(
            "Failed to load playlists (HTTP {})",
            resp.status().as_u16()
        ));
    }
    let data = resp.json::<Value>().await.map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    if let Some(arr) = data.get("data").and_then(|v| v.as_array()) {
        for p in arr {
            let attr = match p.get("attributes") {
                Some(a) => a,
                None => continue,
            };
            out.push(CatalogPlaylist {
                id: p
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                title: attr
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Playlist")
                    .to_string(),
                curator: "Apple Music Library".to_string(),
                cover: format_artwork(attr.pointer("/artwork/url").and_then(|v| v.as_str()), 500),
                track_count: attr.get("trackCount").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
            });
        }
    }
    // Surface Favourite Songs / Favorite Songs at the top of the playlist list
    out.sort_by_key(|p| {
        let low = p.title.to_lowercase();
        if low == "favourite songs" {
            0
        } else if low == "favorite songs" {
            1
        } else {
            2
        }
    });
    Ok(out)
}

pub async fn get_playlist_tracks(
    client: &reqwest::Client,
    playlist_id: &str,
    storefront: &str,
    user_token: Option<&str>,
) -> Result<Vec<Track>, String> {
    let sf = if storefront.trim().is_empty() {
        "us"
    } else {
        storefront.trim()
    };
    let mut next_url = if playlist_id.starts_with("p.") {
        Some(format!(
            "https://amp-api.music.apple.com/v1/me/library/playlists/{}/tracks?include=catalog&limit=100",
            playlist_id
        ))
    } else {
        Some(format!(
            "https://amp-api.music.apple.com/v1/catalog/{}/playlists/{}/tracks?limit=100",
            sf, playlist_id
        ))
    };

    let mut tracks = Vec::new();
    let mut pages = 0;

    while let Some(url) = next_url.take() {
        pages += 1;
        let resp = build_apple_request(client, &url, user_token)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            if resp.status().as_u16() == 404 {
                return Ok(tracks);
            }
            if tracks.is_empty() {
                return Err(format!(
                    "Failed to load playlist tracks (HTTP {})",
                    resp.status().as_u16()
                ));
            }
            break;
        }
        let data = resp.json::<Value>().await.map_err(|e| e.to_string())?;
        if let Some(arr) = data.get("data").and_then(|v| v.as_array()) {
            for s in arr {
                if let Some(t) = parse_apple_track_node(s, "musickit") {
                    tracks.push(t);
                }
            }
        }
        if pages < 5 {
            if let Some(next_path) = data.get("next").and_then(|v| v.as_str()) {
                let full_next = if next_path.starts_with("http") {
                    next_path.to_string()
                } else {
                    format!("https://amp-api.music.apple.com{}", next_path)
                };
                let joiner = if full_next.contains('?') { '&' } else { '?' };
                next_url = Some(if playlist_id.starts_with("p.") && !full_next.contains("include=catalog") {
                    format!("{}{}include=catalog&limit=100", full_next, joiner)
                } else {
                    full_next
                });
            }
        }
    }
    Ok(tracks)
}

pub async fn get_favorite_playlist_tracks(
    client: &reqwest::Client,
    storefront: &str,
    user_token: &str,
) -> Result<Vec<Track>, String> {
    let playlists = get_user_playlists(client, user_token).await?;
    let fav_pl = playlists
        .iter()
        .find(|p| p.title.eq_ignore_ascii_case("Favourite Songs"))
        .or_else(|| playlists.iter().find(|p| p.title.eq_ignore_ascii_case("Favorite Songs")));

    match fav_pl {
        Some(pl) => get_playlist_tracks(client, &pl.id, storefront, Some(user_token)).await,
        None => Ok(Vec::new()),
    }
}

pub async fn sync_song_favorite_rating(
    client: &reqwest::Client,
    user_token: &str,
    track: &Track,
    liked: bool,
) -> Result<(), String> {
    let raw_id = track.id.strip_prefix("am-").unwrap_or(&track.id);
    let url = if let Some(cid) = track
        .remote_id
        .as_deref()
        .filter(|s| !s.is_empty() && !s.starts_with("i.") && !s.starts_with("l."))
    {
        format!("https://amp-api.music.apple.com/v1/me/ratings/songs/{}", cid)
    } else if raw_id.starts_with("i.") || raw_id.starts_with("l.") {
        format!(
            "https://amp-api.music.apple.com/v1/me/ratings/library-songs/{}",
            raw_id
        )
    } else {
        return Ok(());
    };

    let req = if liked {
        build_apple_method_request(client, reqwest::Method::PUT, &url, Some(user_token)).json(
            &serde_json::json!({
                "type": "rating",
                "attributes": { "value": 1 }
            }),
        )
    } else {
        build_apple_method_request(client, reqwest::Method::DELETE, &url, Some(user_token))
    };

    let resp = req.send().await.map_err(|e| e.to_string())?;
    if resp.status().is_success() || resp.status().as_u16() == 404 {
        Ok(())
    } else {
        Err(format!("Rating sync HTTP {}", resp.status().as_u16()))
    }
}

pub async fn get_user_library_songs(
    client: &reqwest::Client,
    user_token: &str,
) -> Result<Vec<Track>, String> {
    let first_url =
        "https://amp-api.music.apple.com/v1/me/library/songs?include=catalog,albums&sort=-dateAdded&limit=100&offset=0";
    let (resp, albums_res) = tokio::join!(
        build_apple_request(client, first_url, Some(user_token)).send(),
        get_user_library_albums(client, user_token)
    );
    let resp = resp.map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Err(format!(
            "Failed to load library songs (HTTP {})",
            resp.status().as_u16()
        ));
    }
    let first_data = resp.json::<Value>().await.map_err(|e| e.to_string())?;
    let total = first_data
        .pointer("/meta/total")
        .and_then(|v| v.as_u64())
        .unwrap_or(100)
        .min(7000) as usize;

    let mut page_results: Vec<(usize, Vec<Track>)> = Vec::new();
    let mut first_tracks = Vec::new();
    if let Some(arr) = first_data.get("data").and_then(|v| v.as_array()) {
        for s in arr {
            if let Some(t) = parse_apple_track_node(s, "musickit") {
                first_tracks.push(t);
            }
        }
    }
    page_results.push((0, first_tracks));

    // Fetch remaining offsets in parallel (8 concurrent requests)
    if total > 100 && first_data.get("next").is_some() {
        let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(8));
        let mut set = tokio::task::JoinSet::new();
        let mut offset = 100usize;
        while offset < total {
            let client_c = client.clone();
            let tok_c = user_token.to_string();
            let sem_c = sem.clone();
            let off = offset;
            set.spawn(async move {
                let _permit = sem_c.acquire_owned().await.ok()?;
                let url = format!(
                    "https://amp-api.music.apple.com/v1/me/library/songs?include=catalog,albums&sort=-dateAdded&limit=100&offset={}",
                    off
                );
                let resp = build_apple_request(&client_c, &url, Some(&tok_c))
                    .send()
                    .await
                    .ok()?;
                if !resp.status().is_success() {
                    return None;
                }
                let data = resp.json::<Value>().await.ok()?;
                let mut page_tracks = Vec::new();
                if let Some(arr) = data.get("data").and_then(|v| v.as_array()) {
                    for s in arr {
                        if let Some(t) = parse_apple_track_node(s, "musickit") {
                            page_tracks.push(t);
                        }
                    }
                }
                Some((off, page_tracks))
            });
            offset += 100;
        }
        while let Some(res) = set.join_next().await {
            if let Ok(Some(pair)) = res {
                page_results.push(pair);
            }
        }
    }

    page_results.sort_by_key(|(off, _)| *off);
    let mut tracks = Vec::with_capacity(total);
    for (_, page) in page_results {
        tracks.extend(page);
    }

    if let Ok(lib_albums) = albums_res {
        let mut by_key: std::collections::HashMap<String, u64> = std::collections::HashMap::new();
        let mut by_title: std::collections::HashMap<String, u64> = std::collections::HashMap::new();
        for al in lib_albums {
            if let Some(ts) = al.added_at {
                let k = normalize_key(&al.artist, &al.title);
                by_key.entry(k).and_modify(|e| *e = (*e).max(ts)).or_insert(ts);
                let tk = normalize_key("", &al.title);
                by_title.entry(tk).and_modify(|e| *e = (*e).max(ts)).or_insert(ts);
            }
        }
        for t in &mut tracks {
            if t.added_at.is_none() {
                if let Some(&ts) = by_key.get(&t.album_key) {
                    t.added_at = Some(ts);
                } else {
                    let tk = normalize_key("", &t.album);
                    if let Some(&ts) = by_title.get(&tk) {
                        t.added_at = Some(ts);
                    }
                }
            }
        }
    }

    Ok(tracks)
}

pub async fn resolve_cloud_upload_url(
    client: &reqwest::Client,
    library_id: &str,
    user_token: &str,
) -> Result<(String, u64, String), String> {
    let clean_id = library_id.trim().strip_prefix("am-").unwrap_or(library_id.trim());
    let body = serde_json::json!({ "universalLibraryId": clean_id });
    let resp = client
        .post("https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/webPlayback")
        .header("Authorization", format!("Bearer {}", DEV_TOKEN))
        .header("music-user-token", user_token.trim())
        .header("media-user-token", user_token.trim())
        .header("Origin", "https://music.apple.com")
        .header("Referer", "https://music.apple.com/")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("webPlayback network error: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("webPlayback HTTP {}", resp.status().as_u16()));
    }

    let data = resp.json::<Value>().await.map_err(|e| e.to_string())?;
    let song = data
        .pointer("/songList/0")
        .ok_or_else(|| "Cloud upload asset unavailable for this song".to_string())?;
    let asset = song
        .pointer("/assets/0")
        .ok_or_else(|| "No asset URL returned for cloud upload".to_string())?;
    let url = asset
        .get("URL")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "Missing asset URL".to_string())?
        .to_string();
    let dur = asset
        .pointer("/metadata/duration")
        .and_then(|v| v.as_u64())
        .map(|ms| ms / 1000)
        .unwrap_or(180);
    let name = asset
        .pointer("/metadata/itemName")
        .and_then(|v| v.as_str())
        .unwrap_or("Cloud Upload")
        .to_string();

    Ok((url, dur, name))
}

#[cfg(target_os = "macos")]
#[derive(Debug, Clone)]
pub struct CatalogPlaybackInfo {
    pub song_id: String,
    pub stream_url: String,
    pub cert_url: Option<String>,
    pub license_url: Option<String>,
    pub duration_sec: f64,
    pub is_library: bool,
    pub is_encrypted: bool,
}

#[cfg(target_os = "macos")]
fn strip_track_prefixes(raw: &str) -> String {
    let trimmed = raw.trim();
    trimmed
        .strip_prefix("am-")
        .or_else(|| trimmed.strip_prefix("cat-"))
        .unwrap_or(trimmed)
        .trim()
        .to_string()
}

#[cfg(target_os = "macos")]
fn parse_cbcp_bitrate(flavor: &str) -> Option<u32> {
    let low = flavor.to_ascii_lowercase();
    let idx = low.find("cbcp")?;
    let digits: String = low[idx + 4..]
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    if digits.is_empty() {
        Some(0)
    } else {
        digits.parse::<u32>().ok()
    }
}

#[cfg(target_os = "macos")]
pub fn select_fairplay_playback_asset(song: &Value, is_library: bool) -> Result<CatalogPlaybackInfo, String> {
    let assets = song
        .get("assets")
        .and_then(|v| v.as_array())
        .filter(|a| !a.is_empty())
        .ok_or_else(|| "No playback assets returned by webPlayback".to_string())?;

    // Prefer highest-bitrate FairPlay CBCS asset (e.g. "30:cbcp256" over "34:cbcp64"),
    // then any .m3u8 asset, then first asset (unencrypted cloud upload).
    let mut best_cbcp: Option<(u32, &Value)> = None;
    let mut first_m3u8: Option<&Value> = None;

    for asset in assets {
        let Some(url) = asset.get("URL").and_then(|v| v.as_str()).filter(|s| !s.is_empty()) else {
            continue;
        };
        if let Some(flavor) = asset.get("flavor").and_then(|v| v.as_str()) {
            if let Some(kbps) = parse_cbcp_bitrate(flavor) {
                if best_cbcp.map_or(true, |(cur, _)| kbps > cur) {
                    best_cbcp = Some((kbps, asset));
                }
            }
        }
        if first_m3u8.is_none() && url.split('?').next().unwrap_or(url).ends_with(".m3u8") {
            first_m3u8 = Some(asset);
        }
    }

    let chosen = best_cbcp
        .map(|(_, a)| a)
        .or(first_m3u8)
        .or_else(|| assets.first())
        .ok_or_else(|| "No usable playback asset URL".to_string())?;

    let stream_url = chosen
        .get("URL")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Missing asset URL".to_string())?
        .to_string();

    let cert_url = song
        .get("hls-key-cert-url")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let license_url = song
        .get("hls-key-server-url")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    let song_id = song
        .get("songId")
        .and_then(|v| {
            v.as_str()
                .map(|s| s.to_string())
                .or_else(|| v.as_i64().map(|n| n.to_string()))
                .or_else(|| v.as_u64().map(|n| n.to_string()))
        })
        .unwrap_or_default();

    let duration_sec = chosen
        .pointer("/metadata/duration")
        .and_then(|v| v.as_f64())
        .map(|ms| ms / 1000.0)
        .filter(|d| *d > 0.0)
        .unwrap_or(0.0);

    let is_hls = stream_url
        .split('?')
        .next()
        .unwrap_or(&stream_url)
        .ends_with(".m3u8");
    let is_encrypted = is_hls && cert_url.is_some() && license_url.is_some();

    Ok(CatalogPlaybackInfo {
        song_id,
        stream_url,
        cert_url,
        license_url,
        duration_sec,
        is_library,
        is_encrypted,
    })
}

#[cfg(target_os = "macos")]
async fn post_web_playback_for_song(
    client: &reqwest::Client,
    body: &Value,
    user_token: &str,
    is_library: bool,
) -> Result<CatalogPlaybackInfo, String> {
    let resp = client
        .post("https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/webPlayback")
        .header("Authorization", format!("Bearer {}", DEV_TOKEN))
        .header("music-user-token", user_token.trim())
        .header("media-user-token", user_token.trim())
        .header("Origin", "https://music.apple.com")
        .header("Referer", "https://music.apple.com/")
        .json(body)
        .send()
        .await
        .map_err(|e| format!("webPlayback network error: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("webPlayback HTTP {}", resp.status().as_u16()));
    }

    let data = resp.json::<Value>().await.map_err(|e| e.to_string())?;
    let song = data
        .pointer("/songList/0")
        .ok_or_else(|| {
            let msg = data
                .get("failureType")
                .or_else(|| data.get("customerMessage"))
                .and_then(|v| v.as_str())
                .unwrap_or("CONTENT_UNAVAILABLE");
            format!("webPlayback empty songList ({})", msg)
        })?;

    select_fairplay_playback_asset(song, is_library)
}

#[cfg(target_os = "macos")]
async fn resolve_equivalent_song_id(
    client: &reqwest::Client,
    cid: &str,
    storefront: &str,
    user_token: &str,
) -> Option<String> {
    if cid.is_empty() || cid.starts_with("i.") || cid.starts_with("l.") {
        return None;
    }
    let url = format!(
        "https://amp-api.music.apple.com/v1/catalog/{}/songs?filter[equivalents]={}",
        urlencoding::encode(storefront),
        urlencoding::encode(cid)
    );
    let resp = client
        .get(&url)
        .header("Authorization", format!("Bearer {}", DEV_TOKEN))
        .header("Music-User-Token", user_token.trim())
        .header("Origin", "https://music.apple.com")
        .header("Referer", "https://music.apple.com/")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let data = resp.json::<Value>().await.ok()?;
    let eq = data.pointer("/data/0/id").and_then(|v| v.as_str())?;
    if !eq.is_empty() && eq != cid {
        Some(eq.to_string())
    } else {
        None
    }
}

#[cfg(target_os = "macos")]
async fn search_storefront_song_id(
    client: &reqwest::Client,
    title: &str,
    artist: &str,
    storefront: &str,
    user_token: &str,
) -> Option<String> {
    let term = format!("{} {}", artist.trim(), title.trim()).trim().to_string();
    if term.is_empty() {
        return None;
    }
    let url = format!(
        "https://amp-api.music.apple.com/v1/catalog/{}/search?types=songs&limit=5&term={}",
        urlencoding::encode(storefront),
        urlencoding::encode(&term)
    );
    let resp = client
        .get(&url)
        .header("Authorization", format!("Bearer {}", DEV_TOKEN))
        .header("Music-User-Token", user_token.trim())
        .header("Origin", "https://music.apple.com")
        .header("Referer", "https://music.apple.com/")
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let data = resp.json::<Value>().await.ok()?;
    let arr = data.pointer("/results/songs/data").and_then(|v| v.as_array())?;
    if arr.is_empty() {
        return None;
    }
    let t_low = title.trim().to_lowercase();
    let best = arr
        .iter()
        .find(|s| {
            s.pointer("/attributes/name")
                .and_then(|v| v.as_str())
                .map(|n| n.trim().to_lowercase() == t_low)
                .unwrap_or(false)
        })
        .or_else(|| arr.first())?;
    best.get("id").and_then(|v| v.as_str()).map(|s| s.to_string())
}

#[cfg(target_os = "macos")]
pub async fn resolve_catalog_playback(
    client: &reqwest::Client,
    user_token: &str,
    storefront: &str,
    catalog_id: Option<&str>,
    library_id: Option<&str>,
    title: Option<&str>,
    artist: Option<&str>,
) -> Result<CatalogPlaybackInfo, String> {
    let tok = user_token.trim();
    if tok.len() < 20 {
        return Err("NOT_AUTHORIZED".to_string());
    }
    let sf = if storefront.trim().is_empty() {
        "us"
    } else {
        storefront.trim()
    };

    let cid = catalog_id.map(strip_track_prefixes).unwrap_or_default();
    let lid = library_id.map(strip_track_prefixes).unwrap_or_default();

    let effective_cid = if !cid.is_empty() && !cid.starts_with("i.") && !cid.starts_with("l.") {
        cid
    } else if !lid.is_empty() && !lid.starts_with("i.") && !lid.starts_with("l.") {
        lid.clone()
    } else {
        String::new()
    };

    let mut last_err = String::from("No playable Apple Music track ID");

    if !effective_cid.is_empty() {
        let body = serde_json::json!({ "salableAdamId": effective_cid });
        match post_web_playback_for_song(client, &body, tok, false).await {
            Ok(info) => return Ok(info),
            Err(e) => last_err = e,
        }
    }

    if lid.starts_with("i.") {
        let body = serde_json::json!({ "universalLibraryId": lid });
        match post_web_playback_for_song(client, &body, tok, true).await {
            Ok(info) => return Ok(info),
            Err(e) => last_err = e,
        }
    }

    if !effective_cid.is_empty() {
        if let Some(eq_id) = resolve_equivalent_song_id(client, &effective_cid, sf, tok).await {
            let body = serde_json::json!({ "salableAdamId": eq_id });
            match post_web_playback_for_song(client, &body, tok, false).await {
                Ok(info) => return Ok(info),
                Err(e) => last_err = e,
            }
        }
    }

    if title.is_some() || artist.is_some() {
        if let Some(found_id) = search_storefront_song_id(
            client,
            title.unwrap_or_default(),
            artist.unwrap_or_default(),
            sf,
            tok,
        )
        .await
        {
            if found_id != effective_cid {
                let body = serde_json::json!({ "salableAdamId": found_id });
                match post_web_playback_for_song(client, &body, tok, false).await {
                    Ok(info) => return Ok(info),
                    Err(e) => last_err = e,
                }
            }
        }
    }

    Err(last_err)
}

#[cfg(target_os = "macos")]
pub async fn fetch_fairplay_cert(client: &reqwest::Client, cert_url: &str) -> Result<Vec<u8>, String> {
    let resp = client
        .get(cert_url)
        .header("Origin", "https://music.apple.com")
        .header("Referer", "https://music.apple.com/")
        .send()
        .await
        .map_err(|e| format!("FairPlay cert fetch error: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("FairPlay cert HTTP {}", resp.status().as_u16()));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("FairPlay cert read error: {}", e))?;
    if bytes.is_empty() || bytes.starts_with(b"<?xml") || bytes.starts_with(b"<!DOCTYPE") {
        return Err("Invalid FairPlay certificate payload".to_string());
    }
    Ok(bytes.to_vec())
}

#[cfg(target_os = "macos")]
pub async fn acquire_fairplay_license(
    client: &reqwest::Client,
    license_url: &str,
    user_token: &str,
    song_id: &str,
    key_uri: &str,
    spc_bytes: &[u8],
    is_library: bool,
) -> Result<Vec<u8>, String> {
    use base64::Engine;
    let challenge_b64 = base64::engine::general_purpose::STANDARD.encode(spc_bytes);
    let body = serde_json::json!({
        "challenge": challenge_b64,
        "uri": key_uri,
        "key-system": "com.apple.fps",
        "adamId": song_id,
        "isLibrary": is_library,
        "user-initiated": true,
    });

    let resp = client
        .post(license_url)
        .header("Authorization", format!("Bearer {}", DEV_TOKEN))
        .header("X-Apple-Music-User-Token", user_token.trim())
        .header("Accept", "application/json")
        .header("Content-Type", "application/json")
        .header("Origin", "https://music.apple.com")
        .header("Referer", "https://music.apple.com/")
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("FairPlay license network error: {}", e))?;

    let status_code = resp.status();
    let json = resp
        .json::<Value>()
        .await
        .map_err(|e| format!("FairPlay license JSON parse error ({}): {}", status_code.as_u16(), e))?;

    let entry = json
        .pointer("/streaming-response/streaming-keys/0")
        .or_else(|| json.pointer("/license-responses/0"))
        .unwrap_or(&json);

    let fps_status = entry.get("status").and_then(|v| v.as_i64()).unwrap_or(0);
    if !status_code.is_success() || fps_status != 0 {
        let code = entry
            .get("errorCode")
            .and_then(|v| v.as_i64())
            .unwrap_or(fps_status);
        return Err(format!(
            "FairPlay license rejected (http={}, status={}, code={})",
            status_code.as_u16(),
            fps_status,
            code
        ));
    }

    let license_b64 = entry
        .get("license")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "FairPlay license response missing 'license' field".to_string())?;

    base64::engine::general_purpose::STANDARD
        .decode(license_b64.trim())
        .map_err(|e| format!("FairPlay CKC base64 decode error: {}", e))
}

pub async fn add_album_to_apple_library(
    client: &reqwest::Client,
    user_token: &str,
    catalog_album_id: &str,
) -> Result<bool, String> {
    let cid = catalog_album_id.trim();
    if cid.is_empty() || cid.starts_with("l.") || cid.starts_with("i.") {
        return Ok(false);
    }
    let url = format!(
        "https://amp-api.music.apple.com/v1/me/library?ids[albums]={}",
        urlencoding::encode(cid)
    );
    let resp = build_apple_method_request(client, reqwest::Method::POST, &url, Some(user_token))
        .send()
        .await
        .map_err(|e| format!("Failed adding album to Apple Music library: {}", e))?;
    if resp.status().is_success() {
        Ok(true)
    } else {
        Err(format!("Apple Music add-album HTTP {}", resp.status().as_u16()))
    }
}

pub async fn get_user_library_albums(
    client: &reqwest::Client,
    user_token: &str,
) -> Result<Vec<CatalogAlbum>, String> {
    let mut albums = Vec::new();
    for offset in [0usize, 100, 200] {
        let url = format!(
            "https://amp-api.music.apple.com/v1/me/library/albums?sort=-dateAdded&limit=100&offset={}",
            offset
        );
        let resp = build_apple_request(client, &url, Some(user_token))
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            if offset == 0 {
                return Err(format!(
                    "Failed to load library albums (HTTP {})",
                    resp.status().as_u16()
                ));
            }
            break;
        }
        let data = resp.json::<Value>().await.map_err(|e| e.to_string())?;
        let mut page_count = 0usize;
        if let Some(arr) = data.get("data").and_then(|v| v.as_array()) {
            page_count = arr.len();
            for a in arr {
                let attr = match a.get("attributes") {
                    Some(v) => v,
                    None => continue,
                };
                albums.push(CatalogAlbum {
                    id: a
                        .get("id")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    title: attr
                        .get("name")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    artist: attr
                        .get("artistName")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    cover: format_artwork(attr.pointer("/artwork/url").and_then(|v| v.as_str()), 500),
                    track_count: attr.get("trackCount").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                    release_date: attr
                        .get("releaseDate")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string(),
                    added_at: attr
                        .get("dateAdded")
                        .and_then(|v| v.as_str())
                        .and_then(parse_iso8601_unix),
                });
            }
        }
        if page_count < 100 || data.get("next").is_none() {
            break;
        }
    }
    Ok(albums)
}

pub async fn get_recent_played(
    client: &reqwest::Client,
    user_token: &str,
) -> Result<Vec<CatalogAlbum>, String> {
    let url = "https://amp-api.music.apple.com/v1/me/recent/played?limit=20";
    let resp = build_apple_request(client, url, Some(user_token))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Ok(Vec::new());
    }
    let data = resp.json::<Value>().await.map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    if let Some(arr) = data.get("data").and_then(|v| v.as_array()) {
        for item in arr {
            let attr = match item.get("attributes") {
                Some(v) => v,
                None => continue,
            };
            out.push(CatalogAlbum {
                id: item
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                title: attr
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                artist: attr
                    .get("artistName")
                    .or_else(|| attr.get("curatorName"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("Apple Music")
                    .to_string(),
                cover: format_artwork(attr.pointer("/artwork/url").and_then(|v| v.as_str()), 500),
                track_count: attr.get("trackCount").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                release_date: attr
                    .get("releaseDate")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                added_at: None,
            });
        }
    }
    Ok(out)
}

pub async fn search_catalog(
    client: &reqwest::Client,
    query: &str,
    storefront: &str,
    user_token: Option<&str>,
) -> Result<CatalogSearchResults, String> {
    let q = query.trim();
    if q.is_empty() {
        return Ok(CatalogSearchResults::default());
    }
    let sf = if storefront.trim().is_empty() {
        "us"
    } else {
        storefront.trim()
    };
    let encoded = urlencoding::encode(q);
    let url = format!(
        "https://amp-api.music.apple.com/v1/catalog/{}/search?types=songs,albums,artists,playlists&limit=15&term={}",
        sf, encoded
    );

    if let Ok(resp) = build_apple_request(client, &url, user_token).send().await {
        if resp.status().is_success() {
            if let Ok(data) = resp.json::<Value>().await {
                return Ok(parse_amp_search(&data));
            }
        }
    }

    // Fallback: public iTunes Search API (reliable previews + artwork)
    let itunes_url = format!(
        "https://itunes.apple.com/search?term={}&country={}&entity=song&limit=20",
        encoded, sf
    );
    let resp = client
        .get(&itunes_url)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    let data = resp.json::<Value>().await.map_err(|e| e.to_string())?;
    let mut out = CatalogSearchResults::default();
    if let Some(items) = data.get("results").and_then(|v| v.as_array()) {
        for s in items {
            let title = s
                .get("trackName")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let artist = s
                .get("artistName")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let album = s
                .get("collectionName")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let id = s
                .get("trackId")
                .and_then(|v| v.as_i64())
                .map(|n| n.to_string())
                .unwrap_or_default();
            let art = s
                .get("artworkUrl100")
                .and_then(|v| v.as_str())
                .map(|u| u.replace("100x100bb", "600x600bb"));
            let preview = s
                .get("previewUrl")
                .and_then(|v| v.as_str())
                .map(|u| u.to_string());
            let duration = s
                .get("trackTimeMillis")
                .and_then(|v| v.as_u64())
                .map(|ms| ms / 1000)
                .unwrap_or(180);
            let explicit = s
                .get("trackExplicitness")
                .and_then(|v| v.as_str())
                .map(|e| e == "explicit")
                .unwrap_or(false);

            let album_key = normalize_key(&artist, &album);
            let track_key = normalize_key(&artist, &title);
            out.songs.push(Track {
                id: format!("cat-{}", id),
                title,
                artist,
                album,
                duration,
                source_type: "catalog".to_string(),
                audio_path: None,
                preview_url: preview,
                artwork_path: None,
                artwork_url: art,
                remote_id: Some(id),
                explicit,
                track_number: s
                    .get("trackNumber")
                    .and_then(|v| v.as_u64())
                    .map(|n| n as u32),
                album_key,
                track_key,
                added_at: None,
            });
        }
    }
    Ok(out)
}

fn parse_amp_search(data: &Value) -> CatalogSearchResults {
    let mut out = CatalogSearchResults::default();
    let results = match data.get("results") {
        Some(r) => r,
        None => return out,
    };

    if let Some(songs) = results.pointer("/songs/data").and_then(|v| v.as_array()) {
        for s in songs {
            if let Some(t) = parse_apple_track_node(s, "catalog") {
                out.songs.push(t);
            }
        }
    }

    if let Some(albums) = results.pointer("/albums/data").and_then(|v| v.as_array()) {
        for a in albums {
            if let Some(parsed) = parse_catalog_album_node(a) {
                out.albums.push(parsed);
            }
        }
    }

    if let Some(artists) = results.pointer("/artists/data").and_then(|v| v.as_array()) {
        for art in artists {
            let attr = match art.get("attributes") {
                Some(v) => v,
                None => continue,
            };
            out.artists.push(CatalogArtist {
                id: art
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                name: attr
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                genre: attr
                    .pointer("/genreNames/0")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Music")
                    .to_string(),
                cover: format_artwork(attr.pointer("/artwork/url").and_then(|v| v.as_str()), 400),
            });
        }
    }

    if let Some(playlists) = results
        .pointer("/playlists/data")
        .and_then(|v| v.as_array())
    {
        for p in playlists {
            let attr = match p.get("attributes") {
                Some(v) => v,
                None => continue,
            };
            out.playlists.push(CatalogPlaylist {
                id: p
                    .get("id")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                title: attr
                    .get("name")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string(),
                curator: attr
                    .get("curatorName")
                    .and_then(|v| v.as_str())
                    .unwrap_or("Apple Music")
                    .to_string(),
                cover: format_artwork(attr.pointer("/artwork/url").and_then(|v| v.as_str()), 500),
                track_count: attr.get("trackCount").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
            });
        }
    }

    out
}

pub async fn get_charts_songs(
    client: &reqwest::Client,
    storefront: &str,
    user_token: Option<&str>,
) -> Result<Vec<Track>, String> {
    let sf = if storefront.trim().is_empty() {
        "us"
    } else {
        storefront.trim()
    };
    let url = format!(
        "https://amp-api.music.apple.com/v1/catalog/{}/charts?types=songs&limit=25",
        sf
    );
    let resp = build_apple_request(client, &url, user_token)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Ok(Vec::new());
    }
    let data = resp.json::<Value>().await.map_err(|e| e.to_string())?;
    let mut tracks = Vec::new();
    if let Some(arr) = data
        .pointer("/results/songs/0/data")
        .and_then(|v| v.as_array())
    {
        for s in arr {
            if let Some(t) = parse_apple_track_node(s, "catalog") {
                tracks.push(t);
            }
        }
    }
    Ok(tracks)
}

pub async fn get_motion_artwork(
    client: &reqwest::Client,
    album_id: Option<&str>,
    term: Option<&str>,
    storefront: &str,
    user_token: Option<&str>,
) -> Result<Option<MotionArtworkResult>, String> {
    let sf = if storefront.trim().is_empty() {
        "us"
    } else {
        storefront.trim()
    };

    let mut target_id = album_id
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    if target_id.is_none() {
        if let Some(q) = term.map(|s| s.trim()).filter(|s| !s.is_empty()) {
            let search_url = format!(
                "https://amp-api.music.apple.com/v1/catalog/{}/search?types=albums,playlists&limit=2&term={}",
                sf,
                urlencoding::encode(q)
            );
            if let Ok(resp) = build_apple_request(client, &search_url, user_token)
                .send()
                .await
            {
                if resp.status().is_success() {
                    if let Ok(data) = resp.json::<Value>().await {
                        target_id = data
                            .pointer("/results/albums/data/0/id")
                            .or_else(|| data.pointer("/results/playlists/data/0/id"))
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string());
                    }
                }
            }
        }
    }

    let tid = match target_id {
        Some(id) => id,
        None => return Ok(None),
    };

    let endpoint = if tid.starts_with("pl.") {
        "playlists"
    } else {
        "albums"
    };
    let url = format!(
        "https://amp-api.music.apple.com/v1/catalog/{}/{}/{}?extend=editorialVideo",
        sf, endpoint, tid
    );

    let resp = build_apple_request(client, &url, user_token)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !resp.status().is_success() {
        return Ok(None);
    }

    let data = resp.json::<Value>().await.map_err(|e| e.to_string())?;
    let ev = match data.pointer("/data/0/attributes/editorialVideo") {
        Some(v) => v,
        None => return Ok(None),
    };

    let square = ev
        .pointer("/motionDetailSquare/video")
        .or_else(|| ev.pointer("/motionSquareVideo1x1/video"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    let tall = ev
        .pointer("/motionDetailTall/video")
        .or_else(|| ev.pointer("/motionTallVideo3x4/video"))
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());

    if square.is_none() && tall.is_none() {
        Ok(None)
    } else {
        Ok(Some(MotionArtworkResult { square, tall }))
    }
}

pub async fn get_lyrics(
    client: &reqwest::Client,
    artist: &str,
    title: &str,
    duration: Option<u64>,
) -> Result<Option<LyricsResult>, String> {
    let clean_title: String = title
        .split('(')
        .next()
        .unwrap_or(title)
        .split('[')
        .next()
        .unwrap_or(title)
        .trim()
        .to_string();

    let mut url = format!(
        "https://lrclib.net/api/get?artist_name={}&track_name={}",
        urlencoding::encode(artist.trim()),
        urlencoding::encode(&clean_title)
    );
    if let Some(d) = duration {
        if d > 0 {
            url.push_str(&format!("&duration={}", d));
        }
    }

    if let Ok(resp) = client
        .get(&url)
        .header("User-Agent", "AppleMusicRust/1.0")
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(data) = resp.json::<Value>().await {
                let synced = data
                    .get("syncedLyrics")
                    .and_then(|v| v.as_str())
                    .map(|s| s.to_string());
                let plain = data
                    .get("plainLyrics")
                    .and_then(|v| v.as_str())
                    .unwrap_or("")
                    .to_string();
                if synced.is_some() || !plain.is_empty() {
                    return Ok(Some(LyricsResult {
                        synced_lyrics: synced,
                        plain_lyrics: plain,
                        source: "lrclib".to_string(),
                        provider: Some("LRCLIB".to_string()),
                    }));
                }
            }
        }
    }

    let search_url = format!(
        "https://lrclib.net/api/search?q={}+{}",
        urlencoding::encode(artist.trim()),
        urlencoding::encode(&clean_title)
    );
    if let Ok(resp) = client
        .get(&search_url)
        .header("User-Agent", "AppleMusicRust/1.0")
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(Value::Array(items)) = resp.json::<Value>().await {
                if let Some(found) = items
                    .iter()
                    .find(|it| it.get("syncedLyrics").and_then(|v| v.as_str()).is_some())
                    .or_else(|| items.first())
                {
                    let synced = found
                        .get("syncedLyrics")
                        .and_then(|v| v.as_str())
                        .map(|s| s.to_string());
                    let plain = found
                        .get("plainLyrics")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    if synced.is_some() || !plain.is_empty() {
                        return Ok(Some(LyricsResult {
                            synced_lyrics: synced,
                            plain_lyrics: plain,
                            source: "lrclib".to_string(),
                            provider: Some("LRCLIB".to_string()),
                        }));
                    }
                }
            }
        }
    }

    Ok(None)
}

const CHROME_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async fn fetch_genius_text(
    client: &reqwest::Client,
    url: &str,
    accept: &str,
) -> Option<String> {
    if let Ok(resp) = client
        .get(url)
        .header("User-Agent", CHROME_UA)
        .header("Accept", accept)
        .header("Accept-Language", "en-US,en;q=0.9")
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(text) = resp.text().await {
                if !text.is_empty() {
                    return Some(text);
                }
            }
        }
    }

    // Standard Windows curl.exe fallback when rustls TLS signature gets 403
    let mut cmd = tokio::process::Command::new("curl");
    cmd.args([
        "-sL",
        "--max-time",
        "10",
        "-A",
        CHROME_UA,
        "-H",
        &format!("Accept: {}", accept),
        "-H",
        "Accept-Language: en-US,en;q=0.9",
        url,
    ]);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    if let Ok(out) = cmd.output().await {
        if out.status.success() {
            let text = String::from_utf8_lossy(&out.stdout).to_string();
            if !text.is_empty() {
                return Some(text);
            }
        }
    }
    None
}

fn strip_brackets_and_tags(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut paren_depth = 0usize;
    let mut bracket_depth = 0usize;
    let mut star_open = false;

    for ch in raw.chars() {
        match ch {
            '(' => paren_depth += 1,
            ')' if paren_depth > 0 => paren_depth -= 1,
            '[' => bracket_depth += 1,
            ']' if bracket_depth > 0 => bracket_depth -= 1,
            '*' => star_open = !star_open,
            _ if paren_depth == 0 && bracket_depth == 0 && !star_open => {
                out.push(if ch == '_' { ' ' } else { ch });
            }
            _ => {}
        }
    }

    let lowered = out.to_lowercase();
    let trimmed = if let Some(idx) = lowered.find(" ft.") {
        &out[..idx]
    } else if let Some(idx) = lowered.find(" feat.") {
        &out[..idx]
    } else if let Some(idx) = lowered.find(" ft ") {
        &out[..idx]
    } else {
        out.as_str()
    };

    trimmed
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn clean_lyrics_query(artist: &str, title: &str) -> (String, String) {
    let clean_title = strip_brackets_and_tags(title);
    let clean_title = if clean_title.is_empty() {
        title.replace('_', " ").split_whitespace().collect::<Vec<_>>().join(" ")
    } else {
        clean_title
    };

    let primary_artist = artist
        .split(',')
        .next()
        .unwrap_or(artist)
        .trim();
    let clean_artist = if primary_artist.eq_ignore_ascii_case("unknown artist")
        || primary_artist.eq_ignore_ascii_case("various artists")
    {
        String::new()
    } else {
        strip_brackets_and_tags(primary_artist)
    };

    (clean_artist, clean_title)
}

fn decode_html_entities(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp..];
        if let Some(semi) = after[..after.len().min(12)].find(';') {
            let entity = &after[1..semi];
            let decoded_char = match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" | "#39" | "#x27" | "#X27" => Some('\''),
                "nbsp" => Some(' '),
                s if s.starts_with("#x") || s.starts_with("#X") => {
                    u32::from_str_radix(&s[2..], 16).ok().and_then(char::from_u32)
                }
                s if s.starts_with('#') => s[1..].parse::<u32>().ok().and_then(char::from_u32),
                _ => None,
            };
            if let Some(ch) = decoded_char {
                out.push(ch);
                rest = &after[semi + 1..];
                continue;
            }
        }
        out.push('&');
        rest = &rest[amp + 1..];
    }
    out.push_str(rest);
    out
}

pub fn parse_genius_lyrics_html(html: &str) -> Option<String> {
    let mut sections: Vec<String> = Vec::new();
    let mut search_from = 0usize;

    while let Some(rel) = html[search_from..].find("data-lyrics-container=\"true\"") {
        let attr_idx = search_from + rel;
        let open_div_start = match html[..attr_idx].rfind("<div") {
            Some(pos) => pos,
            None => {
                search_from = attr_idx + 20;
                continue;
            }
        };
        let open_tag_end = match html[open_div_start..].find('>') {
            Some(pos) => open_div_start + pos + 1,
            None => break,
        };

        let mut i = open_tag_end;
        let mut div_depth = 1usize;
        let mut exclude_div_depth: Option<usize> = None;
        let mut ignore_tag: Option<&'static str> = None;
        let mut buf = String::new();

        while i < html.len() && div_depth > 0 {
            if let Some(rel_lt) = html[i..].find('<') {
                let text_chunk = &html[i..i + rel_lt];
                if exclude_div_depth.is_none() && ignore_tag.is_none() && !text_chunk.is_empty() {
                    buf.push_str(&decode_html_entities(text_chunk));
                }
                let tag_start = i + rel_lt;
                let tag_end_rel = match html[tag_start..].find('>') {
                    Some(p) => p,
                    None => break,
                };
                let raw_tag = &html[tag_start + 1..tag_start + tag_end_rel];
                let tag_lower = raw_tag.trim().to_ascii_lowercase();
                i = tag_start + tag_end_rel + 1;

                if let Some(ign) = ignore_tag {
                    if tag_lower.starts_with('/') && tag_lower[1..].trim_start().starts_with(ign) {
                        ignore_tag = None;
                    }
                    continue;
                }

                if tag_lower.starts_with("script") && !tag_lower.ends_with('/') {
                    ignore_tag = Some("script");
                } else if tag_lower.starts_with("style") && !tag_lower.ends_with('/') {
                    ignore_tag = Some("style");
                } else if tag_lower.starts_with("svg") && !tag_lower.ends_with('/') {
                    ignore_tag = Some("svg");
                } else if tag_lower.starts_with("button") && !tag_lower.ends_with('/') {
                    ignore_tag = Some("button");
                } else if tag_lower.starts_with("div") && !tag_lower.ends_with('/') {
                    div_depth += 1;
                    if exclude_div_depth.is_none() && tag_lower.contains("data-exclude-from-selection") {
                        exclude_div_depth = Some(div_depth);
                    }
                } else if tag_lower.starts_with("/div") {
                    if exclude_div_depth == Some(div_depth) {
                        exclude_div_depth = None;
                    }
                    div_depth = div_depth.saturating_sub(1);
                    if div_depth > 0 && exclude_div_depth.is_none() && !buf.ends_with('\n') {
                        buf.push('\n');
                    }
                } else if exclude_div_depth.is_none() && (tag_lower.starts_with("br") || tag_lower.starts_with("/p")) {
                    buf.push('\n');
                }
            } else {
                let tail = &html[i..];
                if exclude_div_depth.is_none() && ignore_tag.is_none() {
                    buf.push_str(&decode_html_entities(tail));
                }
                break;
            }
        }

        let cleaned = buf.trim().to_string();
        if !cleaned.is_empty() {
            sections.push(cleaned);
        }
        search_from = i.max(attr_idx + 28);
    }

    if sections.is_empty() {
        return None;
    }

    let joined = sections.join("\n");
    let mut normalized_lines: Vec<String> = Vec::new();
    let mut empty_run = 0usize;
    for line in joined.lines() {
        let l = line.trim();
        if l.is_empty() {
            empty_run += 1;
            if empty_run <= 1 && !normalized_lines.is_empty() {
                normalized_lines.push(String::new());
            }
        } else {
            empty_run = 0;
            normalized_lines.push(l.to_string());
        }
    }
    let result = normalized_lines.join("\n").trim().to_string();
    if result.len() < 15 {
        None
    } else {
        Some(result)
    }
}

pub async fn get_genius_lyrics(
    client: &reqwest::Client,
    artist: &str,
    title: &str,
) -> Result<Option<LyricsResult>, String> {
    let (clean_artist, clean_title) = clean_lyrics_query(artist, title);
    if clean_title.is_empty() {
        return Ok(None);
    }

    let title_tokens: Vec<String> = tokenize_music_terms(&clean_title);
    let artist_tokens: Vec<String> = tokenize_music_terms(&clean_artist);
    let want_instrumental = clean_title.to_ascii_lowercase().contains("instrumental");

    let mut queries = Vec::new();
    if !clean_artist.is_empty() {
        queries.push(format!("{} {}", clean_artist, clean_title));
    }
    queries.push(clean_title.clone());

    let mut best_url: Option<(i32, String)> = None;

    for q in queries {
        let url = format!(
            "https://genius.com/api/search/multi?per_page=5&q={}",
            urlencoding::encode(&q)
        );
        let Some(raw_json) = fetch_genius_text(client, &url, "application/json").await else {
            continue;
        };
        let data: Value = match serde_json::from_str(&raw_json) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let Some(sections) = data.pointer("/response/sections").and_then(|v| v.as_array()) else {
            continue;
        };

        for sec in sections {
            let stype = sec.get("type").and_then(|v| v.as_str()).unwrap_or("");
            if stype != "top_hit" && stype != "song" {
                continue;
            }
            let Some(hits) = sec.get("hits").and_then(|v| v.as_array()) else {
                continue;
            };
            for hit in hits {
                let htype = hit.get("type").and_then(|v| v.as_str()).unwrap_or("");
                if htype != "song" {
                    continue;
                }
                let Some(res) = hit.get("result") else { continue };
                let Some(song_url) = res.get("url").and_then(|v| v.as_str()) else { continue };
                let hit_title = res.get("title").and_then(|v| v.as_str()).unwrap_or("");
                let hit_artist = res.get("artist_names").and_then(|v| v.as_str()).unwrap_or("");
                let is_inst = res.get("instrumental").and_then(|v| v.as_bool()).unwrap_or(false);
                if is_inst && !want_instrumental {
                    continue;
                }

                let hit_title_low = hit_title.to_ascii_lowercase();
                let hit_artist_low = hit_artist.to_ascii_lowercase();
                let title_matches = title_tokens
                    .iter()
                    .filter(|tok| hit_title_low.contains(tok.as_str()))
                    .count();
                if title_tokens.is_empty() || title_matches == 0 {
                    continue;
                }
                let artist_matches = artist_tokens
                    .iter()
                    .filter(|tok| hit_artist_low.contains(tok.as_str()) || hit_title_low.contains(tok.as_str()))
                    .count();
                if !artist_tokens.is_empty() && artist_matches == 0 {
                    continue;
                }

                let mut score = (title_matches as i32) * 35 + (artist_matches as i32) * 25;
                if hit_title_low == clean_title.to_ascii_lowercase() {
                    score += 40;
                }
                if !want_instrumental && (hit_title_low.contains("remix") || hit_title_low.contains("instrumental")) {
                    score -= 20;
                }
                if best_url.as_ref().map(|(s, _)| score > *s).unwrap_or(true) {
                    best_url = Some((score, song_url.to_string()));
                }
            }
        }

        if best_url.is_some() {
            break;
        }
    }

    let Some((_, song_url)) = best_url else {
        return Ok(None);
    };

    let Some(html) = fetch_genius_text(client, &song_url, "text/html,application/xhtml+xml").await else {
        return Ok(None);
    };

    if let Some(plain) = parse_genius_lyrics_html(&html) {
        return Ok(Some(LyricsResult {
            synced_lyrics: None,
            plain_lyrics: plain,
            source: "genius".to_string(),
            provider: Some("Genius".to_string()),
        }));
    }

    Ok(None)
}

fn parse_catalog_album_node(a: &Value) -> Option<CatalogAlbum> {
    let attr = a.get("attributes")?;
    Some(CatalogAlbum {
        id: a.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        title: attr.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
        artist: attr
            .get("artistName")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        cover: format_artwork(attr.pointer("/artwork/url").and_then(|v| v.as_str()), 500),
        track_count: attr.get("trackCount").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
        release_date: attr
            .get("releaseDate")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        added_at: None,
    })
}

fn parse_itunes_song_item(s: &Value) -> Option<Track> {
    let title = s.get("trackName").and_then(|v| v.as_str())?.to_string();
    let artist = s.get("artistName").and_then(|v| v.as_str()).unwrap_or("Unknown Artist").to_string();
    let album = s.get("collectionName").and_then(|v| v.as_str()).unwrap_or("Unknown Album").to_string();
    let id = s.get("trackId").and_then(|v| v.as_i64()).map(|n| n.to_string()).unwrap_or_default();
    let art = s.get("artworkUrl100").and_then(|v| v.as_str()).map(|u| u.replace("100x100bb", "600x600bb"));
    let preview = s.get("previewUrl").and_then(|v| v.as_str()).map(|u| u.to_string());
    let duration = s.get("trackTimeMillis").and_then(|v| v.as_u64()).map(|ms| ms / 1000).unwrap_or(180);
    let explicit = s.get("trackExplicitness").and_then(|v| v.as_str()).map(|e| e == "explicit").unwrap_or(false);
    let album_key = normalize_key(&artist, &album);
    let track_key = normalize_key(&artist, &title);

    Some(Track {
        id: format!("cat-{}", id),
        title,
        artist,
        album,
        duration,
        source_type: "catalog".to_string(),
        audio_path: None,
        preview_url: preview,
        artwork_path: None,
        artwork_url: art,
        remote_id: Some(id),
        explicit,
        track_number: s.get("trackNumber").and_then(|v| v.as_u64()).map(|n| n as u32),
        album_key,
        track_key,
        added_at: None,
    })
}

pub async fn get_album_detail(
    client: &reqwest::Client,
    album_id: Option<&str>,
    album_title: Option<&str>,
    artist_name: Option<&str>,
    storefront: &str,
    user_token: Option<&str>,
) -> Result<AlbumDetail, String> {
    let sf = if storefront.trim().is_empty() { "us" } else { storefront.trim() };
    let mut aid = album_id.unwrap_or("").trim().to_string();

    // Library albums (id starts with "l.")
    if aid.starts_with("l.") {
        if let Some(tok) = user_token {
            let url = format!(
                "https://amp-api.music.apple.com/v1/me/library/albums/{}?include=tracks,catalog",
                urlencoding::encode(&aid)
            );
            if let Ok(resp) = build_apple_request(client, &url, Some(tok)).send().await {
                if resp.status().is_success() {
                    if let Ok(data) = resp.json::<Value>().await {
                        if let Some(node) = data.pointer("/data/0") {
                            let attr = node.get("attributes").cloned().unwrap_or(Value::Null);
                            let catalog_id = node
                                .pointer("/relationships/catalog/data/0/id")
                                .and_then(|v| v.as_str())
                                .map(|s| s.to_string());
                            let raw_tracks = node
                                .pointer("/relationships/tracks/data")
                                .and_then(|v| v.as_array())
                                .cloned()
                                .unwrap_or_default();
                            let tracks: Vec<Track> = raw_tracks
                                .iter()
                                .filter_map(|s| parse_apple_track_node(s, "apple_library"))
                                .collect();
                            if !tracks.is_empty() {
                                return Ok(AlbumDetail {
                                    id: catalog_id.unwrap_or(aid),
                                    title: attr.get("name").and_then(|v| v.as_str()).unwrap_or(album_title.unwrap_or("")).to_string(),
                                    artist: attr.get("artistName").and_then(|v| v.as_str()).unwrap_or(artist_name.unwrap_or("")).to_string(),
                                    artist_id: None,
                                    cover: format_artwork(attr.pointer("/artwork/url").and_then(|v| v.as_str()), 600),
                                    release_date: attr.get("releaseDate").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                    tracks,
                                });
                            }
                            if let Some(cid) = catalog_id {
                                aid = cid;
                            }
                        }
                    }
                }
            }
        }
    }

    // If no numeric/catalog ID yet, resolve one from AMP or iTunes Search
    if aid.is_empty() || aid.starts_with("l.") {
        let q = format!("{} {}", artist_name.unwrap_or(""), album_title.unwrap_or("")).trim().to_string();
        if !q.is_empty() {
            let sr = search_catalog(client, &q, sf, user_token).await?;
            if let Some(found) = sr.albums.first() {
                aid = found.id.clone();
            }
        }
    }

    if !aid.is_empty() && !aid.starts_with("l.") {
        let url = format!(
            "https://amp-api.music.apple.com/v1/catalog/{}/albums/{}?include=tracks,artists",
            sf,
            urlencoding::encode(&aid)
        );
        if let Ok(resp) = build_apple_request(client, &url, user_token).send().await {
            if resp.status().is_success() {
                if let Ok(data) = resp.json::<Value>().await {
                    if let Some(node) = data.pointer("/data/0") {
                        let attr = node.get("attributes").cloned().unwrap_or(Value::Null);
                        let artist_id = node
                            .pointer("/relationships/artists/data/0/id")
                            .and_then(|v| v.as_str())
                            .map(|s| s.to_string());
                        let raw_tracks = node
                            .pointer("/relationships/tracks/data")
                            .and_then(|v| v.as_array())
                            .cloned()
                            .unwrap_or_default();
                        let tracks: Vec<Track> = raw_tracks
                            .iter()
                            .filter_map(|s| parse_apple_track_node(s, "catalog"))
                            .collect();
                        if !tracks.is_empty() {
                            return Ok(AlbumDetail {
                                id: aid,
                                title: attr.get("name").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                artist: attr.get("artistName").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                artist_id,
                                cover: format_artwork(attr.pointer("/artwork/url").and_then(|v| v.as_str()), 600),
                                release_date: attr.get("releaseDate").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                tracks,
                            });
                        }
                    }
                }
            }
        }

        // iTunes Lookup fallback by collectionId
        let lookup_url = format!(
            "https://itunes.apple.com/lookup?id={}&country={}&entity=song",
            urlencoding::encode(&aid),
            sf
        );
        if let Ok(resp) = client.get(&lookup_url).send().await {
            if let Ok(data) = resp.json::<Value>().await {
                if let Some(items) = data.get("results").and_then(|v| v.as_array()) {
                    let mut detail = AlbumDetail {
                        id: aid.clone(),
                        title: album_title.unwrap_or("").to_string(),
                        artist: artist_name.unwrap_or("").to_string(),
                        ..Default::default()
                    };
                    for it in items {
                        let kind = it.get("wrapperType").and_then(|v| v.as_str()).unwrap_or("");
                        if kind == "collection" {
                            detail.title = it.get("collectionName").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            detail.artist = it.get("artistName").and_then(|v| v.as_str()).unwrap_or("").to_string();
                            detail.artist_id = it.get("artistId").and_then(|v| v.as_i64()).map(|n| n.to_string());
                            detail.cover = it.get("artworkUrl100").and_then(|v| v.as_str()).unwrap_or("").replace("100x100bb", "600x600bb");
                            detail.release_date = it.get("releaseDate").and_then(|v| v.as_str()).unwrap_or("").chars().take(10).collect();
                        } else if kind == "track" {
                            if let Some(t) = parse_itunes_song_item(it) {
                                detail.tracks.push(t);
                            }
                        }
                    }
                    if !detail.tracks.is_empty() {
                        return Ok(detail);
                    }
                }
            }
        }
    }

    Err("Could not load tracklist for this album".to_string())
}

pub async fn get_artist_detail(
    client: &reqwest::Client,
    artist_id: Option<&str>,
    artist_name: Option<&str>,
    storefront: &str,
    user_token: Option<&str>,
) -> Result<ArtistDetail, String> {
    let sf = if storefront.trim().is_empty() { "us" } else { storefront.trim() };
    let mut id = artist_id.unwrap_or("").trim().to_string();
    let name_hint = artist_name.unwrap_or("").trim().to_string();

    if id.is_empty() && !name_hint.is_empty() {
        let sr = search_catalog(client, &name_hint, sf, user_token).await?;
        if let Some(found) = sr.artists.first() {
            id = found.id.clone();
        } else {
            let it_url = format!(
                "https://itunes.apple.com/search?term={}&country={}&entity=musicArtist&limit=1",
                urlencoding::encode(&name_hint),
                sf
            );
            if let Ok(resp) = client.get(&it_url).send().await {
                if let Ok(data) = resp.json::<Value>().await {
                    if let Some(aid) = data.pointer("/results/0/artistId").and_then(|v| v.as_i64()) {
                        id = aid.to_string();
                    }
                }
            }
        }
    }

    if !id.is_empty() {
        let url = format!(
            "https://amp-api.music.apple.com/v1/catalog/{}/artists/{}?views=top-songs,full-albums",
            sf,
            urlencoding::encode(&id)
        );
        if let Ok(resp) = build_apple_request(client, &url, user_token).send().await {
            if resp.status().is_success() {
                if let Ok(data) = resp.json::<Value>().await {
                    if let Some(node) = data.pointer("/data/0") {
                        let attr = node.get("attributes").cloned().unwrap_or(Value::Null);
                        let resolved_name = attr
                            .get("name")
                            .and_then(|v| v.as_str())
                            .unwrap_or(&name_hint)
                            .to_string();
                        let genre = attr
                            .pointer("/genreNames/0")
                            .and_then(|v| v.as_str())
                            .unwrap_or("Music")
                            .to_string();
                        let cover = format_artwork(attr.pointer("/artwork/url").and_then(|v| v.as_str()), 600);

                        let mut top_songs: Vec<Track> = node
                            .pointer("/views/top-songs/data")
                            .and_then(|v| v.as_array())
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(|s| parse_apple_track_node(s, "catalog"))
                                    .collect()
                            })
                            .unwrap_or_default();

                        let mut albums: Vec<CatalogAlbum> = node
                            .pointer("/views/full-albums/data")
                            .and_then(|v| v.as_array())
                            .map(|arr| arr.iter().filter_map(parse_catalog_album_node).collect())
                            .unwrap_or_default();

                        if albums.is_empty() {
                            let al_url = format!(
                                "https://amp-api.music.apple.com/v1/catalog/{}/artists/{}/albums?limit=25",
                                sf,
                                urlencoding::encode(&id)
                            );
                            if let Ok(ar) = build_apple_request(client, &al_url, user_token).send().await {
                                if let Ok(ad) = ar.json::<Value>().await {
                                    if let Some(arr) = ad.get("data").and_then(|v| v.as_array()) {
                                        albums = arr.iter().filter_map(parse_catalog_album_node).collect();
                                    }
                                }
                            }
                        }

                        if top_songs.is_empty() && !resolved_name.is_empty() {
                            if let Ok(sr) = search_catalog(client, &resolved_name, sf, user_token).await {
                                top_songs = sr.songs;
                                if albums.is_empty() {
                                    albums = sr.albums;
                                }
                            }
                        }

                        return Ok(ArtistDetail {
                            id,
                            name: resolved_name,
                            genre,
                            cover,
                            top_songs,
                            albums,
                        });
                    }
                }
            }
        }

        // iTunes Lookup fallback for artist + albums + top songs
        let songs_url = format!("https://itunes.apple.com/lookup?id={}&country={}&entity=song&limit=20", urlencoding::encode(&id), sf);
        let albums_url = format!("https://itunes.apple.com/lookup?id={}&country={}&entity=album&limit=25", urlencoding::encode(&id), sf);
        let (sr, ar) = tokio::join!(client.get(&songs_url).send(), client.get(&albums_url).send());
        let mut detail = ArtistDetail {
            id: id.clone(),
            name: name_hint.clone(),
            genre: "Music".to_string(),
            ..Default::default()
        };
        if let Ok(r) = sr {
            if let Ok(d) = r.json::<Value>().await {
                if let Some(arr) = d.get("results").and_then(|v| v.as_array()) {
                    for it in arr {
                        let wt = it.get("wrapperType").and_then(|v| v.as_str()).unwrap_or("");
                        if wt == "artist" {
                            detail.name = it.get("artistName").and_then(|v| v.as_str()).unwrap_or(&detail.name).to_string();
                            detail.genre = it.get("primaryGenreName").and_then(|v| v.as_str()).unwrap_or("Music").to_string();
                        } else if wt == "track" {
                            if let Some(t) = parse_itunes_song_item(it) {
                                detail.top_songs.push(t);
                            }
                        }
                    }
                }
            }
        }
        if let Ok(r) = ar {
            if let Ok(d) = r.json::<Value>().await {
                if let Some(arr) = d.get("results").and_then(|v| v.as_array()) {
                    for it in arr {
                        if it.get("wrapperType").and_then(|v| v.as_str()) == Some("collection") {
                            detail.albums.push(CatalogAlbum {
                                id: it.get("collectionId").and_then(|v| v.as_i64()).map(|n| n.to_string()).unwrap_or_default(),
                                title: it.get("collectionName").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                                artist: it.get("artistName").and_then(|v| v.as_str()).unwrap_or(&detail.name).to_string(),
                                cover: it.get("artworkUrl100").and_then(|v| v.as_str()).unwrap_or("").replace("100x100bb", "500x500bb"),
                                track_count: it.get("trackCount").and_then(|v| v.as_u64()).unwrap_or(0) as u32,
                                release_date: it.get("releaseDate").and_then(|v| v.as_str()).unwrap_or("").chars().take(10).collect(),
                                added_at: None,
                            });
                        }
                    }
                }
            }
        }
        if !detail.top_songs.is_empty() || !detail.albums.is_empty() {
            if detail.cover.is_empty() {
                detail.cover = detail.albums.first().map(|a| a.cover.clone()).unwrap_or_default();
            }
            return Ok(detail);
        }
    }

    if !name_hint.is_empty() {
        if let Ok(sr) = search_catalog(client, &name_hint, sf, user_token).await {
            return Ok(ArtistDetail {
                id,
                name: name_hint,
                genre: "Music".to_string(),
                cover: sr.artists.first().map(|a| a.cover.clone()).or_else(|| sr.albums.first().map(|a| a.cover.clone())).unwrap_or_default(),
                top_songs: sr.songs,
                albums: sr.albums,
            });
        }
    }

    Err("Could not load artist page".to_string())
}

pub async fn get_catalog_track_metadata(
    client: &reqwest::Client,
    track: &Track,
    storefront: &str,
    user_token: Option<&str>,
) -> TrackMetadata {
    let sf = if storefront.trim().is_empty() { "us" } else { storefront.trim() };
    let is_cloud = track.source_type == "cloud_upload" || track.id.starts_with("am-i.");
    let mut meta = TrackMetadata {
        title: track.title.clone(),
        artist: track.artist.clone(),
        album: track.album.clone(),
        track_number: track.track_number,
        kind: if is_cloud {
            "iCloud Music Library Upload".to_string()
        } else {
            "Apple Music AAC / Stream".to_string()
        },
        codec: Some(if is_cloud { "Cloud Uploaded Audio".to_string() } else { "Apple Music AAC (256 kbps / Lossless)".to_string() }),
        remote_id: track.remote_id.clone(),
        duration: track.duration,
        explicit: track.explicit,
        artwork_url: track.artwork_url.clone(),
        ..Default::default()
    };

    let mut fetched = false;
    if let Some(cid) = track.remote_id.as_deref().filter(|s| !s.is_empty() && !s.starts_with("i.") && !s.starts_with("l.")) {
        let url = format!(
            "https://amp-api.music.apple.com/v1/catalog/{}/songs/{}",
            sf,
            urlencoding::encode(cid)
        );
        if let Ok(resp) = build_apple_request(client, &url, user_token).send().await {
            if resp.status().is_success() {
                if let Ok(data) = resp.json::<Value>().await {
                    if let Some(attr) = data.pointer("/data/0/attributes") {
                        meta.genre = attr.pointer("/genreNames/0").and_then(|v| v.as_str()).map(|s| s.to_string());
                        meta.release_date = attr.get("releaseDate").and_then(|v| v.as_str()).map(|s| s.to_string());
                        meta.composer = attr.get("composerName").and_then(|v| v.as_str()).map(|s| s.to_string());
                        meta.isrc = attr.get("isrc").and_then(|v| v.as_str()).map(|s| s.to_string());
                        meta.disc_number = attr.get("discNumber").and_then(|v| v.as_u64()).map(|n| n as u32);
                        if meta.track_number.is_none() {
                            meta.track_number = attr.get("trackNumber").and_then(|v| v.as_u64()).map(|n| n as u32);
                        }
                        fetched = true;
                    }
                }
            }
        }
    }

    if !fetched {
        let lib_id = track.id.strip_prefix("am-").unwrap_or(&track.id);
        if lib_id.starts_with("i.") {
            if let Some(tok) = user_token {
                let url = format!(
                    "https://amp-api.music.apple.com/v1/me/library/songs/{}",
                    urlencoding::encode(lib_id)
                );
                if let Ok(resp) = build_apple_request(client, &url, Some(tok)).send().await {
                    if resp.status().is_success() {
                        if let Ok(data) = resp.json::<Value>().await {
                            if let Some(attr) = data.pointer("/data/0/attributes") {
                                meta.genre = attr.pointer("/genreNames/0").and_then(|v| v.as_str()).map(|s| s.to_string());
                                meta.release_date = attr.get("releaseDate").and_then(|v| v.as_str()).map(|s| s.to_string());
                                meta.disc_number = attr.get("discNumber").and_then(|v| v.as_u64()).map(|n| n as u32);
                                if meta.track_number.is_none() {
                                    meta.track_number = attr.get("trackNumber").and_then(|v| v.as_u64()).map(|n| n as u32);
                                }
                                fetched = true;
                            }
                        }
                    }
                }
            }
        }
    }

    if !fetched && !is_cloud {
        let q = format!("{} {}", track.artist, track.title);
        let url = format!(
            "https://itunes.apple.com/search?term={}&country={}&entity=song&limit=1",
            urlencoding::encode(&q),
            sf
        );
        if let Ok(resp) = client.get(&url).send().await {
            if let Ok(data) = resp.json::<Value>().await {
                if let Some(it) = data.pointer("/results/0") {
                    meta.genre = it.get("primaryGenreName").and_then(|v| v.as_str()).map(|s| s.to_string());
                    meta.release_date = it.get("releaseDate").and_then(|v| v.as_str()).map(|s| s.chars().take(10).collect());
                    meta.disc_number = it.get("discNumber").and_then(|v| v.as_u64()).map(|n| n as u32);
                    if meta.track_number.is_none() {
                        meta.track_number = it.get("trackNumber").and_then(|v| v.as_u64()).map(|n| n as u32);
                    }
                }
            }
        }
    }

    meta
}

fn slugify_tenor_query(raw: &str) -> String {
    let mut out = String::new();
    let mut prev_dash = false;
    for c in raw.trim().to_lowercase().chars() {
        if c.is_alphanumeric() {
            out.push(c);
            prev_dash = false;
        } else if !out.is_empty() && !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    out.trim_matches('-').to_string()
}

fn tokenize_music_terms(raw: &str) -> Vec<String> {
    const STOP: &[&str] = &[
        "the", "and", "with", "feat", "ft", "single", "ep", "album", "deluxe", "edition",
        "version", "remastered", "unknown", "side", "bonus", "track", "music", "gif", "gifs",
        "cover", "animated",
    ];
    let mut tokens = Vec::new();
    let mut cur = String::new();
    for c in raw.to_lowercase().chars() {
        if c.is_alphanumeric() {
            cur.push(c);
        } else if !cur.is_empty() {
            if cur.chars().count() >= 2 && !STOP.contains(&cur.as_str()) && !tokens.contains(&cur) {
                tokens.push(cur.clone());
            }
            cur.clear();
        }
    }
    if cur.chars().count() >= 2 && !STOP.contains(&cur.as_str()) && !tokens.contains(&cur) {
        tokens.push(cur);
    }
    tokens
}

fn extract_tenor_store_cache(html: &str) -> Option<Value> {
    let marker = "id=\"store-cache\"";
    let start_attr = html.find(marker)?;
    let after_tag = &html[start_attr..];
    let open_end = after_tag.find('>')? + 1;
    let body = &after_tag[open_end..];
    let close_idx = body.find("</script>")?;
    let json_str = body[..close_idx].trim();
    serde_json::from_str::<Value>(json_str).ok()
}

fn score_tenor_item(
    searchable: &str,
    match_tokens: &[String],
    w: u32,
    h: u32,
    has_mp4: bool,
) -> (i32, usize) {
    let mut score: i32 = 0;
    let mut matched = 0usize;
    for tok in match_tokens {
        if searchable.contains(tok.as_str()) {
            score += 45;
            matched += 1;
        }
    }
    for bonus in ["album", "cover", "vinyl", "music", "aesthetic", "visual", "loop"] {
        if searchable.contains(bonus) {
            score += 12;
        }
    }
    if w > 0 && h > 0 {
        let ratio = w as f32 / h as f32;
        if (0.80..=1.25).contains(&ratio) {
            score += 24;
        } else if (0.62..=1.60).contains(&ratio) {
            score += 8;
        } else {
            score -= 20;
        }
        if w >= 320 && h >= 320 {
            score += 6;
        }
    }
    if has_mp4 {
        score += 4;
    }
    (score, matched)
}

async fn fetch_tenor_candidates(
    client: &reqwest::Client,
    query: &str,
    match_tokens: &[String],
    limit: usize,
) -> Result<(Vec<(TenorGifItem, usize)>, bool), String> {
    let slug = slugify_tenor_query(query);
    if slug.is_empty() {
        return Ok((Vec::new(), false));
    }

    let url = format!("https://tenor.com/search/{}-gifs", slug);
    let resp = client
        .get(&url)
        .header(
            "User-Agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
        )
        .header("Accept", "text/html,application/xhtml+xml")
        .header("Accept-Language", "en-US,en;q=0.9")
        .send()
        .await
        .map_err(|e| format!("Tenor request failed: {}", e))?;

    if !resp.status().is_success() {
        return Err(format!("Tenor returned HTTP {}", resp.status()));
    }

    let html = resp
        .text()
        .await
        .map_err(|e| format!("Tenor response read failed: {}", e))?;
    let json = match extract_tenor_store_cache(&html) {
        Some(v) => v,
        None => return Ok((Vec::new(), false)),
    };

    let search_map = match json.pointer("/universal/search").and_then(|v| v.as_object()) {
        Some(m) => m,
        None => return Ok((Vec::new(), false)),
    };

    let mut raw_results: Option<&Vec<Value>> = None;
    for entry in search_map.values() {
        if let Some(arr) = entry.get("results").and_then(|v| v.as_array()) {
            if !arr.is_empty() {
                raw_results = Some(arr);
                break;
            }
        }
    }

    let results = match raw_results {
        Some(arr) => arr,
        None => return Ok((Vec::new(), false)),
    };

    let mut items = Vec::new();
    for entry in results {
        let id = entry
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if id.is_empty() {
            continue;
        }
        let formats = match entry.get("media_formats") {
            Some(f) => f,
            None => continue,
        };
        let gif_url = formats
            .pointer("/gif/url")
            .or_else(|| formats.pointer("/mediumgif/url"))
            .or_else(|| formats.pointer("/tinygif/url"))
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        if gif_url.is_empty() {
            continue;
        }
        let preview_url = formats
            .pointer("/tinygif/url")
            .or_else(|| formats.pointer("/mediumgif/url"))
            .and_then(|v| v.as_str())
            .unwrap_or(&gif_url)
            .to_string();
        let mp4_url = formats
            .pointer("/mp4/url")
            .or_else(|| formats.pointer("/tinymp4/url"))
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());

        let dims_node = formats
            .pointer("/mp4/dims")
            .or_else(|| formats.pointer("/gif/dims"))
            .or_else(|| formats.pointer("/tinygif/dims"))
            .and_then(|v| v.as_array());
        let width = dims_node
            .and_then(|d| d.first())
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as u32;
        let height = dims_node
            .and_then(|d| d.get(1))
            .and_then(|v| v.as_u64())
            .unwrap_or(0) as u32;

        let desc = entry
            .get("content_description")
            .and_then(|v| v.as_str())
            .filter(|s| !s.trim().is_empty())
            .or_else(|| {
                entry
                    .get("title")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.trim().is_empty())
            })
            .unwrap_or("");
        let item_url = entry.get("itemurl").and_then(|v| v.as_str()).unwrap_or("");
        let tags_joined = entry
            .get("tags")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|t| t.as_str())
                    .collect::<Vec<_>>()
                    .join(" ")
            })
            .unwrap_or_default();

        let searchable = format!("{} {} {} {}", desc, gif_url, item_url, tags_joined).to_lowercase();
        let (score, matched_tokens) =
            score_tenor_item(&searchable, match_tokens, width, height, mp4_url.is_some());

        let clean_title = if !desc.trim().is_empty() {
            desc.trim().to_string()
        } else {
            gif_url
                .rsplit('/')
                .next()
                .unwrap_or("Tenor GIF")
                .split('.')
                .next()
                .unwrap_or("Tenor GIF")
                .replace('-', " ")
        };

        items.push((
            TenorGifItem {
                id,
                title: clean_title,
                gif_url,
                preview_url,
                mp4_url,
                width,
                height,
                score,
            },
            matched_tokens,
        ));
    }

    items.sort_by(|a, b| b.0.score.cmp(&a.0.score));
    items.truncate(limit.clamp(1, 36));
    Ok((items, true))
}

pub async fn search_tenor_gifs(
    client: &reqwest::Client,
    query: &str,
    limit: usize,
) -> Result<Vec<TenorGifItem>, String> {
    let tokens = tokenize_music_terms(query);
    let (items, _) = fetch_tenor_candidates(client, query, &tokens, limit).await?;
    Ok(items.into_iter().map(|(item, _)| item).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_slugify_and_tokenize_tenor_terms() {
        assert_eq!(slugify_tenor_query("WASTELAND - Brent Faiyaz (Deluxe)"), "wasteland-brent-faiyaz-deluxe");
        let tokens = tokenize_music_terms("WASTELAND - Brent Faiyaz (Deluxe Edition)");
        assert_eq!(tokens, vec!["wasteland", "brent", "faiyaz"]);
    }

    #[test]
    fn test_extract_tenor_store_cache_and_score() {
        let html = r#"<html><head><script id="store-cache" type="application/json">{"universal":{"search":{"k":{"results":[{"id":"1"}]}}}}</script></head></html>"#;
        let parsed = extract_tenor_store_cache(html).expect("store-cache json");
        assert_eq!(parsed.pointer("/universal/search/k/results/0/id").and_then(|v| v.as_str()), Some("1"));

        let tokens = vec!["wasteland".to_string(), "brent".to_string()];
        let (sq_score, sq_matches) = score_tenor_item("brent faiyaz wasteland album cover", &tokens, 498, 498, true);
        let (wide_score, wide_matches) = score_tenor_item("random meme", &tokens, 640, 200, false);
        assert_eq!(sq_matches, 2);
        assert_eq!(wide_matches, 0);
        assert!(sq_score > wide_score + 80);
    }

    #[test]
    fn test_parse_iso8601_unix() {
        assert_eq!(parse_iso8601_unix("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(parse_iso8601_unix("2026-12-27T11:51:00Z"), Some(1798372260));
        assert_eq!(parse_iso8601_unix("bad-date"), None);
    }

    #[test]
    fn test_clean_lyrics_query_and_genius_html_parser() {
        let (a, t) = clean_lyrics_query(
            "A$AP Nast, Playboi Carti",
            "London_Town (feat. Playboi Carti) *prod by*",
        );
        assert_eq!(a, "A$AP Nast");
        assert_eq!(t, "London Town");

        let html = r#"
        <html><body>
        <div data-lyrics-container="true" class="Lyrics__Container">
          <div data-exclude-from-selection="true" class="LyricsHeader">
            <button>7 Contributors</button>Act A Foolie Lyrics
          </div>[Intro]<br/>Yeah, yeah<br/>We gon&#x27; act a foolie &amp; more<br/>
        </div>
        <div data-lyrics-container="true" class="Lyrics__Container">[Chorus]<br/>Hold up</div>
        </body></html>"#;
        let parsed = parse_genius_lyrics_html(html).expect("parsed lyrics");
        assert!(parsed.contains("[Intro]\nYeah, yeah\nWe gon' act a foolie & more"));
        assert!(parsed.contains("[Chorus]\nHold up"));
        assert!(!parsed.contains("7 Contributors"));
    }

    #[tokio::test]
    #[ignore]
    async fn test_live_genius_lookup() {
        let client = reqwest::Client::new();
        let res = get_genius_lyrics(&client, "Playboi Carti", "Act A Foolie")
            .await
            .expect("no error")
            .expect("found lyrics");
        println!("SOURCE={} LEN={}", res.source, res.plain_lyrics.len());
        assert!(res.plain_lyrics.to_ascii_lowercase().contains("foolie"));
    }
}
