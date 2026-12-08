import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatRate, md5, parseOsuMetadata, sanitizeFilename, transformOsu } from './osuParser.js';
import { generateRateAudio, getRateAudioFilename } from './audio.js';
import { readScoresForHashes } from './scoresDb.js';
import {
  getCollectionsForHash,
  inspectPendingCollectionSync,
  isOsuRunning,
  syncCollections,
} from './collectionDb.js';
import { DEFAULT_HOTKEY_BINDINGS, normalizeHotkeyBindings } from './hotkeyDefs.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const CONFIG_PATH = path.join(ROOT_DIR, 'fosu.config.json');
const STATE_PATH = path.join(DATA_DIR, 'state.json');

function ensureDirs() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
}

/**
 * Try to locate an osu!stable installation on Windows.
 */
function detectOsuDir() {
  const candidates = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'osu!') : null,
    'D:\\osu!',
    'C:\\osu!',
    'E:\\osu!',
    'D:\\Games\\osu!',
    'C:\\Games\\osu!',
  ].filter(Boolean);

  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'Songs'))) {
      return dir;
    }
  }
  return '';
}

export function loadConfig() {
  const defaults = {
    osuDir: '',
    songsDir: '',
    tosuUrl: 'http://127.0.0.1:24050',
    tosuDir: '',
    globalHotkeys: true,
    hotkeyBindings: { ...DEFAULT_HOTKEY_BINDINGS },
    keepPitch: false,
    scaleArOd: false,
    restoreOnExit: true,
    port: 3721,
  };
  let saved = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      saved = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    } catch {
      saved = {};
    }
  }
  const cfg = {
    ...defaults,
    ...saved,
    hotkeyBindings: normalizeHotkeyBindings(saved.hotkeyBindings),
  };
  if (!cfg.osuDir) {
    cfg.osuDir = detectOsuDir();
  }
  if (!cfg.songsDir && cfg.osuDir) {
    const candidate = path.join(cfg.osuDir, 'Songs');
    if (fs.existsSync(candidate)) cfg.songsDir = candidate;
  }
  return cfg;
}

export function saveConfig(patch) {
  const next = { ...loadConfig(), ...patch };
  if (patch.hotkeyBindings) {
    next.hotkeyBindings = normalizeHotkeyBindings(patch.hotkeyBindings);
  }
  if (patch.osuDir && !patch.songsDir) {
    const candidate = path.join(patch.osuDir, 'Songs');
    if (fs.existsSync(candidate)) next.songsDir = candidate;
  }
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

export function loadState() {
  ensureDirs();
  if (!fs.existsSync(STATE_PATH)) {
    return { beatmaps: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    return { beatmaps: parsed.beatmaps || {} };
  } catch {
    return { beatmaps: {} };
  }
}

export function saveState(state) {
  ensureDirs();
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2), 'utf8');
}

function normalizePath(p) {
  return path.resolve(p);
}

function backupFileFor(osuPath) {
  return path.join(BACKUP_DIR, `${md5(osuPath.toLowerCase())}.osu.bak`);
}

function overrideBackupFileFor(targetPath) {
  return path.join(BACKUP_DIR, `${md5(targetPath.toLowerCase())}.override.bak`);
}

/**
 * Restore any active in-place override for a beatmap entry (either the original .osu
 * or a highlighted permanent copy that was temporarily overwritten).
 */
function restoreActiveOverride(entry) {
  let didRestore = false;

  if (
    entry.overrideTargetPath &&
    entry.overrideTargetPath.toLowerCase() !== entry.originalPath.toLowerCase()
  ) {
    if (entry.overrideBackupPath && fs.existsSync(entry.overrideBackupPath)) {
      if (fs.existsSync(entry.overrideTargetPath)) {
        fs.writeFileSync(entry.overrideTargetPath, fs.readFileSync(entry.overrideBackupPath));
        didRestore = true;
      }
      try { fs.unlinkSync(entry.overrideBackupPath); } catch {}
    }
  }

  if (entry.backupPath && fs.existsSync(entry.backupPath) && fs.existsSync(entry.originalPath)) {
    const origBuf = fs.readFileSync(entry.backupPath);
    const curBuf = fs.readFileSync(entry.originalPath);
    if (md5(curBuf) !== md5(origBuf)) {
      fs.writeFileSync(entry.originalPath, origBuf);
      didRestore = true;
    }
  }

  entry.activeRateKey = null;
  entry.activeRate = 1.0;
  entry.overrideTargetPath = null;
  entry.overrideBackupPath = null;
  return didRestore;
}

