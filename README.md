# Apple Music — Rust Edition (Tauri v2)

An Apple Music-inspired desktop player built in **Rust + Tauri v2**, featuring first-class **Animated Covers** across three modes:

1. **Custom Video / Animated Image Covers** — Attach any `.mp4`, `.webm`, `.mov`, `.m4v`, `.gif`, `.webp`, or `.apng` to a **Whole Album** or **This Track Only**. Assets are copied into the app's local `covers/` store so they stay linked permanently.
2. **Apple Music Motion Artwork (HLS `.m3u8`)** — Built-in curated motion catalog + live Apple Music `editorialVideo` lookup (`get_motion_artwork`) played smoothly via `hls.js` (supports square 1:1 and tall 3:4 motion cards).
3. **Audio-Reactive Shader Covers** — Real-time 60fps Canvas2D + Web Audio API FFT shaders (`Liquid Pulse`, `Vinyl Spin`, `Aurora Mesh`, `Chromatic Bloom`, `Ken Burns 3D`) reacting to bass/mid/treble energy.

## Music Sources
- **Local Audio Library**: Scans your Music folders (`.mp3`, `.m4a`, `.flac`, `.wav`, `.ogg`, `.aac`, `.opus`) using `lofty` for metadata and embedded album artwork.
- **Apple Music Library Sync**: Imports albums & artwork directly from `C:\Users\lucaciu\Music\Apple Music\Apple Music Library.musiclibrary\artwork.sqlite` via `rusqlite` and resolves track metadata/previews.
- **Apple Music Web & Catalog**: Browse charts, search Apple Music / iTunes previews, load synced LRC lyrics (`lrclib.net`), or click **Apple Music Web** in the top bar to sign in on `music.apple.com` and optionally copy your `music-user-token` into Settings.

## Running the App
Double-click `Launch-AppleMusicRust.bat`, or run from a normal Windows terminal:

```powershell
cd src-tauri
cargo run --release
```
