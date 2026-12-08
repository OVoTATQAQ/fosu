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
import { logInfo, logWarn } from './logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_DIR = path.join(ROOT_DIR, 'data');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const STAGED_DIR = path.join(DATA_DIR, 'staged');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const CONFIG_PATH = path.join(ROOT_DIR, 'fosu.config.json');
const STATE_PATH = path.join(DATA_DIR, 'state.json');

function ensureDirs() {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  fs.mkdirSync(STAGED_DIR, { recursive: true });
  fs.mkdirSync(TMP_DIR, { recursive: true });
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

/**
 * Parse and clamp autoRateDebounceMs while preserving an explicit 0 value.
 */
export function normalizeDebounceMs(val, fallback = 400) {
  if (val === '' || val === null || val === undefined) return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? Math.max(0, Math.round(n)) : fallback;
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
    autoRate: false,
    autoRateDebounceMs: 400,
    restoreAfterPlay: true,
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
    autoRateDebounceMs: normalizeDebounceMs(saved.autoRateDebounceMs, defaults.autoRateDebounceMs),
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
  const current = loadConfig();
  const next = { ...current, ...patch };
  if (Object.prototype.hasOwnProperty.call(patch, 'autoRateDebounceMs')) {
    next.autoRateDebounceMs = normalizeDebounceMs(patch.autoRateDebounceMs, current.autoRateDebounceMs);
  }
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

/**
 * Look up a beatmap state entry by path, falling back to case-insensitive matching on Windows
 * so drive-letter or folder casing differences (e.g. d:\ vs D:\) never split state entries.
 */
function findBeatmapEntry(state, osuPath) {
  const abs = normalizePath(osuPath);
  const beatmaps = state?.beatmaps || {};
  if (Object.prototype.hasOwnProperty.call(beatmaps, abs)) {
    return { key: abs, entry: beatmaps[abs] };
  }
  if (process.platform === 'win32') {
    const absLower = abs.toLowerCase();
    for (const [k, entry] of Object.entries(beatmaps)) {
      if (
        k.toLowerCase() === absLower ||
        (entry?.originalPath && normalizePath(entry.originalPath).toLowerCase() === absLower)
      ) {
        return { key: k, entry };
      }
    }
  }
  return { key: abs, entry: null };
}

function backupFileFor(osuPath) {
  return path.join(BACKUP_DIR, `${md5(osuPath.toLowerCase())}.osu.bak`);
}

function overrideBackupFileFor(targetPath) {
  return path.join(BACKUP_DIR, `${md5(targetPath.toLowerCase())}.override.bak`);
}

function stagedFileFor(versionPath) {
  return path.join(STAGED_DIR, `${md5(versionPath.toLowerCase())}.osu`);
}

function createAbortError(message = 'Operation aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

/**
 * Apply preserved atime/mtime to a file or directory without throwing on unsupported filesystems.
 */
function applyFileTimes(targetPath, atimeMs, mtimeMs) {
  if (!targetPath || !Number.isFinite(atimeMs) || !Number.isFinite(mtimeMs)) return;
  try {
    fs.utimesSync(targetPath, new Date(atimeMs), new Date(mtimeMs));
  } catch {
    // ignore timestamp restoration errors on read-only/virtual filesystems
  }
}

/**
 * Restore file bytes (if changed) and original atime/mtime so osu!stable's cached
 * DateModified in osu!.db matches and does not trigger an automatic Songs/ refresh.
 */
function restoreFileWithTimes(filePath, expectedBuf, atimeMs, mtimeMs) {
  if (!filePath || !fs.existsSync(filePath)) return false;
  let changed = false;
  const curBuf = fs.readFileSync(filePath);
  if (md5(curBuf) !== md5(expectedBuf)) {
    fs.writeFileSync(filePath, expectedBuf);
    changed = true;
  }
  if (Number.isFinite(atimeMs) && Number.isFinite(mtimeMs)) {
    try {
      const curStat = fs.statSync(filePath);
      if (changed || Math.abs(curStat.mtimeMs - mtimeMs) > 500) {
        applyFileTimes(filePath, atimeMs, mtimeMs);
      }
    } catch {
      // ignore
    }
  }
  return changed;
}

/**
 * Remove a rate audio file if no remaining tracked version of this beatmap uses it
 * and it is not the original beatmap's audio file.
 */
function cleanupUnusedRateAudio(entry, audioPath) {
  if (!audioPath || !fs.existsSync(audioPath)) {
    return { deleted: false, locked: false };
  }
  const targetLower = path.resolve(audioPath).toLowerCase();
  if (entry.originalPath && entry.meta?.audioFilename) {
    const origAudio = path.resolve(path.dirname(entry.originalPath), entry.meta.audioFilename).toLowerCase();
    if (origAudio === targetLower) {
      return { deleted: false, locked: false };
    }
  }
  const audioStillUsed = Object.values(entry.versions || {}).some(
    (v) => v.audioPath && path.resolve(v.audioPath).toLowerCase() === targetLower
  );
  if (audioStillUsed) {
    return { deleted: false, locked: false };
  }
  try {
    fs.unlinkSync(audioPath);
    return { deleted: true, locked: false };
  } catch (err) {
    if (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'ENOENT') {
      return { deleted: false, locked: err.code !== 'ENOENT' };
    }
    throw err;
  }
}

/**
 * Move staged permanent rate .osu copies from data/staged/ into their real Songs/ folder
 * once it is safe to do so (typically after osu! exits).
 * Skips unplayed auto-generated drafts (keepOnExit === false) unless includeUnplayed is true.
 */
function materializeStagedVersions(entry, exceptRateKey = null, options = {}) {
  const { includeUnplayed = false } = options;
  let count = 0;
  const activeTargetLower = entry.overrideTargetPath ? entry.overrideTargetPath.toLowerCase() : null;
  for (const [rk, v] of Object.entries(entry.versions || {})) {
    if (exceptRateKey && rk === exceptRateKey) continue;
    if (!includeUnplayed && v.keepOnExit === false) continue;
    if (!v.stagedPath || !fs.existsSync(v.stagedPath)) {
      if (v.stagedPath) v.stagedPath = null;
      continue;
    }
    if (activeTargetLower && v.versionPath && v.versionPath.toLowerCase() === activeTargetLower) {
      continue;
    }
    if (v.versionPath && fs.existsSync(path.dirname(v.versionPath))) {
      fs.writeFileSync(v.versionPath, fs.readFileSync(v.stagedPath));
      try { fs.unlinkSync(v.stagedPath); } catch {}
      v.stagedPath = null;
      count += 1;
    }
  }
  return count;
}

/**
 * Restore any active in-place override for a beatmap entry (either the original .osu
 * or a highlighted permanent copy that was temporarily overwritten), restoring both
 * original bytes and original file timestamps.
 *
 * By default (`materializeStaged: false`), staged permanent .osu copies remain in
 * data/staged/ so zero new .osu files are written into Songs/ while osu! is running.
 */
function restoreActiveOverride(entry, options = {}) {
  const { materializeStaged = false } = options;
  let didRestore = false;

  if (
    entry.overrideTargetPath &&
    entry.overrideTargetPath.toLowerCase() !== entry.originalPath.toLowerCase()
  ) {
    if (entry.overrideBackupPath && fs.existsSync(entry.overrideBackupPath)) {
      if (fs.existsSync(entry.overrideTargetPath)) {
        const ovBuf = fs.readFileSync(entry.overrideBackupPath);
        restoreFileWithTimes(
          entry.overrideTargetPath,
          ovBuf,
          entry.overrideTargetAtimeMs,
          entry.overrideTargetMtimeMs
        );
        didRestore = true;
      }
      try { fs.unlinkSync(entry.overrideBackupPath); } catch {}
    }
  }

  if (entry.backupPath && fs.existsSync(entry.backupPath) && fs.existsSync(entry.originalPath)) {
    const origBuf = fs.readFileSync(entry.backupPath);
    if (restoreFileWithTimes(entry.originalPath, origBuf, entry.originalAtimeMs, entry.originalMtimeMs)) {
      didRestore = true;
    }
  }

  entry.activeRateKey = null;
  entry.activeRate = 1.0;
  entry.overrideTargetPath = null;
  entry.overrideBackupPath = null;
  entry.overrideTargetAtimeMs = null;
  entry.overrideTargetMtimeMs = null;

  const materialized = materializeStaged ? materializeStagedVersions(entry) : 0;
  return didRestore || materialized > 0;
}

function rateKeyFor(rate, keepPitch, scaleArOd) {
  const r = formatRate(rate);
  const flags = [keepPitch ? 'kp' : 'pt', scaleArOd ? 'sc' : 'raw'].join('_');
  return `${r}x_${flags}`;
}

/**
 * Build the permanent .osu filename inside the same song folder.
 * Handles nested brackets in difficulty names like "[Juliet [Oce]]".
 */
function buildVersionFilename(originalOsuPath, newVersion) {
  const base = path.basename(originalOsuPath, '.osu');
  const safeVersion = sanitizeFilename(newVersion);
  if (base.endsWith(']')) {
    let depth = 0;
    let openIdx = -1;
    for (let i = base.length - 1; i >= 0; i--) {
      if (base[i] === ']') depth += 1;
      else if (base[i] === '[') {
        depth -= 1;
        if (depth === 0) {
          openIdx = i;
          break;
        }
      }
    }
    if (openIdx !== -1) {
      return `${base.slice(0, openIdx)}[${safeVersion}].osu`;
    }
  }
  return `${base} [${safeVersion}].osu`;
}

/**
 * Ensure original .osu is backed up before any in-place modification.
 * Also captures original atime/mtime so restoring preserves osu!.db timestamps.
 * Returns the original Buffer and state entry.
 */
function ensureBackup(state, osuPath) {
  const abs = normalizePath(osuPath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Beatmap file not found: ${abs}`);
  }
  const found = findBeatmapEntry(state, abs);
  const canonicalKey = found.entry ? found.key : abs;
  const canonicalPath = found.entry?.originalPath || canonicalKey;
  let entry = found.entry;
  const bakPath = backupFileFor(canonicalPath);

  if (!entry || !fs.existsSync(bakPath)) {
    const stat = fs.statSync(canonicalPath);
    const origBuf = fs.readFileSync(canonicalPath);
    fs.writeFileSync(bakPath, origBuf);
    const meta = parseOsuMetadata(origBuf.toString('utf8'));
    entry = {
      originalPath: canonicalPath,
      backupPath: bakPath,
      originalMd5: md5(origBuf),
      originalAtimeMs: stat.atimeMs,
      originalMtimeMs: stat.mtimeMs,
      activeRateKey: null,
      activeRate: 1.0,
      meta,
      versions: entry?.versions || {},
    };
    state.beatmaps[canonicalKey] = entry;
    saveState(state);
    return { origBuf, entry };
  }

  // Backfill timestamps for legacy state entries if the file on disk is still un-overridden
  if (!Number.isFinite(entry.originalMtimeMs) && !entry.activeRateKey && !entry.overrideTargetPath) {
    try {
      const diskBuf = fs.readFileSync(canonicalPath);
      if (md5(diskBuf) === entry.originalMd5) {
        const stat = fs.statSync(canonicalPath);
        entry.originalAtimeMs = stat.atimeMs;
        entry.originalMtimeMs = stat.mtimeMs;
        saveState(state);
      }
    } catch {
      // ignore
    }
  }

  const origBuf = fs.readFileSync(bakPath);
  return { origBuf, entry };
}

/**
 * Apply a rate change to a beatmap:
 * 1. Backs up original .osu (once) along with its original timestamps.
 * 2. Generates rate-adjusted audio file in the same folder (cached if exists, abortable via options.signal).
 * 3. Creates the deterministic .osu content.
 * 4. In in-place mode, overwrites the active target .osu immediately for zero-F5 play and stages
 *    any new permanent rate copy in data/staged/ so zero new .osu files appear in Songs/ while osu! runs.
 *    Permanent copies are materialized into Songs/ when finalizeStagedVersions() runs after osu! exits.
 */
export async function applyRate(osuPath, rate, options = {}) {
  const startedAt = Date.now();
  const abs = normalizePath(osuPath);
  const numRate = Number(rate);
  if (!Number.isFinite(numRate) || numRate < 0.25 || numRate > 4.0) {
    throw new Error('Rate must be between 0.25 and 4.00');
  }

  const rateStr = formatRate(numRate);
  if (rateStr === '1.00') {
    return restoreBeatmap(abs, { materializeStaged: false });
  }

  const signal = options.signal;
  if (signal?.aborted) throw createAbortError();

  const keepPitch = Boolean(options.keepPitch);
  const inPlace = options.inPlace !== false;
  const autoGenerated = Boolean(options.autoGenerated);

  const initialState = loadState();
  const { origBuf, entry: initialEntry } = ensureBackup(initialState, abs);
  const canonicalAbs = initialEntry.originalPath || abs;
  const origContent = origBuf.toString('utf8');
  const meta = parseOsuMetadata(origContent);
  const scaleArOd = Boolean(options.scaleArOd) && meta.mode !== 3;

  if (!meta.audioFilename) {
    throw new Error('Original .osu is missing AudioFilename');
  }

  const dir = path.dirname(canonicalAbs);
  let dirStat = null;
  try {
    dirStat = fs.statSync(dir);
  } catch {
    // ignore
  }
  const origAudioPath = path.join(dir, meta.audioFilename);
  if (!fs.existsSync(origAudioPath)) {
    throw new Error(`Audio file not found: ${origAudioPath}`);
  }

  ensureDirs();
  const newAudioFilename = getRateAudioFilename(meta.audioFilename, numRate, keepPitch);
  const newAudioPath = path.join(dir, newAudioFilename);
  const audioResult = await generateRateAudio(origAudioPath, newAudioPath, numRate, keepPitch, {
    signal,
    tempDir: TMP_DIR,
  });

  if (signal?.aborted) throw createAbortError();

  // Reload state after async ffmpeg finishes so concurrent restores/updates are preserved
  const state = loadState();
  const { entry } = ensureBackup(state, canonicalAbs);

  const transformed = transformOsu(origContent, {
    rate: numRate,
    newAudioFilename,
    scaleArOd,
    keepPitch,
  });

  const key = rateKeyFor(numRate, keepPitch, scaleArOd);
  const existingVer = entry.versions[key];
  const versionFilename = existingVer?.versionFilename || buildVersionFilename(canonicalAbs, transformed.newVersion);
  const versionPath = existingVer?.versionPath || path.join(dir, versionFilename);

  const hasMatchingDiskCopy =
    fs.existsSync(versionPath) &&
    (() => {
      try {
        return md5(fs.readFileSync(versionPath)) === transformed.hash;
      } catch {
        return false;
      }
    })();

  const existedBefore = Boolean(
    existingVer?.keepOnExit === true ||
    existingVer?.played ||
    fs.existsSync(versionPath) ||
    (existingVer?.stagedPath && fs.existsSync(existingVer.stagedPath) && existingVer.keepOnExit !== false)
  );
  const keepOnExit = autoGenerated ? existedBefore : true;
  const played = Boolean(existingVer?.played);

  // Resolve which file osu! currently has highlighted for in-place overwrite
  const requestedTarget = options.inPlaceTargetPath ? normalizePath(options.inPlaceTargetPath) : canonicalAbs;
  const targetPath = fs.existsSync(requestedTarget) ? requestedTarget : canonicalAbs;

  // Enforce a single active in-place override across all beatmaps without materializing
  // staged .osu copies into Songs/ mid-session (prevents osu! auto-refresh).
  const autoRestored = [];
  if (inPlace) {
    for (const [otherAbs, otherEntry] of Object.entries(state.beatmaps)) {
      if (otherAbs.toLowerCase() === canonicalAbs.toLowerCase()) continue;
      if (otherEntry.activeRateKey || otherEntry.overrideTargetPath) {
        if (restoreActiveOverride(otherEntry, { materializeStaged: false })) {
          autoRestored.push(otherAbs);
        }
      }
    }
  }

  let appliedInPlace = false;
  let overrideTarget = null;
  let stagedPath = null;

  if (!inPlace) {
    // Non-in-place mode: write permanent version directly to Songs/
    if (
      entry.overrideTargetPath &&
      entry.overrideTargetPath.toLowerCase() === versionPath.toLowerCase()
    ) {
      restoreActiveOverride(entry, { materializeStaged: false });
    }
    fs.writeFileSync(versionPath, transformed.buffer);
    if (existingVer?.stagedPath && fs.existsSync(existingVer.stagedPath)) {
      try { fs.unlinkSync(existingVer.stagedPath); } catch {}
    }
  } else if (targetPath.toLowerCase() === versionPath.toLowerCase()) {
    // User is already highlighting this exact permanent version file; write directly, no extra override needed
    if (entry.overrideTargetPath) {
      restoreActiveOverride(entry, { materializeStaged: false });
    }
    fs.writeFileSync(versionPath, transformed.buffer);
    if (existingVer?.stagedPath && fs.existsSync(existingVer.stagedPath)) {
      try { fs.unlinkSync(existingVer.stagedPath); } catch {}
    }
    appliedInPlace = true;
    overrideTarget = versionPath;
  } else {
    // In-place override of original (or another highlighted file):
    // Keep any newly generated permanent .osu staged in data/staged/ until osu! exits so
    // Songs/ gets zero file creations or deletions during gameplay.
    if (
      entry.overrideTargetPath &&
      entry.overrideTargetPath.toLowerCase() !== targetPath.toLowerCase()
    ) {
      restoreActiveOverride(entry, { materializeStaged: false });
    }

    if (targetPath.toLowerCase() !== canonicalAbs.toLowerCase()) {
      const ovBak = overrideBackupFileFor(targetPath);
      const alreadyBacked =
        entry.overrideTargetPath &&
        entry.overrideTargetPath.toLowerCase() === targetPath.toLowerCase() &&
        entry.overrideBackupPath &&
        fs.existsSync(entry.overrideBackupPath);
      if (!alreadyBacked) {
        const targetStat = fs.statSync(targetPath);
        fs.writeFileSync(ovBak, fs.readFileSync(targetPath));
        entry.overrideBackupPath = ovBak;
        entry.overrideTargetAtimeMs = targetStat.atimeMs;
        entry.overrideTargetMtimeMs = targetStat.mtimeMs;
      }
    } else {
      entry.overrideBackupPath = null;
      entry.overrideTargetAtimeMs = null;
      entry.overrideTargetMtimeMs = null;
    }

    if (hasMatchingDiskCopy) {
      // Permanent copy is already finalized on disk from an earlier session; leave it untouched
      // so we don't delete a .osu file from Songs/ while osu! is running.
      if (existingVer?.stagedPath && fs.existsSync(existingVer.stagedPath)) {
        try { fs.unlinkSync(existingVer.stagedPath); } catch {}
      }
      stagedPath = null;
    } else {
      stagedPath = stagedFileFor(versionPath);
      fs.writeFileSync(stagedPath, transformed.buffer);
    }

    fs.writeFileSync(targetPath, transformed.buffer);
    // Preserve the target .osu's original mtime even while overridden so osu!stable's
    // BeatmapManager sees an unchanged DateModified when exiting gameplay.
    if (targetPath.toLowerCase() === canonicalAbs.toLowerCase()) {
      applyFileTimes(targetPath, entry.originalAtimeMs, entry.originalMtimeMs);
    } else {
      applyFileTimes(targetPath, entry.overrideTargetAtimeMs, entry.overrideTargetMtimeMs);
    }
    if (dirStat) {
      applyFileTimes(dir, dirStat.atimeMs, dirStat.mtimeMs);
    }
    entry.overrideTargetPath = targetPath;
    entry.activeRateKey = key;
    entry.activeRate = Number(rateStr);
    appliedInPlace = true;
    overrideTarget = targetPath;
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
    stagedPath,
    audioFilename: newAudioFilename,
    audioPath: newAudioPath,
    autoGenerated,
    keepOnExit,
    played,
    lastPlayedAt: existingVer?.lastPlayedAt || null,
    updatedAt: new Date().toISOString(),
  };

  saveState(state);

  let collectionSync = { collections: [], synced: false, pending: false, osuRunning: false, addedCount: 0 };
  if (options.syncCollections !== false && keepOnExit) {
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
      logWarn('collection', 'sync_after_apply_error', { error: err });
    }
  }

  const result = {
    originalPath: canonicalAbs,
    originalMd5: entry.originalMd5,
    inPlace: appliedInPlace,
    overrideTargetPath: overrideTarget,
    activeRate: entry.activeRate,
    activeRateKey: entry.activeRateKey,
    audioCached: audioResult.cached,
    staged: Boolean(stagedPath),
    autoGenerated,
    keepOnExit,
    autoRestored,
    collectionSync,
    version: entry.versions[key],
  };

  logInfo('manager', 'apply_rate', {
    rate: Number(rateStr),
    keepPitch,
    scaleArOd,
    inPlace: appliedInPlace,
    staged: Boolean(stagedPath),
    autoGenerated,
    keepOnExit,
    audioCached: audioResult.cached,
    originalFile: path.basename(canonicalAbs),
    overrideTargetFile: overrideTarget ? path.basename(overrideTarget) : null,
    versionFilename,
    originalMd5: entry.originalMd5.slice(0, 8),
    versionMd5: transformed.hash.slice(0, 8),
    autoRestoredCount: autoRestored.length,
    collectionSync,
    durationMs: Date.now() - startedAt,
  });

  return result;
}

/**
 * Mark the currently active rate version on a beatmap as played so exit finalization
 * materializes it permanently into Songs/ and syncs it to collection.db.
 */
export function markActiveVersionPlayed(osuPath) {
  if (!osuPath) return { marked: false };
  const abs = normalizePath(osuPath);
  const absLower = abs.toLowerCase();
  const state = loadState();
  let { entry } = findBeatmapEntry(state, abs);
  if (!entry) {
    entry = Object.values(state.beatmaps).find(
      (e) =>
        (e.originalPath && e.originalPath.toLowerCase() === absLower) ||
        (e.overrideTargetPath && e.overrideTargetPath.toLowerCase() === absLower)
    );
  }
  if (!entry || !entry.activeRateKey) {
    return { marked: false };
  }
  const ver = entry.versions?.[entry.activeRateKey];
  if (!ver) return { marked: false };

  const wasPlayed = Boolean(ver.played);
  const wasKept = ver.keepOnExit !== false;
  ver.played = true;
  ver.keepOnExit = true;
  ver.lastPlayedAt = new Date().toISOString();
  // During gameplay osu!stable updates its in-memory osu!.db cache for original.osu to the
  // scaled MD5/diff name; after osu! exits we bump original.osu's mtime so next startup
  // re-hashes original.osu cleanly back to 1.00x without triggering any mid-session refresh.
  entry.needsOsuDbRefresh = true;
  saveState(state);

  if (!wasPlayed || !wasKept) {
    logInfo('manager', 'mark_version_played', {
      originalFile: path.basename(entry.originalPath),
      rateKey: ver.rateKey,
      rate: ver.rate,
      autoGenerated: Boolean(ver.autoGenerated),
    });
  }
  return {
    marked: true,
    originalPath: entry.originalPath,
    rateKey: ver.rateKey,
    rate: ver.rate,
  };
}

/**
 * Return a summary of staged rate copies currently waiting in data/staged/ for exit finalization.
 */
export function getPendingStagedSummary() {
  const state = loadState();
  const items = [];
  let keptCount = 0;
  let discardableCount = 0;
  let refreshCount = 0;
  for (const entry of Object.values(state.beatmaps || {})) {
    if (entry.needsOsuDbRefresh) refreshCount += 1;
    for (const v of Object.values(entry.versions || {})) {
      if (v.stagedPath && fs.existsSync(v.stagedPath)) {
        const keepOnExit = v.keepOnExit !== false;
        if (keepOnExit) keptCount += 1;
        else discardableCount += 1;
        items.push({
          originalPath: entry.originalPath,
          originalFile: path.basename(entry.originalPath),
          rateKey: v.rateKey,
          rate: v.rate,
          rateLabel: v.rateLabel,
          versionFilename: v.versionFilename,
          keepOnExit,
          played: Boolean(v.played),
          autoGenerated: Boolean(v.autoGenerated),
        });
      }
    }
  }
  return {
    totalStaged: items.length,
    keptCount,
    discardableCount,
    refreshCount,
    items,
  };
}

/**
 * Restore any overridden .osu bytes and timestamps from backup.
 * By default (`materializeStaged: false`), staged permanent copies stay in data/staged/
 * until finalizeStagedVersions() runs after osu! exits.
 */
export function restoreBeatmap(osuPath, options = {}) {
  const { materializeStaged = false } = options;
  const abs = normalizePath(osuPath);
  const state = loadState();
  const { entry } = findBeatmapEntry(state, abs);
  if (!entry || !fs.existsSync(entry.backupPath)) {
    return { restored: false, originalPath: entry?.originalPath || abs, message: 'No backup needed (already original)' };
  }

  const canonicalPath = entry.originalPath || abs;
  const hadActive = Boolean(entry.activeRateKey || entry.overrideTargetPath);
  const prevTarget = entry.overrideTargetPath || canonicalPath;
  const didRestore = restoreActiveOverride(entry, { materializeStaged });
  saveState(state);

  const restored = didRestore || hadActive;
  if (restored) {
    logInfo('manager', 'restore_beatmap', {
      originalFile: path.basename(canonicalPath),
      prevTargetFile: path.basename(prevTarget),
      originalMd5: entry.originalMd5.slice(0, 8),
      materializeStaged,
      keptVersions: Object.keys(entry.versions).length,
    });
  }

  return {
    restored,
    originalPath: canonicalPath,
    originalMd5: entry.originalMd5,
    activeRate: 1.0,
    activeRateKey: null,
    keptVersions: Object.keys(entry.versions).length,
  };
}

/**
 * Restore all beatmaps that currently have an active in-place override.
 * By default (`materializeStaged: false`), staged permanent copies remain in data/staged/.
 */
export function restoreAll(options = {}) {
  const { materializeStaged = false } = options;
  const state = loadState();
  const restored = [];
  for (const [abs, entry] of Object.entries(state.beatmaps)) {
    const hasStaged = materializeStaged && Object.values(entry.versions || {}).some((v) => v.stagedPath);
    if (entry.activeRateKey || entry.overrideTargetPath || hasStaged) {
      const hadActive = Boolean(entry.activeRateKey || entry.overrideTargetPath);
      const changed = restoreActiveOverride(entry, { materializeStaged });
      if (changed || hadActive) {
        restored.push(abs);
      }
    }
  }
  if (restored.length > 0) {
    saveState(state);
    logInfo('manager', 'restore_all', {
      count: restored.length,
      materializeStaged,
      files: restored.map((p) => path.basename(p)),
    });
  }
  return restored;
}

/**
 * Safe exit-time finalization (call only when osu!.exe is NOT running):
 * 1. Restores any remaining active overrides (bytes + original timestamps).
 * 2. Materializes staged permanent copies marked keepOnExit !== false (played or manual) into Songs/.
 * 3. Discards unplayed auto-generated staged drafts (keepOnExit === false) and cleans up their unused audio.
 * 4. Touches restored original .osu mtime for beatmaps actually played while overridden so next
 *    osu! startup refreshes osu!.db's cached diff/MD5 back to 1.00x (zero duplicate 1.20x labels).
 */
export function finalizeStagedVersions() {
  const state = loadState();
  const restored = [];
  const materialized = [];
  const discarded = [];
  const audioCleaned = [];
  const refreshedOriginals = [];
  let dirty = false;

  for (const [abs, entry] of Object.entries(state.beatmaps)) {
    if (entry.activeRateKey || entry.overrideTargetPath) {
      restoreActiveOverride(entry, { materializeStaged: false });
      restored.push(abs);
      dirty = true;
    }

    let materializedPlayed = false;
    for (const [rk, v] of Object.entries(entry.versions || {})) {
      if (!v.stagedPath) continue;
      dirty = true;
      const stagedExists = fs.existsSync(v.stagedPath);

      if (v.keepOnExit === false) {
        if (stagedExists) {
          try { fs.unlinkSync(v.stagedPath); } catch {}
        }
        delete entry.versions[rk];
        discarded.push({
          originalPath: abs,
          rateKey: rk,
          versionFilename: v.versionFilename,
        });
        const audioRes = cleanupUnusedRateAudio(entry, v.audioPath);
        if (audioRes.deleted) {
          audioCleaned.push(v.audioPath);
        }
        continue;
      }

      if (stagedExists && v.versionPath && fs.existsSync(path.dirname(v.versionPath))) {
        fs.writeFileSync(v.versionPath, fs.readFileSync(v.stagedPath));
        try { fs.unlinkSync(v.stagedPath); } catch {}
        v.stagedPath = null;
        if (v.played) materializedPlayed = true;
        materialized.push({
          originalPath: abs,
          rateKey: rk,
          versionPath: v.versionPath,
        });
      } else {
        v.stagedPath = null;
      }
    }

    if ((entry.needsOsuDbRefresh || materializedPlayed) && fs.existsSync(entry.originalPath)) {
      const prevMtime = Number.isFinite(entry.originalMtimeMs) ? entry.originalMtimeMs : 0;
      const nowMs = Math.max(Date.now(), prevMtime + 2000);
      applyFileTimes(entry.originalPath, nowMs, nowMs);
      entry.originalAtimeMs = nowMs;
      entry.originalMtimeMs = nowMs;
      entry.needsOsuDbRefresh = false;
      refreshedOriginals.push(abs);
      dirty = true;
    } else if (entry.needsOsuDbRefresh) {
      entry.needsOsuDbRefresh = false;
      dirty = true;
    }
  }

  if (dirty) {
    saveState(state);
    logInfo('manager', 'finalize_staged', {
      restoredCount: restored.length,
      materializedCount: materialized.length,
      discardedCount: discarded.length,
      audioCleanedCount: audioCleaned.length,
      refreshedOriginalsCount: refreshedOriginals.length,
    });
  }

  // Clean up any stray ffmpeg scratch files in data/tmp/
  if (fs.existsSync(TMP_DIR)) {
    try {
      for (const name of fs.readdirSync(TMP_DIR)) {
        if (name.startsWith('fosu_audio_')) {
          try { fs.unlinkSync(path.join(TMP_DIR, name)); } catch {}
        }
      }
    } catch {
      // ignore
    }
  }

  return {
    restored,
    materialized,
    discarded,
    audioCleaned,
    refreshedOriginals,
  };
}

/**
 * Delete a generated permanent rate version (.osu and its audio if no other version uses it).
 * If it is currently active in-place or being used as an override target, restores first.
 */
export function deleteRateVersion(osuPath, rateKey) {
  const abs = normalizePath(osuPath);
  const state = loadState();
  const { entry } = findBeatmapEntry(state, abs);
  if (!entry || !entry.versions[rateKey]) {
    throw new Error(`Rate version not found: ${rateKey}`);
  }

  const canonicalPath = entry.originalPath || abs;
  const targetVer = entry.versions[rateKey];
  const isOverrideTarget =
    entry.overrideTargetPath &&
    targetVer.versionPath &&
    entry.overrideTargetPath.toLowerCase() === targetVer.versionPath.toLowerCase();

  if (entry.activeRateKey === rateKey || isOverrideTarget) {
    restoreBeatmap(canonicalPath);
  }

  const freshState = loadState();
  const { entry: freshEntry } = findBeatmapEntry(freshState, canonicalPath);
  const ver = freshEntry.versions[rateKey];
  if (ver.stagedPath && fs.existsSync(ver.stagedPath)) {
    try { fs.unlinkSync(ver.stagedPath); } catch {}
  }
  if (ver.versionPath && fs.existsSync(ver.versionPath)) {
    fs.unlinkSync(ver.versionPath);
  }
  delete freshEntry.versions[rateKey];

  const audioRes = cleanupUnusedRateAudio(freshEntry, ver.audioPath);
  const audioDeleted = audioRes.deleted;
  const audioLocked = audioRes.locked;

  saveState(freshState);
  logInfo('manager', 'delete_version', {
    originalFile: path.basename(canonicalPath),
    rateKey,
    audioDeleted,
    audioLocked,
  });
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
  const { entry } = findBeatmapEntry(state, abs);
  const canonicalPath = entry?.originalPath || abs;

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
        .map((v) => {
          const isStaged = Boolean(v.stagedPath && fs.existsSync(v.stagedPath));
          return { ...v, exists: fs.existsSync(v.versionPath) || isStaged, staged: isStaged };
        })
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
    path: canonicalPath,
    folder: path.dirname(canonicalPath),
    filename: path.basename(canonicalPath),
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
  const beatmapsByLower = new Map();
  for (const [k, entry] of Object.entries(state.beatmaps)) {
    beatmapsByLower.set(k.toLowerCase(), entry);
    if (entry.originalPath) {
      beatmapsByLower.set(normalizePath(entry.originalPath).toLowerCase(), entry);
    }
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
        const normalizedFull = normalizePath(fullPath);
        const entry =
          state.beatmaps[normalizedFull] ||
          (process.platform === 'win32' ? beatmapsByLower.get(normalizedFull.toLowerCase()) : null);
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
    .filter((e) => e.activeRateKey || e.overrideTargetPath)
    .map((e) => ({
      originalPath: e.originalPath,
      overrideTargetPath: e.overrideTargetPath || e.originalPath,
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
 * Recursively list all files inside an overlay directory as relative paths (POSIX-style).
 */
function listOverlayFiles(rootDir, prefix = '') {
  const out = [];
  const entries = fs.readdirSync(rootDir, { withFileTypes: true });
  for (const ent of entries) {
    const rel = prefix ? `${prefix}/${ent.name}` : ent.name;
    const full = path.join(rootDir, ent.name);
    if (ent.isDirectory()) {
      out.push(...listOverlayFiles(full, rel));
    } else if (ent.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

/**
 * Copy fosu's tosu-overlay/fosu-hud files (including nested assets) into <tosuDir>/static/fosu-hud.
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

  const relFiles = listOverlayFiles(overlaySrcDir);
  for (const rel of relFiles) {
    const src = path.join(overlaySrcDir, rel);
    const dst = path.join(targetDir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }

  return {
    installed: true,
    targetDir,
    files: relFiles,
    ingameOverlayEnabled: checkTosuIngameOverlayEnv(baseDir),
  };
}

/**
 * If fosu-hud is already installed in <tosuDir>/static/fosu-hud, sync any updated files from overlaySrcDir.
 */
export function refreshInstalledTosuOverlay(tosuDir, overlaySrcDir) {
  const status = getTosuOverlayStatus(tosuDir);
  if (!status.installed || !fs.existsSync(overlaySrcDir)) {
    return { updated: false, files: [] };
  }
  const relFiles = listOverlayFiles(overlaySrcDir);
  const updatedFiles = [];
  for (const rel of relFiles) {
    const src = path.join(overlaySrcDir, rel);
    const dst = path.join(status.targetDir, rel);
    const srcBuf = fs.readFileSync(src);
    const same = fs.existsSync(dst) && Buffer.compare(srcBuf, fs.readFileSync(dst)) === 0;
    if (!same) {
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, srcBuf);
      updatedFiles.push(rel);
    }
  }
  return { updated: updatedFiles.length > 0, files: updatedFiles, targetDir: status.targetDir };
}

function buildCollectionSyncPairs(state) {
  const pairs = [];
  for (const entry of Object.values(state.beatmaps || {})) {
    const family = [];
    if (entry.originalMd5) family.push(entry.originalMd5);
    for (const v of Object.values(entry.versions || {})) {
      const hasDisk = !v.versionPath || fs.existsSync(v.versionPath);
      const hasKeptStaged = Boolean(v.stagedPath && fs.existsSync(v.stagedPath) && v.keepOnExit !== false);
      if (v.md5 && (hasDisk || hasKeptStaged)) {
        family.push(v.md5);
      }
    }
    const unique = [...new Set(family.map((h) => h.toLowerCase()))];
    if (unique.length > 1) {
      pairs.push({ sourceHashes: unique, targetHashes: unique });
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
  logInfo('collection', 'sync_collections', {
    addedCount: res.added.length,
    collections: [...new Set(res.added.map((a) => a.collection))],
  });
  return {
    available: true,
    synced: true,
    pending: false,
    added: res.added,
    osuRunning: false,
  };
}

let osuWatcherTimer = null;
let osuWatcherBusy = false;
let osuWatcherSawOsu = false;
let osuWatcherCallback = null;

/**
 * Watch for osu!.exe to close when active in-place overrides or pending collection.db syncs exist.
 * Once osu! exits (after a brief settle delay), restores overrides, materializes staged permanent
 * .osu copies into Songs/, and flushes pending collection.db entries.
 */
export function startOsuExitWatcher(onAfterExit, options = {}) {
  if (typeof onAfterExit === 'function') {
    osuWatcherCallback = onAfterExit;
  }
  if (options.assumeOsuRunning) {
    osuWatcherSawOsu = true;
  }
  if (osuWatcherTimer) return;

  const checkTick = async () => {
    if (osuWatcherBusy) return;
    osuWatcherBusy = true;
    try {
      const hasOverrides = getActiveOverrides().length > 0;
      const stagedSummary = getPendingStagedSummary();
      const hasPendingStaged = stagedSummary.totalStaged > 0 || stagedSummary.refreshCount > 0;
      const colStatus = getCollectionSyncStatus();
      const hasPendingCols = colStatus.available && colStatus.pendingCount > 0;

      if (!hasOverrides && !hasPendingStaged && !hasPendingCols) {
        stopOsuExitWatcher();
        return;
      }

      const running = await isOsuRunning();
      if (running) {
        osuWatcherSawOsu = true;
        return;
      }

      // If osu! was never running (user prepared an override before launching osu!),
      // don't undo their override—only sync collection.db if pending.
      if (!osuWatcherSawOsu) {
        if (hasPendingCols) {
          const res = await syncCollectionsForState();
          if (res.synced && res.added?.length > 0) {
            console.log(`[fosu] 已自动同步 ${res.added.length} 条倍速谱面到 collection.db`);
          }
        }
        return;
      }

      // Give osu!.exe a brief window to finish writing osu!.db / collection.db on shutdown
      await new Promise((r) => setTimeout(r, 2000));
      if (await isOsuRunning()) return;

      const finalized = finalizeStagedVersions();
      if (
        finalized.restored.length > 0 ||
        finalized.materialized.length > 0 ||
        finalized.discarded.length > 0 ||
        finalized.refreshedOriginals.length > 0
      ) {
        console.log(
          `[fosu] 检测到 osu! 已退出，已整理完成：还原原谱 ${finalized.restored.length} 个，` +
          `写入倍速副本 ${finalized.materialized.length} 个，清理未游玩草稿 ${finalized.discarded.length} 个` +
          `${finalized.refreshedOriginals.length ? `，刷新原谱时间戳 ${finalized.refreshedOriginals.length} 个` : ''}`
        );
      }

      const colRes = await syncCollectionsForState();
      if (colRes.synced && colRes.added?.length > 0) {
        console.log(`[fosu] 检测到 osu! 已退出，已自动同步 ${colRes.added.length} 条倍速谱面到 collection.db`);
      }
      logInfo('watcher', 'osu_exit_cleanup', {
        restoredCount: finalized.restored.length,
        materializedCount: finalized.materialized.length,
        discardedCount: finalized.discarded.length,
        audioCleanedCount: finalized.audioCleaned.length,
        refreshedOriginalsCount: finalized.refreshedOriginals.length,
        collectionAddedCount: colRes.added?.length || 0,
      });

      const cb = osuWatcherCallback;
      stopOsuExitWatcher();
      if (typeof cb === 'function') {
        cb({ restored: finalized.restored, finalized, collectionSync: colRes });
      }
    } catch (err) {
      logWarn('watcher', 'osu_exit_tick_error', { error: err });
    } finally {
      osuWatcherBusy = false;
    }
  };

  checkTick();
  osuWatcherTimer = setInterval(checkTick, 4000);
}

export function stopOsuExitWatcher() {
  if (osuWatcherTimer) {
    clearInterval(osuWatcherTimer);
    osuWatcherTimer = null;
  }
  osuWatcherSawOsu = false;
  osuWatcherCallback = null;
}

export const startCollectionSyncWatcher = startOsuExitWatcher;
export const stopCollectionSyncWatcher = stopOsuExitWatcher;