function rateKeyFor(rate, keepPitch, scaleArOd) {
  const r = formatRate(rate);
  const flags = [keepPitch ? 'kp' : 'pt', scaleArOd ? 'sc' : 'raw'].join('_');
  return `${r}x_${flags}`;
}

/**
 * Build the permanent .osu filename inside the same song folder.
 */
function buildVersionFilename(originalOsuPath, newVersion) {
  const base = path.basename(originalOsuPath, '.osu');
  const safeVersion = sanitizeFilename(newVersion);
  const bracketIdx = base.lastIndexOf('[');
  if (bracketIdx !== -1 && base.endsWith(']')) {
    return `${base.slice(0, bracketIdx)}[${safeVersion}].osu`;
  }
  return `${base} [${safeVersion}].osu`;
}

/**
 * Ensure original .osu is backed up before any in-place modification.
 * Returns the original Buffer and state entry.
 */
function ensureBackup(state, osuPath) {
  const abs = normalizePath(osuPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Beatmap file not found: ${abs}`);
  }
  let entry = state.beatmaps[abs];
  const bakPath = backupFileFor(abs);

  if (!entry || !fs.existsSync(bakPath)) {
    const origBuf = fs.readFileSync(abs);
    fs.writeFileSync(bakPath, origBuf);
    const meta = parseOsuMetadata(origBuf.toString('utf8'));
    entry = {
      originalPath: abs,
      backupPath: bakPath,
      originalMd5: md5(origBuf),
      activeRateKey: null,
      activeRate: 1.0,
      meta,
      versions: entry?.versions || {},
    };
    state.beatmaps[abs] = entry;
    saveState(state);
    return { origBuf, entry };
  }

  const origBuf = fs.readFileSync(bakPath);
  return { origBuf, entry };
}

/**
 * Apply a rate change to a beatmap:
 * 1. Backs up original .osu (once).
 * 2. Generates rate-adjusted audio file in the same folder (cached if exists).
 * 3. Creates the deterministic .osu content.
 * 4. Writes IDENTICAL bytes to BOTH:
 *    - the permanent rate version file ([Diff 1.20x].osu) for future launches, AND
 *    - the original .osu path in-place so osu!stable plays it immediately without F5.
 */
export async function applyRate(osuPath, rate, options = {}) {
  const abs = normalizePath(osuPath);
  const numRate = Number(rate);
  if (!Number.isFinite(numRate) || numRate < 0.25 || numRate > 4.0) {
    throw new Error('Rate must be between 0.25 and 4.00');
  }

  const rateStr = formatRate(numRate);
  if (rateStr === '1.00') {
    return restoreBeatmap(abs);
  }

  const keepPitch = Boolean(options.keepPitch);
  const inPlace = options.inPlace !== false;

  const state = loadState();
  const { origBuf, entry } = ensureBackup(state, abs);
  const origContent = origBuf.toString('utf8');
  const meta = parseOsuMetadata(origContent);
  const scaleArOd = Boolean(options.scaleArOd) && meta.mode !== 3;

  if (!meta.audioFilename) {
    throw new Error('Original .osu is missing AudioFilename');
  }

  const dir = path.dirname(abs);
  const origAudioPath = path.join(dir, meta.audioFilename);
  if (!fs.existsSync(origAudioPath)) {
    throw new Error(`Audio file not found: ${origAudioPath}`);
  }

  const newAudioFilename = getRateAudioFilename(meta.audioFilename, numRate, keepPitch);
  const newAudioPath = path.join(dir, newAudioFilename);
  const audioResult = await generateRateAudio(origAudioPath, newAudioPath, numRate, keepPitch);

  const transformed = transformOsu(origContent, {
    rate: numRate,
    newAudioFilename,
    scaleArOd,
    keepPitch,
  });

  const versionFilename = buildVersionFilename(abs, transformed.newVersion);
  const versionPath = path.join(dir, versionFilename);

  // Resolve which file osu! currently has highlighted for in-place overwrite
  const requestedTarget = options.inPlaceTargetPath ? normalizePath(options.inPlaceTargetPath) : abs;
  const targetPath = fs.existsSync(requestedTarget) ? requestedTarget : abs;

  // Write permanent rate version first (restore if it was previously overwritten by another rate)
  if (
    entry.overrideTargetPath &&
    entry.overrideTargetPath.toLowerCase() === versionPath.toLowerCase()
  ) {
    restoreActiveOverride(entry);
  }
  fs.writeFileSync(versionPath, transformed.buffer);

  const key = rateKeyFor(numRate, keepPitch, scaleArOd);
  let appliedInPlace = false;
  let overrideTarget = null;

  if (inPlace) {
    if (targetPath.toLowerCase() === versionPath.toLowerCase()) {
      // User is already highlighting this exact permanent version file; no extra overwrite needed
      if (entry.overrideTargetPath) {
        restoreActiveOverride(entry);
      }
      appliedInPlace = true;
      overrideTarget = versionPath;
    } else {
      // If a different file was previously overridden for this map, restore it cleanly first
      if (
        entry.overrideTargetPath &&
        entry.overrideTargetPath.toLowerCase() !== targetPath.toLowerCase()
      ) {
        restoreActiveOverride(entry);
      }

      if (targetPath.toLowerCase() !== abs.toLowerCase()) {
        const ovBak = overrideBackupFileFor(targetPath);
        const alreadyBacked =
          entry.overrideTargetPath &&
          entry.overrideTargetPath.toLowerCase() === targetPath.toLowerCase() &&
          entry.overrideBackupPath &&
          fs.existsSync(entry.overrideBackupPath);
        if (!alreadyBacked) {
          fs.writeFileSync(ovBak, fs.readFileSync(targetPath));
          entry.overrideBackupPath = ovBak;
        }
      } else {
        entry.overrideBackupPath = null;
      }

      fs.writeFileSync(targetPath, transformed.buffer);
      entry.overrideTargetPath = targetPath;
      entry.activeRateKey = key;
      entry.activeRate = Number(rateStr);
      appliedInPlace = true;
      overrideTarget = targetPath;
    }
  }

  entry.meta = meta;
  entry.versions[key] = {
    rateKey: key,
    rate: Number(rateStr),
    rateLabel: `${rateStr}x`,
    keepPitch,
    scaleArOd,
    md5: transformed.hash,
    versionName: transformed.newVersion,
    versionFilename,
    versionPath,
    audioFilename: newAudioFilename,
    audioPath: newAudioPath,
    updatedAt: new Date().toISOString(),
  };

  saveState(state);

  let collectionSync = { collections: [], synced: false, pending: false, osuRunning: false, addedCount: 0 };
  if (options.syncCollections !== false) {
    try {
      const cfg = loadConfig();
      const collectionDbPath = cfg.osuDir ? path.join(cfg.osuDir, 'collection.db') : '';
      const origCollections = getCollectionsForHash(collectionDbPath, entry.originalMd5);
      if (origCollections.length > 0) {
        const colRes = await syncCollectionsForState({
          osuDir: cfg.osuDir,
          skipOsuCheck: options.skipOsuCheck,
        });
        collectionSync = {
          collections: origCollections,
          synced: Boolean(colRes.synced),
          pending: Boolean(colRes.pending),
          osuRunning: Boolean(colRes.osuRunning),
          addedCount: colRes.added ? colRes.added.length : 0,
        };
      }
    } catch (err) {
      collectionSync.error = err.message;
    }
  }

  return {
    originalPath: abs,
    originalMd5: entry.originalMd5,
    inPlace: appliedInPlace,
    overrideTargetPath: overrideTarget,
    activeRate: entry.activeRate,
    activeRateKey: entry.activeRateKey,
    audioCached: audioResult.cached,
    collectionSync,
    version: entry.versions[key],
  };
}

/**
 * Restore any overridden .osu bytes from backup while keeping all generated permanent rate versions.
 */
export function restoreBeatmap(osuPath) {
  const abs = normalizePath(osuPath);
  const state = loadState();
  const entry = state.beatmaps[abs];
  if (!entry || !fs.existsSync(entry.backupPath)) {
    return { restored: false, originalPath: abs, message: 'No backup needed (already original)' };
  }

  const hadActive = Boolean(entry.activeRateKey || entry.overrideTargetPath);
  const didRestore = restoreActiveOverride(entry);
  saveState(state);

  return {
    restored: didRestore || hadActive,
    originalPath: abs,
    originalMd5: entry.originalMd5,
    activeRate: 1.0,
    activeRateKey: null,
    keptVersions: Object.keys(entry.versions).length,
  };
}

/**
 * Restore all beatmaps that currently have an active in-place override.
 */
export function restoreAll() {
  const state = loadState();
  const restored = [];
  for (const [abs, entry] of Object.entries(state.beatmaps)) {
    if (entry.activeRateKey || entry.overrideTargetPath) {
      if (restoreActiveOverride(entry)) {
        restored.push(abs);
      }
    }
  }
  if (restored.length > 0) {
    saveState(state);
  }
  return restored;
}

/**
 * Delete a generated permanent rate version (.osu and its audio if no other version uses it).
 * If it is currently active in-place or being used as an override target, restores first.
 */
export function deleteRateVersion(osuPath, rateKey) {
  const abs = normalizePath(osuPath);
  const state = loadState();
  const entry = state.beatmaps[abs];
  if (!entry || !entry.versions[rateKey]) {
    throw new Error(`Rate version not found: ${rateKey}`);
  }

  const targetVer = entry.versions[rateKey];
  const isOverrideTarget =
    entry.overrideTargetPath &&
    targetVer.versionPath &&
    entry.overrideTargetPath.toLowerCase() === targetVer.versionPath.toLowerCase();

  if (entry.activeRateKey === rateKey || isOverrideTarget) {
    restoreBeatmap(abs);
  }

  const freshState = loadState();
  const freshEntry = freshState.beatmaps[abs];
  const ver = freshEntry.versions[rateKey];
  if (ver.versionPath && fs.existsSync(ver.versionPath)) {
    fs.unlinkSync(ver.versionPath);
  }
  delete freshEntry.versions[rateKey];

  const audioStillUsed = Object.values(freshEntry.versions).some(
    (v) => v.audioPath && v.audioPath.toLowerCase() === (ver.audioPath || '').toLowerCase()
  );
  let audioDeleted = false;
  let audioLocked = false;
  if (!audioStillUsed && ver.audioPath && fs.existsSync(ver.audioPath)) {
    try {
      fs.unlinkSync(ver.audioPath);
      audioDeleted = true;
    } catch (err) {
      if (err.code === 'EBUSY' || err.code === 'EPERM') {
        audioLocked = true;
      } else {
        throw err;
      }
    }
  }

  saveState(freshState);
  return { deleted: rateKey, audioDeleted, audioLocked };
}

/**
 * Return details for a single beatmap plus all generated versions and local scores from scores.db.
 */
export function getBeatmapInfo(osuPath) {
  const abs = normalizePath(osuPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Beatmap not found: ${abs}`);
  }

  const state = loadState();
  const cfg = loadConfig();
  const entry = state.beatmaps[abs];

  let meta;
  let originalMd5;
  if (entry && fs.existsSync(entry.backupPath)) {
    const origBuf = fs.readFileSync(entry.backupPath);
    meta = parseOsuMetadata(origBuf.toString('utf8'));
    originalMd5 = md5(origBuf);
  } else {
    const buf = fs.readFileSync(abs);
    meta = parseOsuMetadata(buf.toString('utf8'));
    originalMd5 = md5(buf);
  }

  const versions = entry
    ? Object.values(entry.versions)
        .map((v) => ({ ...v, exists: fs.existsSync(v.versionPath) }))
        .sort((a, b) => a.rate - b.rate)
    : [];

  const hashes = new Set([originalMd5]);
  for (const v of versions) hashes.add(v.md5);

  const scoresDbPath = cfg.osuDir ? path.join(cfg.osuDir, 'scores.db') : '';
  const collectionDbPath = cfg.osuDir ? path.join(cfg.osuDir, 'collection.db') : '';
  const collections = getCollectionsForHash(collectionDbPath, originalMd5);
  let scoreMap = new Map();
  let scoresError = null;
  try {
    scoreMap = readScoresForHashes(scoresDbPath, hashes);
  } catch (err) {
    scoresError = err.message;
  }

  const scores = [];
  for (const s of scoreMap.get(originalMd5) || []) {
    scores.push({ ...s, rate: 1.0, rateLabel: '1.00x (原谱)', md5: originalMd5 });
  }
  for (const v of versions) {
    for (const s of scoreMap.get(v.md5) || []) {
      scores.push({
        ...s,
        rate: v.rate,
        rateLabel: `${v.rateLabel}${v.keepPitch ? ' 保持音调' : ''}`,
        md5: v.md5,
      });
    }
  }
  scores.sort((a, b) => (b.date || '').localeCompare(a.date || ''));

  return {
    path: abs,
    folder: path.dirname(abs),
    filename: path.basename(abs),
    originalMd5,
    activeRate: entry?.activeRate || 1.0,
    activeRateKey: entry?.activeRateKey || null,
    meta,
    collections,
    versions,
    scores,
    scoresDbFound: Boolean(scoresDbPath && fs.existsSync(scoresDbPath)),
    scoresError,
  };
}

