# Apple Music — Rust Edition (iTunes 4 + Modern Glass)

A fast Windows desktop Apple Music client built in **Rust + Tauri v2**, combining an authentic **Classic iTunes 4** brushed-metal interface (with real extracted iTunes 4.1 sprites & icons) and a modern translucent glass theme, first-class **Animated Covers**, the **OG iTunes 4 Visualizer**, and local **AI Synced Lyrics**.

---

## Download (Windows 10/11 x64)

Grab the latest pre-built executable or zip archive from the **[Releases](https://github.com/lucaciu1/apple-music-rust/releases)** page:
1. Download `apple-music-rust-v0.1.0-windows-x64.zip` (or standalone `apple-music-rust.exe`) from the latest release.
2. Extract and run `apple-music-rust.exe` *(uses Microsoft Edge WebView2 built into Windows 10/11)*.

*(Optional for local AI Lyrics generation: install `ffmpeg` on `PATH` and Python 3 with `openvino-genai`, `huggingface_hub`, and `numpy`.)*

---

## Features

- **1:1 Classic iTunes 4 Theme + Dark Mode & Modern Glass** — Switch between classic brushed metal & olive LCD (with Win32 controls, Aqua selection bars, Mini Player `Ctrl+M`, and custom iTunes-style right-click menu) or Modern glassmorphism.
- **Animated Covers Studio** — Attach local `.mp4`/`.webm`/`.gif`/`.apng` loops, official Apple Music HLS Motion Artwork (`.m3u8`), manual Tenor GIF picks, or 60fps Web Audio FFT shaders (`Liquid Pulse`, `Vinyl Spin`, `Aurora Mesh`, `Chromatic Bloom`, `Ken Burns 3D`).
- **Classic OG iTunes 4 Visualizer (`Ctrl+T`)** — Toggle the G-Force-inspired optical feedback visualizer in-window from the bottom-right flower button or Fullscreen **Visualizer** tab (`M` mode, `C` colors, `I` track card, `F` fullscreen, `S/M/L` quality) with the classic centered Apple silhouette.
- **Full Apple Music Web + Local & Cloud Unreleased Library** — Drag-and-drop audio uploads (`.mp3`, `.m4a`, `.flac`, `.wav`, `.ogg`, `.aac`, `.opus`, `.aiff`), Replay Web full-track playback (`music.apple.com`), dated **Recently Added**, Artist/Album drill-downs, and Discord Rich Presence.
- **Synced & AI Lyrics** — Instant embedded/LRCLIB synced lyrics, manual **Paste Lyrics** + `Helvetica Neue` classic fullscreen lyrics view, and a persistent warm OpenVINO Whisper daemon with chunk streaming for local lyrics generation & forced alignment.

---

## How to Get Your Apple Music Token

### Method 1: 1-Click Sign In (Recommended)
1. Open the app and click **Sign In** in the top bar.
2. Click **1-Click Sign In via Apple Music Web**.
3. Log in with your Apple Account in the window that opens — the app captures your `music-user-token` automatically and unlocks your library & playlists.

*(For full non-uploaded Apple Music catalog tracks to count toward Replay minutes, also connect **♫ Replay Web** in the bottom statusbar once if prompted.)*

### Method 2: Browser Console Extractor (`music.apple.com`)
If you prefer grabbing your token from Chrome/Edge/Brave:
1. Open **[https://music.apple.com](https://music.apple.com)** and make sure you are signed in.
2. Open DevTools Console (**`F12`** -> **Console**). *(If your browser blocks pasting, type `allow pasting` and press Enter first.)*
3. Paste and run:

```js
(async () => {
  let token = window.MusicKit?.getInstance?.()?.musicUserToken || "";
  if (!token) {
    for (const store of [localStorage, sessionStorage]) {
      for (const k of Object.keys(store)) {
        const v = store.getItem(k) || "";
        if (v.includes("music-user-token") || k.toLowerCase().includes("musickit")) {
          const m = v.match(/0\.[A-Za-z0-9+/=_-]{40,}/);
          if (m) { token = m[0]; break; }
        }
      }
      if (token) break;
    }
  }
  if (!token) {
    console.warn("Token not in MusicKit/storage — use Method 3 (Network tab -> media-user-token header).");
    return;
  }
  try { await navigator.clipboard.writeText(token); console.log("Copied Apple Music token to clipboard!"); }
  catch { console.log("Copy this token manually:\n" + token); }
})();
```

4. Back in **Apple Music Rust**, click **Sign In**, paste the token (`0.A...`), and click **Verify & Sign In**.

### Method 3: DevTools Network Header (Fallback)
1. On **[https://music.apple.com](https://music.apple.com)**, open **F12 -> Network**.
2. Filter requests by `amp-api.music.apple.com` and play or click any song/library tab.
3. Select a request -> **Headers** -> **Request Headers** -> copy the **`media-user-token`** value (`0.A...`).
4. Paste it into the app's **Sign In** dialog and click **Verify & Sign In**.

---

## Building from Source

```powershell
cd src-tauri
cargo run --release
```

---

## Credits

- Created by **[lucaciu](https://github.com/lucaciu1)**
- Co-engineered with **[Antigravity](https://deepmind.google/)** (Google DeepMind agentic AI assistant) — Rust/Tauri architecture, OG iTunes 4.1 asset extraction & 1:1 UI styling, classic Visualizer engine, WebView MusicKit bridge, Discord RPC, and OpenVINO AI Lyrics pipeline.
