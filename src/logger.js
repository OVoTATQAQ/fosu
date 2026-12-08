import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_LOG_DIR = path.resolve(__dirname, '..', 'data', 'logs');
const MAX_LOG_DAYS = 14;
const MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB per file
const LEVEL_RANK = { debug: 10, info: 20, warn: 30, error: 40 };

let lastPruneDateKey = '';

export function getLogDir() {
  return process.env.FOSU_LOG_DIR ? path.resolve(process.env.FOSU_LOG_DIR) : DEFAULT_LOG_DIR;
}

function localDateKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function getLogFilePath(date = new Date()) {
  return path.join(getLogDir(), `fosu-${localDateKey(date)}.jsonl`);
}

function sanitizeData(value, seen = new WeakSet(), depth = 0) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value !== 'object') return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: value.message,
      code: value.code,
      stack: value.stack ? value.stack.split('\n').slice(0, 6).join('\n') : undefined,
    };
  }
  if (value instanceof Date) return value.toISOString();
  if (depth >= 5 || seen.has(value)) return '[Circular]';
  seen.add(value);
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((item) => sanitizeData(item, seen, depth + 1));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    out[k] = sanitizeData(v, seen, depth + 1);
  }
  return out;
}

function pruneOldLogs(logDir, todayKey) {
  if (lastPruneDateKey === `${logDir}|${todayKey}`) return;
  lastPruneDateKey = `${logDir}|${todayKey}`;
  try {
    const cutoffMs = Date.now() - MAX_LOG_DAYS * 86_400_000;
    for (const name of fs.readdirSync(logDir)) {
      if (!/^fosu-\d{4}-\d{2}-\d{2}(\.\d+)?\.jsonl$/.test(name)) continue;
      const full = path.join(logDir, name);
      try {
        if (fs.statSync(full).mtimeMs < cutoffMs) {
          fs.unlinkSync(full);
        }
      } catch {
        // ignore single-file cleanup error
      }
    }
  } catch {
    // ignore prune error
  }
}

function rotateIfOversized(filePath) {
  try {
    if (!fs.existsSync(filePath)) return;
    if (fs.statSync(filePath).size < MAX_FILE_BYTES) return;
    const ext = '.jsonl';
    const base = filePath.slice(0, -ext.length);
    for (let i = 1; i <= 5; i++) {
      const candidate = `${base}.${i}${ext}`;
      if (!fs.existsSync(candidate)) {
        fs.renameSync(filePath, candidate);
        return;
      }
    }
    fs.renameSync(filePath, `${base}.5${ext}`);
  } catch {
    // ignore rotate error
  }
}

/**
 * Append a structured JSONL event record to data/logs/fosu-YYYY-MM-DD.jsonl.
 * Never throws so logging cannot disrupt beatmap operations.
 */
export function writeLog(level, scope, event, data = undefined) {
  if (process.env.FOSU_DISABLE_LOG === '1') return null;
  const now = new Date();
  const record = {
    ts: now.toISOString(),
    level: LEVEL_RANK[level] ? level : 'info',
    scope: String(scope || 'app'),
    event: String(event || 'log'),
  };
  if (data !== undefined) {
    const cleaned = sanitizeData(data);
    if (cleaned && typeof cleaned === 'object' && !Array.isArray(cleaned)) {
      Object.assign(record, cleaned);
    } else {
      record.data = cleaned;
    }
  }

  try {
    const logDir = getLogDir();
    fs.mkdirSync(logDir, { recursive: true });
    const todayKey = localDateKey(now);
    pruneOldLogs(logDir, todayKey);
    const filePath = path.join(logDir, `fosu-${todayKey}.jsonl`);
    rotateIfOversized(filePath);
    fs.appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
  } catch {
    // ignore disk logging errors
  }

  return record;
}

export function logDebug(scope, event, data) {
  return writeLog('debug', scope, event, data);
}

export function logInfo(scope, event, data) {
  return writeLog('info', scope, event, data);
}

export function logWarn(scope, event, data) {
  return writeLog('warn', scope, event, data);
}

export function logError(scope, event, data) {
  return writeLog('error', scope, event, data);
}

/**
 * List existing fosu JSONL log files, newest first.
 */
export function listLogFiles() {
  const logDir = getLogDir();
  if (!fs.existsSync(logDir)) return [];
  try {
    return fs
      .readdirSync(logDir)
      .filter((n) => /^fosu-\d{4}-\d{2}-\d{2}(\.\d+)?\.jsonl$/.test(n))
      .map((name) => {
        const full = path.join(logDir, name);
        const st = fs.statSync(full);
        return { name, path: full, size: st.size, mtime: st.mtime.toISOString() };
      })
      .sort((a, b) => b.mtime.localeCompare(a.mtime));
  } catch {
    return [];
  }
}

/**
 * Read recent structured log entries from disk (newest last, capped by limit).
 */
export function getRecentLogs(options = {}) {
  const limit = Math.max(1, Math.min(2000, Number(options.limit) || 200));
  const minRank = options.level && LEVEL_RANK[options.level] ? LEVEL_RANK[options.level] : 0;
  const scopeFilter = options.scope ? String(options.scope).toLowerCase() : '';
  const eventFilter = options.event ? String(options.event).toLowerCase() : '';
  const sinceIso = options.since ? String(options.since) : '';

  const files = listLogFiles();
  const collected = [];

  for (const file of files) {
    if (collected.length >= limit) break;
    let text = '';
    try {
      text = fs.readFileSync(file.path, 'utf8');
    } catch {
      continue;
    }
    const lines = text.split('\n');
    for (let i = lines.length - 1; i >= 0 && collected.length < limit; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (minRank && (LEVEL_RANK[entry.level] || 0) < minRank) continue;
      if (scopeFilter && String(entry.scope || '').toLowerCase() !== scopeFilter) continue;
      if (eventFilter && !String(entry.event || '').toLowerCase().includes(eventFilter)) continue;
      if (sinceIso && String(entry.ts || '') < sinceIso) continue;
      collected.push(entry);
    }
  }

  collected.reverse();
  return {
    logDir: getLogDir(),
    currentFile: getLogFilePath(),
    files,
    entries: collected,
  };
}