let cachedIndex = { songsDir: '', items: [], builtAt: 0 };

/**
 * Recursively scan osu! Songs/ directory for .osu files (supports nested category folders).
 */
export function scanSongsDir(songsDir, force = false) {
  if (!songsDir || !fs.existsSync(songsDir)) {
    return [];
  }
  if (!force && cachedIndex.songsDir === songsDir && Date.now() - cachedIndex.builtAt < 60_000) {
    return cachedIndex.items;
  }

  const state = loadState();
  const generatedSet = new Set();
  for (const entry of Object.values(state.beatmaps)) {
    for (const v of Object.values(entry.versions)) {
      if (v.versionPath) generatedSet.add(v.versionPath.toLowerCase());
    }
  }

  const items = [];
  const visited = new Set();
  const MAX_DEPTH = 6;

  function walk(dir, depth) {
    if (depth > MAX_DEPTH) return;
    let real;
    try {
      real = fs.realpathSync(dir).toLowerCase();
    } catch {
      return;
    }
    if (visited.has(real)) return;
    visited.add(real);

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    const relFolder = path.relative(songsDir, dir) || '.';
    for (const dirent of entries) {
      const fullPath = path.join(dir, dirent.name);
      if (dirent.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (dirent.isSymbolicLink()) {
        try {
          if (fs.statSync(fullPath).isDirectory()) {
            walk(fullPath, depth + 1);
          }
        } catch {
          // ignore broken symlink
        }
      } else if (dirent.name.toLowerCase().endsWith('.osu')) {
        if (generatedSet.has(fullPath.toLowerCase())) continue;
        const entry = state.beatmaps[normalizePath(fullPath)];
        items.push({
          path: fullPath,
          folderName: relFolder,
          fileName: dirent.name,
          searchText: `${relFolder} ${dirent.name}`.toLowerCase(),
          activeRate: entry?.activeRate || 1.0,
          versionCount: entry ? Object.keys(entry.versions).length : 0,
        });
      }
    }
  }

  walk(songsDir, 0);

  cachedIndex = { songsDir, items, builtAt: Date.now() };
  return items;
}

/**
 * Read only the first 2KB of a .osu file to extract clean UTF-8 display metadata.
 * This avoids mojibake when zip-extracted filenames on disk are GBK-mangled.
 */
function readOsuDisplayName(filePath, fallbackFileName) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(2048);
    const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
    const text = buf.subarray(0, bytes).toString('utf8');
    const meta = parseOsuMetadata(text);
    const artist = meta.artistUnicode || meta.artist;
    const title = meta.titleUnicode || meta.title;
    const version = meta.version;
    if (title) {
      const prefix = artist ? `${artist} - ` : '';
      const suffix = version ? ` [${version}]` : '';
      return `${prefix}${title}${suffix}`;
    }
  } catch {
    // ignore read error and fall back to filename
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  return fallbackFileName.replace(/\.osu$/i, '');
}

