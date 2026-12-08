import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { md5 } from './osuParser.js';
import { loadConfig, loadState } from './manager.js';
import { computePendingCollectionAdds, parseCollectionDb } from './collectionDb.js';
import { getLogFilePath, getRecentLogs } from './logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_STAGED_DIR = path.resolve(__dirname, '..', 'data', 'staged');

/**
 * Read-only parser for osu!.db, extracting only entries matching targetFolders (lowercase relative folder paths).
 */
export function readOsuDbForFolders(osuDbPath, targetFolders) {
  const map = new Map();
  if (!osuDbPath || !fs.existsSync(osuDbPath) || !targetFolders || targetFolders.size === 0) {
    return { available: false, version: null, entries: map };
  }

  const buf = fs.readFileSync(osuDbPath);
  let off = 0;
  const readStr = () => {
    const flag = buf[off++];
    if (flag === 0x00) return '';
    if (flag !== 0x0b) {
      throw new Error(`Unexpected osu!.db string flag 0x${flag?.toString(16)} at offset ${off - 1}`);
    }
    let len = 0;
    let shift = 0;
    while (true) {
      const b = buf[off++];
      len |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    const s = buf.subarray(off, off + len).toString('utf8');
    off += len;
    return s;
  };

  const version = buf.readInt32LE(off);
  off += 4;
  off += 4 + 1 + 8; // folderCount, unlocked, unlockDate
  readStr(); // playerName
  const bmCount = buf.readInt32LE(off);
  off += 4;

  const starPairSize = version >= 20250107 ? 10 : 14;

  for (let i = 0; i < bmCount; i++) {
    if (version < 20191106) off += 4;
    readStr(); // artist
    readStr(); // artistU
    readStr(); // title
    readStr(); // titleU
    readStr(); // creator
    const diff = readStr();
    readStr(); // audio
    const hash = readStr().toLowerCase();
    const osuFile = readStr();
    off += 1 + 6 + 8; // status, circles/sliders/spinners, modTime
    off += version < 20140609 ? 4 : 16; // AR/CS/HP/OD
    off += 8; // sliderVelocity
    if (version >= 20140609) {
      for (let m = 0; m < 4; m++) {
        const k = buf.readInt32LE(off);
        off += 4 + k * starPairSize;
      }
    }
    off += 12; // drain, total, preview
    const tpCount = buf.readInt32LE(off);
    off += 4 + tpCount * 17;
    const bmId = buf.readInt32LE(off);
    const setId = buf.readInt32LE(off + 4);
    off += 12 + 4 + 2 + 4 + 1; // ids, grades, localOffset, stackLeniency, mode
    readStr(); // source
    readStr(); // tags
    off += 2; // onlineOffset
    readStr(); // titleFont
    off += 1 + 8 + 1; // unplayed, lastPlayed, isOsz2
    const folder = readStr();
    off += 8 + 5; // lastChecked, ignoreFlags
    if (version < 20140609) off += 2;
    off += 4 + 1; // lastModTime, maniaScrollSpeed

    const folderNorm = folder.replace(/\//g, '\\').toLowerCase();
    if (targetFolders.has(folderNorm)) {
      map.set(`${folderNorm}|${osuFile.toLowerCase()}`, {
        folder,
        osuFile,
        diff,
        md5: hash,
        bmId,
        setId,
      });
    }
  }

  return { available: true, version, entries: map };
}

function fileMd5Safe(filePath) {
  try {
    return md5(fs.readFileSync(filePath));
  } catch {
    return null;
  }
}

/**
 * Run read-only integrity & health diagnostics across fosu state, Songs folders, osu!.db,
 * collection.db, staged files, and recent JSONL logs.
 */
export function runDiagnostics(options = {}) {
  const cfg = options.config || loadConfig();
  const osuDir = options.osuDir !== undefined ? options.osuDir : cfg.osuDir;
  const songsDir = options.songsDir !== undefined
    ? options.songsDir
    : (cfg.songsDir || (osuDir ? path.join(osuDir, 'Songs') : ''));
  const state = options.state || loadState();
  const stagedDir = options.stagedDir !== undefined ? options.stagedDir : DEFAULT_STAGED_DIR;

  const issues = [];
  const addIssue = (severity, code, message, details = {}) => {
    issues.push({ severity, code, message, ...details });
  };

  const entries = Object.values(state.beatmaps || {});
  const trackedFolders = new Set();
  const trackedRelFolders = new Set();
  const referencedStaged = new Set();
  const activeOverrideTargets = new Set();
  const collectionPairs = [];
  let totalVersions = 0;
  let activeOverrides = 0;
  let stagedTotal = 0;
  let stagedKept = 0;

  for (const entry of entries) {
    const origPath = entry.originalPath;
    if (!origPath) continue;
    const folder = path.dirname(origPath);
    trackedFolders.add(folder);
    if (songsDir) {
      const rel = path.relative(songsDir, folder).replace(/\//g, '\\').toLowerCase();
      if (rel && !rel.startsWith('..')) trackedRelFolders.add(rel);
    }

    const isActive = Boolean(entry.activeRateKey || entry.overrideTargetPath);
    if (isActive) {
      activeOverrides += 1;
      activeOverrideTargets.add(path.resolve(entry.overrideTargetPath || origPath).toLowerCase());
      addIssue('info', 'active_override', `Beatmap currently has active in-place override (${entry.activeRate}x)`, {
        file: path.basename(origPath),
        activeRateKey: entry.activeRateKey,
        overrideTarget: entry.overrideTargetPath ? path.basename(entry.overrideTargetPath) : null,
      });
    }

    if (!fs.existsSync(origPath)) {
      addIssue('error', 'missing_original', 'Tracked original .osu file is missing on disk', {
        path: origPath,
      });
    } else if (!isActive && entry.originalMd5) {
      const actualMd5 = fileMd5Safe(origPath);
      if (actualMd5 && actualMd5 !== entry.originalMd5) {
        addIssue('error', 'original_md5_mismatch', 'Original .osu on disk does not match backed-up originalMd5 while no override is active', {
          file: path.basename(origPath),
          expectedMd5: entry.originalMd5.slice(0, 8),
          actualMd5: actualMd5.slice(0, 8),
        });
      }
    }

    if (entry.backupPath && !fs.existsSync(entry.backupPath)) {
      addIssue('error', 'missing_backup', 'Original .osu backup file is missing', {
        file: path.basename(origPath),
        backupPath: entry.backupPath,
      });
    }

    const family = [];
    if (entry.originalMd5) family.push(entry.originalMd5.toLowerCase());

    for (const v of Object.values(entry.versions || {})) {
      totalVersions += 1;
      const hasDisk = Boolean(v.versionPath && fs.existsSync(v.versionPath));
      const hasStaged = Boolean(v.stagedPath && fs.existsSync(v.stagedPath));
      if (v.stagedPath) referencedStaged.add(path.resolve(v.stagedPath).toLowerCase());
      if (hasStaged) {
        stagedTotal += 1;
        if (v.keepOnExit !== false) stagedKept += 1;
      }

      if (hasDisk || hasStaged) {
        if (v.md5 && (hasDisk || v.keepOnExit !== false)) {
          family.push(v.md5.toLowerCase());
        }
      } else {
        addIssue('warn', 'missing_version_file', 'Tracked rate version .osu is missing from both Songs/ and data/staged/', {
          file: v.versionFilename || v.rateKey,
          rateKey: v.rateKey,
        });
      }

      const isOverrideTarget = Boolean(
        entry.overrideTargetPath &&
        v.versionPath &&
        path.resolve(entry.overrideTargetPath).toLowerCase() === path.resolve(v.versionPath).toLowerCase()
      );
      if (hasDisk && v.md5 && !isOverrideTarget) {
        const diskMd5 = fileMd5Safe(v.versionPath);
        if (diskMd5 && diskMd5 !== v.md5) {
          addIssue('warn', 'version_md5_mismatch', 'Permanent rate .osu MD5 differs from state.json', {
            file: path.basename(v.versionPath),
            expectedMd5: v.md5.slice(0, 8),
            actualMd5: diskMd5.slice(0, 8),
          });
        }
      }
    }

    const uniqueFamily = [...new Set(family)];
    if (uniqueFamily.length > 1) {
      collectionPairs.push({ sourceHashes: uniqueFamily, targetHashes: uniqueFamily });
    }
  }

  // Check each tracked beatmap folder for duplicate identical-MD5 .osu files
  for (const folder of trackedFolders) {
    if (!fs.existsSync(folder)) continue;
    const byMd5 = new Map();
    try {
      for (const name of fs.readdirSync(folder)) {
        if (!name.toLowerCase().endsWith('.osu')) continue;
        const hash = fileMd5Safe(path.join(folder, name));
        if (!hash) continue;
        if (!byMd5.has(hash)) byMd5.set(hash, []);
        byMd5.get(hash).push(name);
      }
    } catch {
      continue;
    }
    for (const [hash, files] of byMd5.entries()) {
      if (files.length > 1) {
        const involvesActiveOverride = files.some((name) =>
          activeOverrideTargets.has(path.resolve(folder, name).toLowerCase())
        );
        addIssue(
          involvesActiveOverride ? 'info' : 'error',
          involvesActiveOverride ? 'active_override_md5_match' : 'duplicate_md5_in_folder',
          involvesActiveOverride
            ? 'Active override currently matches an existing permanent copy MD5 (clears after play/restore)'
            : 'Multiple .osu files in the same folder have identical MD5',
          {
            folder: path.basename(folder),
            md5: hash.slice(0, 8),
            files,
          }
        );
      }
    }
  }

  // Check orphaned staged files
  if (stagedDir && fs.existsSync(stagedDir)) {
    try {
      for (const name of fs.readdirSync(stagedDir)) {
        if (!name.toLowerCase().endsWith('.osu')) continue;
        const full = path.resolve(stagedDir, name).toLowerCase();
        if (!referencedStaged.has(full)) {
          addIssue('warn', 'orphaned_staged_file', 'Unreferenced file found in data/staged/', {
            file: name,
          });
        }
      }
    } catch {
      // ignore
    }
  }

  // Check collection.db family symmetry
  let collectionDbChecked = false;
  const colDbPath = osuDir ? path.join(osuDir, 'collection.db') : '';
  if (colDbPath && fs.existsSync(colDbPath)) {
    try {
      const colDb = parseCollectionDb(fs.readFileSync(colDbPath));
      collectionDbChecked = true;
      const pending = computePendingCollectionAdds(colDb, collectionPairs);
      if (pending.length > 0) {
        addIssue('warn', 'collection_sync_pending', `${pending.length} beatmap MD5(s) pending sync into collection.db`, {
          pendingCount: pending.length,
          collections: [...new Set(pending.map((p) => p.collection))],
        });
      }
    } catch (err) {
      addIssue('error', 'collection_db_parse_error', `Failed to parse collection.db: ${err.message}`);
    }
  }

  // Check osu!.db cache staleness for tracked files (read-only)
  let osuDbChecked = false;
  let osuDbVersion = null;
  const osuDbPath = osuDir ? path.join(osuDir, 'osu!.db') : '';
  if (osuDbPath && fs.existsSync(osuDbPath) && songsDir && trackedRelFolders.size > 0) {
    try {
      const dbInfo = readOsuDbForFolders(osuDbPath, trackedRelFolders);
      osuDbChecked = dbInfo.available;
      osuDbVersion = dbInfo.version;
      for (const entry of entries) {
        const filesToCheck = [];
        if (entry.originalPath && fs.existsSync(entry.originalPath)) {
          filesToCheck.push(entry.originalPath);
        }
        for (const v of Object.values(entry.versions || {})) {
          if (v.versionPath && fs.existsSync(v.versionPath)) {
            filesToCheck.push(v.versionPath);
          }
        }
        for (const fp of filesToCheck) {
          const rel = path.relative(songsDir, path.dirname(fp)).replace(/\//g, '\\').toLowerCase();
          const key = `${rel}|${path.basename(fp).toLowerCase()}`;
          const dbRec = dbInfo.entries.get(key);
          if (!dbRec) continue;
          const diskMd5 = fileMd5Safe(fp);
          if (diskMd5 && dbRec.md5 && diskMd5 !== dbRec.md5) {
            addIssue('warn', 'osu_db_stale', 'osu!.db cached MD5 differs from disk (press F5 in osu! to refresh cache)', {
              file: path.basename(fp),
              diskMd5: diskMd5.slice(0, 8),
              osuDbMd5: dbRec.md5.slice(0, 8),
              osuDbDiff: dbRec.diff,
            });
          }
        }
      }
    } catch (err) {
      addIssue('warn', 'osu_db_parse_error', `Failed to inspect osu!.db: ${err.message}`);
    }
  }

  // Summarize recent runtime logs
  const logSummary = options.skipLogs
    ? { currentFile: getLogFilePath(), entries: [] }
    : getRecentLogs({ limit: options.logLimit || 100 });
  const recentLogErrors = logSummary.entries.filter((e) => e.level === 'error');
  const recentLogWarnings = logSummary.entries.filter((e) => e.level === 'warn');

  const errors = issues.filter((i) => i.severity === 'error').length;
  const warnings = issues.filter((i) => i.severity === 'warn').length;
  const infos = issues.filter((i) => i.severity === 'info').length;

  return {
    ok: errors === 0,
    checkedAt: new Date().toISOString(),
    osuDir: osuDir || '',
    osuDbChecked,
    osuDbVersion,
    collectionDbChecked,
    logFile: logSummary.currentFile,
    summary: {
      trackedBeatmaps: entries.length,
      totalVersions,
      activeOverrides,
      stagedTotal,
      stagedKept,
      errors,
      warnings,
      infos,
      recentLogErrors: recentLogErrors.length,
      recentLogWarnings: recentLogWarnings.length,
    },
    issues,
    recentLogErrors: recentLogErrors.slice(-10),
  };
}

// CLI entrypoint: `node src/diagnostics.js [--json] [--strict]`
const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  const asJson = process.argv.includes('--json');
  const strict = process.argv.includes('--strict');
  const report = runDiagnostics();
  if (asJson) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const s = report.summary;
    console.log(`[fosu diagnose] osuDir=${report.osuDir || '(unset)'} osu!.db=${report.osuDbChecked ? `ok (v${report.osuDbVersion})` : 'skipped'} collection.db=${report.collectionDbChecked ? 'ok' : 'skipped'}`);
    console.log(`[fosu diagnose] tracked=${s.trackedBeatmaps} versions=${s.totalVersions} activeOverrides=${s.activeOverrides} errors=${s.errors} warnings=${s.warnings} logErrors=${s.recentLogErrors}`);
    for (const iss of report.issues) {
      const tag = iss.severity.toUpperCase();
      const extra = iss.file || iss.folder || iss.path || '';
      console.log(`  [${tag}] ${iss.code}${extra ? ` (${extra})` : ''}: ${iss.message}`);
    }
    if (report.issues.length === 0) {
      console.log('  [OK] No issues found.');
    }
    console.log(`[fosu diagnose] logFile=${report.logFile}`);
  }
  const failed = report.summary.errors > 0 || (strict && report.summary.warnings > 0);
  process.exit(failed ? 1 : 0);
}
