# fosu

[简体中文](README.md) | **English**

Lightweight local fast rate changer for **osu!stable** (pure Node.js + FFmpeg, zero third-party npm dependencies).

> **Safety note**: Pure local file operations — **no memory injection or game modification**. Rate-changed `.osu` files have a different MD5 hash and **do not submit scores to Bancho**; restoring the original restores normal ranked play.

Combines in-place beatmap replacement (no `F5` reload needed) with permanent rate copies in the same folder so you can play immediately, select the rate directly on next launch, and **keep your local scores**.

## Features

- **Instant Play (No `F5`) + Permanent Copies**: Every rate change writes **identical bytes (same MD5)** to both the original `.osu` file (playable immediately without pressing `F5`) and a standalone copy `[Diff 1.20x].osu` in the same folder.
- **Seamless Local Score Preservation**: Restoring the original leaves ranked/local scores untouched. On next launch, osu! detects `[Diff 1.20x].osu` with the exact same MD5 as the in-place override, so scores played earlier carry over automatically.
- **Auto Backup & Restore**: Automatically backs up the original `.osu` to `data/backups/` on first rate change. Supports single-map restore, restore all, and auto-restore on exit (while keeping all generated permanent rate copies).
- **Aggregated Local Scores**: Read-only parser for osu!'s `scores.db` showing Acc, score, combo, judgements, and timestamps across the original and all generated rates in one table.
- **Auto-Follow Selected Beatmap**: Connects to `tosu` (`/json/v2`, compatible with `gosumemory` `/json`) for real-time song-select tracking, falling back to reading the `osu!.exe` window title (during play/edit). Includes a one-click **Launch tosu** button.
- **Recursive Scan & UTF-8 Display**: Scans nested category folders and symlinks under `Songs/`. Reads UTF-8 `[Metadata]` from `.osu` files directly to avoid mojibake from GBK-mangled filenames on disk.
- **Audio Cache & Lock Tolerance**: Generates separate rate-adjusted audio via `ffmpeg` (pitch shift or keep-pitch `atempo` chain) and reuses cached files for matching rates. If osu! locks an audio file (`EBUSY`) when deleting a rate copy, the `.osu` version is still removed cleanly with a notice.
- **Bilingual UI (ZH / EN)**: One-click Simplified Chinese / English toggle in the top bar, auto-detecting browser language on first visit and saving your preference in `localStorage`.

## Requirements

- **Node.js** 18+ (20 / 22 / 24 recommended)
- **FFmpeg** (`ffmpeg` and `ffprobe` available in `PATH`)
- *(Optional)* [tosu](https://github.com/tosuapp/tosu) for real-time song-select tracking

On Windows, install Node.js and FFmpeg with `winget`:

```powershell
winget install OpenJS.NodeJS.LTS Gyan.FFmpeg
```

## Quick Start

Double-click [start.bat](start.bat), or run in a terminal:

```powershell
node src/server.js
```

Open `http://127.0.0.1:3721` in your browser, click **Settings** in the top-right corner, and set your osu! install folder (and optional `tosu` folder).

## Keyboard Shortcuts

When not focused in a text input:

- `-` / `=`: Adjust rate by `±0.05x`
- `[` / `]`: Adjust rate by `±0.01x`
- `Enter`: Apply current rate & save permanent copy
- `R`: Restore original beatmap (keep permanent rate copies)

## Running Tests

```powershell
npm test
```

## Project Structure

```text
fosu/
├── public/index.html   # Single-file Web UI
├── src/
│   ├── server.js       # Local HTTP server & auto-restore on exit
│   ├── manager.js      # Backup/restore, recursive Songs scan, versions & scores
│   ├── osuParser.js    # Deterministic .osu rate transform & MD5 calculation
│   ├── audio.js        # FFmpeg rate audio generation & caching
│   ├── scoresDb.js     # Read-only osu! scores.db binary parser
│   └── nowPlaying.js   # tosu / window title beatmap detection
├── test/run.js         # Automated tests
└── start.bat           # Windows quick-launch script
```