function attachDisplayNames(items) {
  return items.map((item) => ({
    ...item,
    displayName: item.displayName || (item.displayName = readOsuDisplayName(item.path, item.fileName)),
  }));
}

export function searchSongs(query, limit = 60, force = false) {
  const cfg = loadConfig();
  const all = scanSongsDir(cfg.songsDir, force);
  const q = (query || '').trim().toLowerCase();
  if (!q) {
    // Show active / recently modified maps first
    const sorted = [...all].sort((a, b) => {
      if (a.activeRate !== 1 && b.activeRate === 1) return -1;
      if (a.activeRate === 1 && b.activeRate !== 1) return 1;
      if (b.versionCount !== a.versionCount) return b.versionCount - a.versionCount;
      return a.fileName.localeCompare(b.fileName);
    });
    return { total: all.length, items: attachDisplayNames(sorted.slice(0, limit)) };
  }

  const terms = q.split(/\s+/).filter(Boolean);
  const matched = [];
  for (const item of all) {
    const haystack = item.displayName
      ? `${item.searchText} ${item.displayName.toLowerCase()}`
      : item.searchText;
    if (terms.every((t) => haystack.includes(t))) {
      matched.push(item);
      if (matched.length >= limit) break;
    }
  }
  return { total: all.length, items: attachDisplayNames(matched) };
}

