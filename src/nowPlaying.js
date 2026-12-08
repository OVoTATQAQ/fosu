import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { loadConfig, loadState, scanSongsDir } from './manager.js';

const execFileAsync = promisify(execFile);

/**
 * If osu! currently has one of fosu's generated permanent rate .osu files selected,
 * resolve it back to the original beatmap path so the UI shows the full version/score list.
 */
export function resolveBeatmapOrigin(osuPath) {
  if (!osuPath) return { originalPath: null, rawPath: null, isGeneratedCopy: false };
  const resolved = path.resolve(osuPath);
  const lower = resolved.toLowerCase();
  const state = loadState();
  for (const entry of Object.values(state.beatmaps)) {
    for (const v of Object.values(entry.versions)) {
      if (v.versionPath && path.resolve(v.versionPath).toLowerCase() === lower) {
        return {
          originalPath: entry.originalPath,
          rawPath: resolved,
          isGeneratedCopy: true,
        };
      }
    }
  }
  return {
    originalPath: resolved,
    rawPath: resolved,
    isGeneratedCopy: false,
  };
}

function resolveToOriginalIfGenerated(osuPath) {
  return resolveBeatmapOrigin(osuPath).originalPath;
}

/**
 * Parse a tosu v2 JSON payload (from either HTTP /json/v2 or WebSocket /websocket/v2)
 * into fosu's normalized now-playing record.
 */
export function parseTosuV2Payload(data, fallbackSongsDir) {
  const songsDir = data?.folders?.songs || fallbackSongsDir;
  const bmFolder = data?.folders?.beatmap;
  const bmFile = data?.files?.beatmap;
  const stateNumber = typeof data?.state?.number === 'number' ? data.state.number : null;
  if (songsDir && bmFolder && bmFile) {
    const candidate = path.join(songsDir, bmFolder, bmFile);
    if (fs.existsSync(candidate)) {
      const origin = resolveBeatmapOrigin(candidate);
      return {
        connected: true,
        source: 'tosu-v2',
        path: origin.originalPath,
        rawPath: origin.rawPath,
        isGeneratedCopy: origin.isGeneratedCopy,
        stateNumber,
        title: data?.beatmap?.title || '',
        version: data?.beatmap?.version || '',
      };
    }
  }
  return {
    connected: true,
    source: 'tosu-v2',
    path: null,
    rawPath: null,
    isGeneratedCopy: false,
    stateNumber,
  };
}

/**
 * Query tosu / gosumemory local HTTP API for the currently selected beatmap.
 */
async function queryTosu(baseUrl, fallbackSongsDir) {
  const cleanBase = (baseUrl || 'http://127.0.0.1:24050').replace(/\/+$/, '');

  // Try tosu v2 first (/json/v2)
  try {
    const res = await fetch(`${cleanBase}/json/v2`, {
      signal: AbortSignal.timeout(400),
    });
    if (res.ok) {
      const data = await res.json();
      return parseTosuV2Payload(data, fallbackSongsDir);
    }
  } catch {
    // fall through to v1
  }

  // Fallback to tosu v1 / gosumemory (/json)
  try {
    const res = await fetch(`${cleanBase}/json`, {
      signal: AbortSignal.timeout(400),
    });
    if (res.ok) {
      const data = await res.json();
      const songsDir = data?.settings?.folders?.songs || fallbackSongsDir;
      const bmFolder = data?.menu?.bm?.path?.folder;
      const bmFile = data?.menu?.bm?.path?.file;
      if (songsDir && bmFolder && bmFile) {
        const candidate = path.join(songsDir, bmFolder, bmFile);
        if (fs.existsSync(candidate)) {
          const origin = resolveBeatmapOrigin(candidate);
          return {
            connected: true,
            source: 'gosumemory',
            path: origin.originalPath,
            rawPath: origin.rawPath,
            isGeneratedCopy: origin.isGeneratedCopy,
            stateNumber: typeof data?.menu?.state === 'number' ? data.menu.state : null,
            title: data?.menu?.bm?.metadata?.title || '',
            version: data?.menu?.bm?.metadata?.difficulty || '',
          };
        }
      }
      return { connected: true, source: 'gosumemory', path: null };
    }
  } catch {
    // not running
  }

  return null;
}

/**
 * Match an osu! window title like "osu!  - Artist - Title [Version]" against scanned Songs.
 */
export function matchWindowTitle(windowTitle, songs) {
  if (!windowTitle) return null;
  const m = windowTitle.match(/^osu!\s+-\s+(.+?)\s+\[([^\]]+)\]\s*$/i);
  if (!m) return null;

  const songPart = m[1].trim().toLowerCase();
  const versionPart = m[2].trim().toLowerCase();
  const versionBracket = `[${versionPart}].osu`;
  const tokens = songPart.split(/[\s\-_]+/).filter((t) => t.length >= 2);

  let best = null;
  let bestScore = -1;
  for (const item of songs) {
    const fnLower = item.fileName.toLowerCase();
    if (!fnLower.endsWith(versionBracket)) continue;
    let score = 0;
    for (const tok of tokens) {
      if (item.searchText.includes(tok)) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }

  if (best && (tokens.length === 0 || bestScore > 0)) {
    return best.path;
  }
  return null;
}

/**
 * Fallback: read osu!.exe MainWindowTitle on Windows (works during gameplay/replay/editor).
 */
async function queryWindowTitle(songsDir) {
  if (process.platform !== 'win32') return null;
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "(Get-Process -Name 'osu!' -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle } | Select-Object -First 1 -ExpandProperty MainWindowTitle)",
      ],
      { timeout: 1200 }
    );
    const title = (stdout || '').trim();
    if (!title) return { running: false, title: '', path: null };
    const songs = scanSongsDir(songsDir, false);
    const matched = matchWindowTitle(title, songs);
    const origin = matched ? resolveBeatmapOrigin(matched) : null;
    return {
      running: true,
      source: 'window-title',
      title,
      path: origin ? origin.originalPath : null,
      rawPath: origin ? origin.rawPath : null,
      isGeneratedCopy: origin ? origin.isGeneratedCopy : false,
    };
  } catch {
    return null;
  }
}

/**
 * Detect the currently selected/playing beatmap in osu!stable.
 * Priority: tosu/gosumemory (works in song select) -> osu!.exe window title (works in play/edit).
 */
export async function getNowPlaying() {
  const cfg = loadConfig();
  const tosu = await queryTosu(cfg.tosuUrl, cfg.songsDir);
  if (tosu) {
    return tosu;
  }

  const win = await queryWindowTitle(cfg.songsDir);
  if (win && win.running) {
    return {
      connected: true,
      source: 'window-title',
      path: win.path,
      rawPath: win.rawPath,
      windowTitle: win.title,
      hint: win.path ? undefined : '选歌界面无法通过窗口标题识别，进图后会自动同步（或启动 tosu 实时跟随）',
    };
  }

  return {
    connected: false,
    source: 'none',
    path: null,
    hint: '未检测到 tosu 或运行中的 osu!',
  };
}
