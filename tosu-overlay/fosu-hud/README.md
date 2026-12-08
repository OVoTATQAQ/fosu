# fosu-hud

In-game HUD overlay for [**fosu**](https://github.com/OVoTATQAQ/fosu) — a local fast rate changer for osu!stable with customizable Windows global hotkeys, Auto-Rate mode, and local score tracking.

## Features

- Live target rate display, pitch mode badge (`Pitch` / `Keep Pitch`), Auto-Rate badge (`AUTO`), and current in-place override indicator
- Best local score (Acc & miss count / FC) for the target or active rate from `scores.db`
- Active global hotkey legend synced directly from fosu
- Auto-fades out during gameplay (using filtered `tosu` WebSocket `state`) and reappears in Song Select or briefly on hotkey interaction
- Configurable via tosu overlay settings (`fosuPort`, `language`, `alwaysShow`)

## Requirements

- [tosu](https://github.com/tosuapp/tosu) (with `ENABLE_INGAME_OVERLAY=true` for in-game overlay)
- [fosu](https://github.com/OVoTATQAQ/fosu) running locally (default `http://127.0.0.1:3721`; streams rate, hotkey, and local score state to this overlay via Server-Sent Events)

## Settings

In the tosu dashboard overlay settings you can adjust:

- **fosu Port**: Local HTTP port of fosu (default `3721`)
- **Language**: `auto` (browser language), `en`, or `zh`
- **Always Show During Gameplay**: Keep HUD visible during play instead of fading out

For standalone OBS / browser preview, URL query parameters `?port=3721&lang=en&alwaysShow=1` are also supported.
