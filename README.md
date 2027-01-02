# RustTunes — Unofficial Apple Music Client (iTunes 4 + Modern Glass)

A fast, unofficial cross-platform desktop client for Apple Music built in **Rust + Tauri v2**, featuring an authentic **Classic iTunes 4** brushed-metal homage UI, a modern translucent Liquid Glass theme, **12 Classic WMP Skins** with real extracted knobs, first-class **Animated Covers**, the **OG Visualizer (`Ctrl+T`)**, **AutoMix**, **Genius + LRCLIB Lyrics**, and local **OpenVINO AI Synced Lyrics**.

> **Disclaimer**: Unofficial, non-commercial open-source desktop client created for personal use, UI preservation, and educational exploration. Not affiliated with or endorsed by Apple Inc. No copyrighted music, DRM bypasses, or credentials are distributed; streaming requires your own active Apple Music account. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

---

## Screenshots

| Classic iTunes 4 (Light Mode) | Anodized Dark Mode |
| :---: | :---: |
| ![Classic iTunes 4 Light Mode](screenshots/itunes4-light.png) | ![Classic iTunes 4 Dark Mode](screenshots/itunes4-dark.png) |

| OG iTunes 4 Visualizer (`Ctrl+T`) | Fullscreen Genius + AI Lyrics |
| :---: | :---: |
| ![OG iTunes 4 Visualizer](screenshots/itunes4-visualizer.png) | ![Fullscreen Genius and AI Lyrics](screenshots/itunes4-lyrics.png) |

---

## Download (Windows & macOS)

Grab the latest pre-built binaries from the **[Releases](https://github.com/lucaciu1/rusttunes/releases)** page:
- **Windows 10/11 (x64)**: Download `rusttunes-windows-x64.zip` (or standalone `rusttunes.exe`) — uses WebView2 built into Windows.
- **macOS (Apple Silicon M1–M4 & Intel Universal)**: Download the `.dmg` from Releases (built via GitHub Actions), drag **RustTunes.app** to Applications, and if macOS flags an unsigned developer binary run `xattr -cr "/Applications/RustTunes.app"` once.

*(Optional dependencies: `ffmpeg` for audio conversion/AI lyrics decoding, and Python 3 with `openvino-genai`, `huggingface_hub`, and `numpy` for local AI lyrics sync — on macOS `brew install ffmpeg` + `pip3 install openvino-genai huggingface_hub numpy`.)*

---

## Features

- **1:1 Classic iTunes 4 Theme + Dark Mode & Modern Glass** — Switch between classic brushed metal & olive LCD (with Win32 controls, Aqua selection bars, Mini Player `Ctrl+M`, and custom iTunes-style right-click menu) or Modern glassmorphism.
- **Animated Covers Studio** — Attach local `.mp4`/`.webm`/`.gif`/`.apng` loops, official Apple Music HLS Motion Artwork (`.m3u8`), manual Tenor GIF picks, or 60fps Web Audio FFT shaders (`Liquid Pulse`, `Vinyl Spin`, `Aurora Mesh`, `Chromatic Bloom`, `Ken Burns 3D`).
- **Classic OG iTunes 4 Visualizer (`Ctrl+T`)** — Toggle the G-Force-inspired optical feedback visualizer in-window from the bottom-right flower button or Fullscreen **Visualizer** tab (`M` mode, `C` colors, `I` track card, `F` fullscreen, `S/M/L` quality) with the classic centered Apple silhouette.
- **Full Apple Music Web + Local & Cloud Unreleased Library** — Drag-and-drop audio uploads (`.mp3`, `.m4a`, `.flac`, `.wav`, `.ogg`, `.aac`, `.opus`, `.aiff`), Replay Web full-track playback (`music.apple.com`), dated **Recently Added**, Artist/Album drill-downs, and Discord Rich Presence.
- **Synced, Genius & AI Lyrics** — Embedded lyrics, LRCLIB synced/plain lyrics, automatic **Genius lyrics lookup** (works great on unreleased/cloud tracks), manual **Paste Lyrics** + `Helvetica Neue` classic fullscreen view, and a persistent warm OpenVINO Whisper daemon with chunk streaming for local transcription & forced alignment.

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

4. Back in **RustTunes**, click **Sign In**, paste the token (`0.A...`), and click **Verify & Sign In**.

### Method 3: DevTools Network Header (Fallback)
1. On **[https://music.apple.com](https://music.apple.com)**, open **F12 -> Network**.
2. Filter requests by `amp-api.music.apple.com` and play or click any song/library tab.
3. Select a request -> **Headers** -> **Request Headers** -> copy the **`media-user-token`** value (`0.A...`).
4. Paste it into the app's **Sign In** dialog and click **Verify & Sign In**.

---

## Building from Source (Windows & macOS)

```powershell
# Windows
cd src-tauri
cargo run --release
```

```bash
# macOS (Universal .app / .dmg)
cd src-tauri
cargo install tauri-cli --version "^2" --locked
cargo tauri build --target universal-apple-darwin --bundles app,dmg --config '{"bundle":{"active":true}}'
```

---

## License & Legal

- Original code is licensed under the **[MIT License](LICENSE)**.
- Read **[NOTICE](NOTICE)** for trademark attributions, legacy UI preservation notes, and rightsholder contact/removal policy.

---

## Credits

- Created by **[lucaciu](https://github.com/lucaciu1)**
- Co-engineered with **[Antigravity](https://deepmind.google/)** (Google DeepMind agentic AI assistant) — Rust/Tauri architecture, Classic iTunes 4 homage UI & visualizer engine, WebView MusicKit bridge, Genius unreleased lyrics lookup, Discord RPC, and OpenVINO AI Lyrics pipeline.
