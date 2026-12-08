# fosu

[简体中文](README.md) | **English**

Lightweight local fast rate changer for **osu!stable** (pure Node.js + FFmpeg, zero third-party npm dependencies).

> **Safety note**: Pure local file operations — **no memory injection or game modification**. Rate-changed `.osu` files have a different MD5 hash and **do not submit scores to Bancho**; restoring the original restores normal ranked play.

Combines in-place beatmap replacement (no `F5` reload needed) with permanent rate copies in the same folder so you can play immediately, select the rate directly on next launch, and **keep your local scores**.

## Features

- **Instant Play (No `F5`) + Safe Exit Organization**: Every rate change writes **identical bytes (same MD5)** in-place to the original `.osu` while preserving its timestamps (playable immediately without pressing `F5` and without triggering an osu! auto-refresh). Permanent copies (`[Diff 1.20x].osu`) are staged in `data/staged/`, the original `.osu` is restored with its original `mtime` right after play, and staged copies are automatically organized into `Songs/` once `osu!.exe` exits.
- **Auto-Rate Mode**: Toggle in the web UI or via global hotkey to automatically debounce-generate and apply your target rate whenever you switch maps in Song Select (fast scrolling aborts stale FFmpeg jobs; already-generated permanent copies are skipped). Originals restore right after play, and on exit only played rate copies are kept while unplayed drafts and unused audio are cleaned up.
- **Seamless Local Score Preservation**: Restoring the original leaves ranked/local scores untouched. Once copies are organized after osu! exits, the next launch picks up `[Diff 1.20x].osu` with the exact same MD5 as the in-place override, so scores played earlier carry over automatically.
- **Automatic Collection Sync (`collection.db`)**: Permanent rate copies automatically inherit the original beatmap's osu! collections (with backups, round-trip validation, and atomic writes). If `osu!.exe` is running, fosu defers writing and automatically syncs right after osu! exits so your edits are never overwritten.
- **Auto Backup & Restore**: Automatically backs up the original `.osu` to `data/backups/` on first rate change. Supports single-map restore, restore all, automatic post-play restore, and auto-restore on exit (while keeping all generated permanent rate copies).
- **Aggregated Local Scores**: Read-only parser for osu!'s `scores.db` (with cached offset indexing) showing Acc, score, combo, judgements, and timestamps across the original and all generated rates in one table.
- **Auto-Follow Selected Beatmap**: Connects to `tosu` via WebSocket (`/websocket/v2`) and HTTP (`/json/v2`, compatible with `gosumemory` `/json`) for real-time song-select and gameplay tracking, falling back to reading the `osu!.exe` window title (during play/edit). Includes a one-click **Launch tosu** button.
- **In-Game Overlay + Windows Global Hotkeys**: Ships with a `tosu` counter (`tosu-overlay/fosu-hud/`, auto-synced on startup once installed) and Win32 `RegisterHotKey` global shortcuts so you can adjust rates, apply, restore, toggle pitch, and toggle Auto-Rate without alt-tabbing out of osu!. Displays live target rate, override state, and best local Acc in Song Select, and auto-fades out during gameplay.
- **Structured Logs & Diagnostics**: Daily JSONL logs under `data/logs/` plus a read-only diagnostics checker (`npm run diagnose` / `GET /api/diagnostics`) verifying backups, staged copies, folder duplicate MD5s, `collection.db`, and `osu!.db` consistency.
- **Recursive Scan & UTF-8 Display**: Scans nested category folders and symlinks under `Songs/`. Reads UTF-8 `[Metadata]` from `.osu` files directly to avoid mojibake from GBK-mangled filenames on disk.
- **Audio Cache & Lock Tolerance**: Generates separate rate-adjusted audio via `ffmpeg` (writing temporary files to `data/tmp/` outside `Songs/`, supporting pitch shift or keep-pitch `atempo` chain) and reuses cached files for matching rates. If osu! locks an audio file (`EBUSY`) when deleting a rate copy, the `.osu` version is still removed cleanly with a notice.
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

### Windows Global Hotkeys (in-game without alt-tabbing; customizable in Settings)

Defaults to the **Arrows + F-Keys** preset (non-typing keys, so they **never trigger osu!'s beatmap search box**):

- `Alt + Left` / `Alt + Right`: Adjust target rate by `±0.05x`
- `Alt + Down` / `Alt + Up`: Adjust target rate by `±0.01x`
- `F6`: Apply target rate to the currently selected beatmap & save permanent copy
- `F7`: Restore original beatmap (keep permanent rate copies)
- `Alt + F6`: Toggle Keep Pitch / Pitch Shift
- `Alt + F7`: Toggle Auto-Rate mode

Click the **Global Hotkeys** badge or **Settings** in the top bar to switch presets (**Arrows + F-Keys**, **Numpad**, **Classic Ctrl+Alt**) or click any action to record a custom shortcut — changes apply immediately and update the HUD legend automatically.

### Web UI Shortcuts (when not focused in a text input)

- `-` / `=`: Adjust rate by `±0.05x`
- `[` / `]`: Adjust rate by `±0.01x`
- `Enter`: Apply current rate & save permanent copy
- `R`: Restore original beatmap (keep permanent rate copies)

## Installing the tosu In-Game Overlay (`fosu-hud`)

1. Open **Settings** in the web UI, set your `tosu` folder, and click **Install / Update to tosu** (copies files into `<tosu>/static/fosu-hud`).
2. Make sure `ENABLE_INGAME_OVERLAY=true` is enabled in `<tosu>/tosu.env` and restart `tosu`.
3. Inside osu!, press `Ctrl + Shift + Space` to open tosu's overlay menu and add **`fosu-hud`** (you can also preview it in a browser or OBS at `http://127.0.0.1:3721/hud`).

## Running Tests & Diagnostics

```powershell
npm test
```

Run read-only state, `osu!.db`, and `collection.db` integrity diagnostics:

```powershell
npm run diagnose
```

## Project Structure

```text
fosu/
├── public/index.html             # Single-file Web UI
├── tosu-overlay/fosu-hud/        # tosu in-game HUD counter (tosuapp/counters compliant: metadata.txt, settings.json, js/socket.js, etc.)
├── src/
│   ├── server.js                 # Local HTTP / SSE server, Origin checks & exit finalization
│   ├── hudController.js          # Shared HUD state, tosu WebSocket, Auto-Rate & hotkeys
│   ├── hotkeys.js                # Windows global hotkey manager
│   ├── hotkeyDefs.js             # Hotkey parser, presets & default bindings
│   ├── win-hotkeys.ps1           # Win32 RegisterHotKey helper script
│   ├── manager.js                # Backup/restore, staging & exit finalization, Songs scan & scores
│   ├── osuParser.js              # Deterministic .osu rate transform & MD5 calculation
│   ├── audio.js                  # FFmpeg rate audio generation, abort handling & caching
│   ├── scoresDb.js               # Read-only osu! scores.db binary parser (cached index)
│   ├── collectionDb.js           # Safe osu! collection.db reader/writer & collection sync
│   ├── nowPlaying.js             # tosu / window title beatmap detection
│   ├── diagnostics.js            # Read-only state / osu!.db / collection.db diagnostics
│   └── logger.js                 # Structured JSONL logging (rotation & retention)
├── test/
│   ├── run.js                    # Unit tests
│   └── integration.js            # Integration tests (mock tosu HTTP/WS, Auto-Rate, diagnostics)
└── start.bat                     # Windows quick-launch script
```