export function getActiveOverrides() {
  const state = loadState();
  return Object.values(state.beatmaps)
    .filter((e) => e.activeRateKey)
    .map((e) => ({
      originalPath: e.originalPath,
      fileName: path.basename(e.originalPath),
      activeRate: e.activeRate,
      activeRateKey: e.activeRateKey,
      title: e.meta?.title || '',
      version: e.meta?.version || '',
    }));
}

function resolveTosuBaseDir(tosuDir) {
  if (!tosuDir) return '';
  return tosuDir.toLowerCase().endsWith('.exe') ? path.dirname(tosuDir) : tosuDir;
}

function checkTosuIngameOverlayEnv(baseDir) {
  const envPath = path.join(baseDir, 'tosu.env');
  if (!fs.existsSync(envPath)) return null;
  try {
    const content = fs.readFileSync(envPath, 'utf8');
    const match = content.match(/^\s*ENABLE_INGAME_OVERLAY\s*=\s*(.+?)\s*$/im);
    if (!match) return false;
    return match[1].trim().toLowerCase() === 'true';
  } catch {
    return null;
  }
}

/**
 * Inspect whether fosu-hud is installed into tosu's static folder and whether ingame overlay is enabled.
 */
export function getTosuOverlayStatus(tosuDir) {
  const baseDir = resolveTosuBaseDir(tosuDir);
  if (!baseDir || !fs.existsSync(baseDir)) {
    return { available: false, installed: false, targetDir: '', ingameOverlayEnabled: null };
  }
  const targetDir = path.join(baseDir, 'static', 'fosu-hud');
  const installed = fs.existsSync(path.join(targetDir, 'index.html')) && fs.existsSync(path.join(targetDir, 'metadata.txt'));
  return {
    available: true,
    installed,
    targetDir,
    ingameOverlayEnabled: checkTosuIngameOverlayEnv(baseDir),
  };
}

