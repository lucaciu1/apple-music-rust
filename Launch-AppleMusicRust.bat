@echo off
title Apple Music Rust
set "PATH=%USERPROFILE%\.cargo\bin;%PATH%"
cd /d "%~dp0src-tauri"
if exist "target\release\apple-music-rust.exe" (
    start "" "target\release\apple-music-rust.exe"
) else if exist "target\debug\apple-music-rust.exe" (
    start "" "target\debug\apple-music-rust.exe"
) else (
    cargo run
)