/**
 * Copy fosu's tosu-overlay/fosu-hud files into <tosuDir>/static/fosu-hud.
 */
export function installTosuOverlay(tosuDir, overlaySrcDir) {
  const baseDir = resolveTosuBaseDir(tosuDir);
  if (!baseDir || !fs.existsSync(baseDir)) {
    throw new Error(`tosu directory not found: ${tosuDir || '(not set)'}`);
  }
  if (!fs.existsSync(overlaySrcDir)) {
    throw new Error(`Overlay source not found: ${overlaySrcDir}`);
  }

  const targetDir = path.join(baseDir, 'static', 'fosu-hud');
  fs.mkdirSync(targetDir, { recursive: true });

  const entries = fs.readdirSync(overlaySrcDir, { withFileTypes: true });
  const copied = [];
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    fs.copyFileSync(path.join(overlaySrcDir, ent.name), path.join(targetDir, ent.name));
    copied.push(ent.name);
  }

  return {
    installed: true,
    targetDir,
    files: copied,
    ingameOverlayEnabled: checkTosuIngameOverlayEnv(baseDir),
  };
}

function buildCollectionSyncPairs(state) {
  const pairs = [];
  for (const entry of Object.values(state.beatmaps || {})) {
    if (!entry.originalMd5) continue;
    const targets = Object.values(entry.versions || {})
      .filter((v) => v.md5 && (!v.versionPath || fs.existsSync(v.versionPath)))
      .map((v) => v.md5);
    if (targets.length > 0) {
      pairs.push({ sourceHashes: [entry.originalMd5], targetHashes: targets });
    }
  }
  return pairs;
}

/**
 * Inspect whether any generated permanent rate versions are missing from their original beatmap's collections.
 */
export function getCollectionSyncStatus(osuDirOverride) {
  const osuDir = osuDirOverride || loadConfig().osuDir;
  const collectionDbPath = osuDir ? path.join(osuDir, 'collection.db') : '';
  if (!collectionDbPath || !fs.existsSync(collectionDbPath)) {
    return { available: false, pendingCount: 0, pendingCollections: [], pending: [] };
  }
  try {
    const pairs = buildCollectionSyncPairs(loadState());
    const { available, pending, totalCollections } = inspectPendingCollectionSync(collectionDbPath, pairs);
    return {
      available,
      totalCollections,
      pendingCount: pending.length,
      pendingCollections: [...new Set(pending.map((p) => p.collection))],
      pending,
    };
  } catch (err) {
    return { available: false, pendingCount: 0, pendingCollections: [], pending: [], error: err.message };
  }
}

/**
 * Sync generated rate-version MD5s into osu!'s collection.db so rate copies stay in the original beatmap's collections.
 * Defers writing while osu!.exe is running because osu! overwrites collection.db on exit.
 */
export async function syncCollectionsForState(options = {}) {
  const osuDir = options.osuDir || loadConfig().osuDir;
  const collectionDbPath = osuDir ? path.join(osuDir, 'collection.db') : '';
  if (!collectionDbPath || !fs.existsSync(collectionDbPath)) {
    return { available: false, synced: false, pending: false, added: [], osuRunning: false };
  }

  const pairs = buildCollectionSyncPairs(loadState());
  const check = inspectPendingCollectionSync(collectionDbPath, pairs);
  if (!check.available) {
    return { available: false, synced: false, pending: false, added: [], osuRunning: false };
  }
  if (check.pending.length === 0) {
    return { available: true, synced: true, pending: false, added: [], osuRunning: false };
  }

  const running = options.skipOsuCheck ? false : await isOsuRunning();
  if (running) {
    return {
      available: true,
      synced: false,
      pending: true,
      pendingCount: check.pending.length,
      pendingCollections: [...new Set(check.pending.map((p) => p.collection))],
      added: [],
      osuRunning: true,
    };
  }

  const res = syncCollections(collectionDbPath, pairs, BACKUP_DIR);
  return {
    available: true,
    synced: true,
    pending: false,
    added: res.added,
    osuRunning: false,
  };
}

let colWatcherTimer = null;
let colWatcherBusy = false;
let colWatcherSawOsu = false;

/**
 * Watch for osu!.exe to close when collection.db syncs are pending, then flush automatically.
 */
export function startCollectionSyncWatcher(onSynced) {
  if (colWatcherTimer) return;
  colWatcherSawOsu = true;
  colWatcherTimer = setInterval(async () => {
    if (colWatcherBusy) return;
    colWatcherBusy = true;
    try {
      const status = getCollectionSyncStatus();
      if (!status.available || status.pendingCount === 0) {
        stopCollectionSyncWatcher();
        return;
      }
      const running = await isOsuRunning();
      if (running) {
        colWatcherSawOsu = true;
        return;
      }
      if (colWatcherSawOsu) {
        // Give osu!.exe a brief window to finish writing collection.db on shutdown
        await new Promise((r) => setTimeout(r, 2000));
        if (await isOsuRunning()) return;
      }
      const res = await syncCollectionsForState();
      if (res.synced) {
        stopCollectionSyncWatcher();
        if (res.added?.length > 0) {
          console.log(`[fosu] 检测到 osu! 已退出，已自动同步 ${res.added.length} 条倍速谱面到 collection.db`);
        }
        if (typeof onSynced === 'function') onSynced(res);
      }
    } catch {
      // retry on next tick
    } finally {
      colWatcherBusy = false;
    }
  }, 4000);
}

export function stopCollectionSyncWatcher() {
  if (colWatcherTimer) {
    clearInterval(colWatcherTimer);
    colWatcherTimer = null;
  }
  colWatcherSawOsu = false;
}


