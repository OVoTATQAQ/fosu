import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  applyRate,
  deleteRateVersion,
  finalizeStagedVersions,
  getActiveOverrides,
  getBeatmapInfo,
  getCollectionSyncStatus,
  getPendingStagedSummary,
  getTosuOverlayStatus,
  installTosuOverlay,
  loadConfig,
  normalizeDebounceMs,
  refreshInstalledTosuOverlay,
  restoreAll,
  restoreBeatmap,
  saveConfig,
  searchSongs,
  startOsuExitWatcher,
  stopOsuExitWatcher,
  syncCollectionsForState,
} from './manager.js';
import { isOsuRunning } from './collectionDb.js';
import { getNowPlaying } from './nowPlaying.js';
import { createHudController } from './hudController.js';
import { getHotkeyStatus } from './hotkeys.js';
import { getLogFilePath, getRecentLogs, logError, logInfo, logWarn } from './logger.js';
import { runDiagnostics } from './diagnostics.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const OVERLAY_DIR = path.resolve(__dirname, '..', 'tosu-overlay', 'fosu-hud');

const HUD_READ_PATHS = new Set(['/api/hud', '/api/hud/stream']);
const ALLOWED_TOSU_EXECUTABLES = new Set(['tosu.exe', 'gosumemory.exe']);
const MAX_JSON_BODY_BYTES = 1024 * 1024;
const STATIC_MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function isLoopbackHost(hostname) {
  const h = String(hostname || '').toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '[::1]' || h === '::1';
}

function isSameAppOrigin(origin, port) {
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:') return false;
    if (!isLoopbackHost(u.hostname)) return false;
    return Number(u.port || 80) === Number(port);
  } catch {
    return false;
  }
}

function isAllowedHudOrigin(origin, port, tosuUrl) {
  if (origin === 'null') return true; // local file:// OBS Browser Source
  if (isSameAppOrigin(origin, port)) return true;
  try {
    const u = new URL(origin);
    if ((u.protocol === 'http:' || u.protocol === 'https:') && isLoopbackHost(u.hostname)) {
      return true;
    }
    if (tosuUrl) {
      const configured = new URL(tosuUrl);
      if (configured.origin === u.origin) return true;
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Evaluate Origin/CORS rules for local API requests.
 * - Mutating and general API routes only allow same-origin (or headerless non-browser) requests.
 * - Read-only HUD routes (/api/hud, /api/hud/stream) also allow local tosu/loopback/file:// overlays.
 */
export function evaluateCors(req, pathname, port, tosuUrl) {
  const origin = req.headers?.origin;
  if (!origin) {
    return { allowed: true, headers: {} };
  }

  if (isSameAppOrigin(origin, port)) {
    return {
      allowed: true,
      headers: {
        'Access-Control-Allow-Origin': origin,
        'Vary': 'Origin',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      },
    };
  }

  const isHudRead = HUD_READ_PATHS.has(pathname) && (req.method === 'GET' || req.method === 'OPTIONS');
  if (isHudRead && isAllowedHudOrigin(origin, port, tosuUrl)) {
    const headers = {
      'Access-Control-Allow-Origin': origin,
      'Vary': 'Origin',
      'Access-Control-Allow-Methods': 'GET, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };
    if (req.headers['access-control-request-private-network'] === 'true') {
      headers['Access-Control-Allow-Private-Network'] = 'true';
    }
    return { allowed: true, headers };
  }

  return { allowed: false, headers: {} };
}

function sendJson(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    ...extraHeaders,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let failed = false;
    req.on('data', (c) => {
      if (failed) return;
      total += c.length;
      if (total > MAX_JSON_BODY_BYTES) {
        failed = true;
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (failed) return;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', (err) => {
      if (!failed) reject(err);
    });
  });
}

export function createAppServer(options = {}) {
  const hud = options.hud || createHudController(options.hudOptions);
  const configuredPort = Number(options.port || process.env.PORT || loadConfig().port || 3721);

  const server = http.createServer((req, res) => {
    const activePort = server.address()?.port || configuredPort;
    const url = new URL(req.url, `http://127.0.0.1:${activePort}`);
    if (url.pathname.startsWith('/api/')) {
      return handleApi(req, res, url, activePort);
    }

    if (url.pathname === '/hud') {
      res.writeHead(302, { Location: `/hud/${url.search}` });
      res.end();
      return;
    }

    if (url.pathname.startsWith('/hud/')) {
      let relPath = '';
      try {
        relPath = decodeURIComponent(url.pathname.slice('/hud/'.length));
      } catch {
        res.writeHead(400);
        res.end('Bad request');
        return;
      }
      const targetFile = path.resolve(OVERLAY_DIR, relPath || 'index.html');
      const relative = path.relative(OVERLAY_DIR, targetFile);
      if (!relative.startsWith('..') && !path.isAbsolute(relative) && fs.existsSync(targetFile) && fs.statSync(targetFile).isFile()) {
        const ext = path.extname(targetFile).toLowerCase();
        const mime = STATIC_MIME_TYPES[ext] || 'application/octet-stream';
        res.writeHead(200, { 'Content-Type': mime });
        res.end(fs.readFileSync(targetFile));
        return;
      }
    }

    const indexPath = path.join(PUBLIC_DIR, 'index.html');
    if (url.pathname === '/' && fs.existsSync(indexPath)) {
      const html = fs.readFileSync(indexPath);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    res.writeHead(404);
    res.end('Not found');
  });

  async function handleApi(req, res, url, activePort) {
    const cors = evaluateCors(req, url.pathname, activePort, loadConfig().tosuUrl);
    if (!cors.allowed) {
      return sendJson(res, 403, { error: 'Cross-origin request blocked' });
    }
    const reply = (status, data) => sendJson(res, status, data, cors.headers);

    if (req.method === 'OPTIONS') {
      res.writeHead(204, cors.headers);
      res.end();
      return;
    }

    try {
      if (req.method === 'GET' && url.pathname === '/api/config') {
        const currentCfg = loadConfig();
        return reply(200, {
          config: currentCfg,
          activeOverrides: getActiveOverrides(),
          staged: getPendingStagedSummary(),
          overlayStatus: getTosuOverlayStatus(currentCfg.tosuDir),
          hotkeys: getHotkeyStatus(),
          collectionSync: getCollectionSyncStatus(currentCfg.osuDir),
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/config') {
        const prevCfg = loadConfig();
        const body = await readJsonBody(req);
        const updated = saveConfig(body);
        const prevEnabled = Boolean(prevCfg.globalHotkeys !== false);
        const nextEnabled = Boolean(updated.globalHotkeys !== false);
        const bindingsChanged = JSON.stringify(prevCfg.hotkeyBindings) !== JSON.stringify(updated.hotkeyBindings);
        const hkNow = getHotkeyStatus();
        if (nextEnabled) {
          if (!hkNow.enabled || prevEnabled !== nextEnabled || bindingsChanged) {
            hud.applyHotkeyConfig(true, updated.hotkeyBindings);
          }
        } else if (hkNow.enabled || prevEnabled !== nextEnabled) {
          hud.applyHotkeyConfig(false, updated.hotkeyBindings);
        }
        hud.syncFromExternal({
          autoRateDebounceMs: normalizeDebounceMs(updated.autoRateDebounceMs, 400),
          restoreAfterPlay: updated.restoreAfterPlay !== false,
        });
        if (typeof body.autoRate === 'boolean' && Boolean(prevCfg.autoRate) !== updated.autoRate) {
          await hud.handleAction('setAutoRate', { enabled: updated.autoRate, skipSave: true });
        }
        return reply(200, {
          config: updated,
          staged: getPendingStagedSummary(),
          overlayStatus: getTosuOverlayStatus(updated.tosuDir),
          hotkeys: getHotkeyStatus(),
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/hud') {
        const p = url.searchParams.get('path');
        if (p) {
          hud.syncFromExternal({ path: p });
        }
        return reply(200, hud.getSnapshot());
      }

      if (req.method === 'GET' && url.pathname === '/api/hud/stream') {
        return hud.attachSse(req, res, cors.headers);
      }

      if (req.method === 'POST' && url.pathname === '/api/hud/action') {
        const body = await readJsonBody(req);
        if (!body.action) return reply(400, { error: 'Missing action' });
        const snap = await hud.handleAction(body.action, body);
        return reply(200, snap);
      }

      if (req.method === 'POST' && url.pathname === '/api/hotkeys/pause') {
        const body = await readJsonBody(req);
        const cfgNow = loadConfig();
        if (body.paused) {
          hud.applyHotkeyConfig(false, cfgNow.hotkeyBindings);
        } else if (cfgNow.globalHotkeys !== false) {
          hud.applyHotkeyConfig(true, cfgNow.hotkeyBindings);
        }
        return reply(200, { hotkeys: getHotkeyStatus() });
      }

      if (req.method === 'POST' && url.pathname === '/api/install-tosu-overlay') {
        const cfgNow = loadConfig();
        const result = installTosuOverlay(cfgNow.tosuDir, OVERLAY_DIR);
        return reply(200, {
          result,
          overlayStatus: getTosuOverlayStatus(cfgNow.tosuDir),
        });
      }

      if (req.method === 'GET' && url.pathname === '/api/songs') {
        const q = url.searchParams.get('q') || '';
        const force = url.searchParams.get('refresh') === '1';
        return reply(200, searchSongs(q, 80, force));
      }

      if (req.method === 'GET' && url.pathname === '/api/beatmap') {
        const p = url.searchParams.get('path');
        if (!p) return reply(400, { error: 'Missing path parameter' });
        const info = getBeatmapInfo(p);
        hud.syncFromExternal({ path: info.path });
        return reply(200, info);
      }

      if (req.method === 'GET' && url.pathname === '/api/now-playing') {
        return reply(200, await getNowPlaying());
      }

      if (req.method === 'POST' && url.pathname === '/api/launch-tosu') {
        const cfgNow = loadConfig();
        const tosuDir = String(cfgNow.tosuDir || '').trim();
        const exe = tosuDir.toLowerCase().endsWith('.exe') ? tosuDir : path.join(tosuDir, 'tosu.exe');
        if (!tosuDir || !ALLOWED_TOSU_EXECUTABLES.has(path.basename(exe).toLowerCase())) {
          return reply(400, { error: `仅允许启动 tosu.exe 或 gosumemory.exe: ${exe || '(未设置)'}` });
        }
        if (!fs.existsSync(exe) || !fs.statSync(exe).isFile()) {
          return reply(400, { error: `未找到 tosu.exe: ${exe}` });
        }
        execFile(exe, [], { cwd: path.dirname(exe), detached: true, stdio: 'ignore' }).unref();
        return reply(200, { ok: true, exe });
      }

      if (req.method === 'POST' && url.pathname === '/api/apply') {
        const body = await readJsonBody(req);
        if (!body.path) return reply(400, { error: 'Missing path' });
        const result = await applyRate(body.path, body.rate, {
          keepPitch: body.keepPitch,
          scaleArOd: body.scaleArOd,
          inPlace: body.inPlace,
          inPlaceTargetPath: body.inPlaceTargetPath,
          autoGenerated: false,
          syncCollections: body.syncCollections,
        });
        if (result.inPlace || result.staged || result.collectionSync?.pending) {
          startOsuExitWatcher(
            () => hud.syncFromExternal({}),
            { assumeOsuRunning: Boolean(result.collectionSync?.osuRunning) }
          );
        }
        const beatmap = getBeatmapInfo(body.path);
        const rStr = Number(body.rate).toFixed(2);
        const isRestore = rStr === '1.00' || !result.version;
        hud.syncFromExternal({
          path: beatmap.path,
          rawPath: body.inPlaceTargetPath || beatmap.path,
          fromTosu: Boolean(body.inPlaceTargetPath),
          rate: body.rate,
          keepPitch: Boolean(body.keepPitch),
          scaleArOd: Boolean(body.scaleArOd),
          inPlace: body.inPlace !== false,
          messageZh: isRestore
            ? '已还原 1.00x 原谱'
            : result.collectionSync?.pending
              ? `已应用 ${rStr}x（打完还原，退 osu! 整理并同步收藏夹）`
              : `已应用 ${rStr}x（免F5直接进图；退 osu! 后整理副本）`,
          messageEn: isRestore
            ? 'Restored 1.00x original'
            : result.collectionSync?.pending
              ? `Applied ${rStr}x (restores after play; organizes & syncs collections on exit)`
              : `Applied ${rStr}x (play without F5; organizes copy on exit)`,
          messageType: 'ok',
        });
        return reply(200, {
          result,
          beatmap,
          staged: getPendingStagedSummary(),
          activeOverrides: getActiveOverrides(),
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/finalize-staged') {
        const body = await readJsonBody(req);
        const osuRunning = await isOsuRunning();
        if (osuRunning && !body.force) {
          return reply(409, {
            ok: false,
            osuRunning: true,
            staged: getPendingStagedSummary(),
            error: 'osu! 正在运行中，请先退出 osu! 再整理倍速副本（避免触发自动刷新）',
          });
        }
        const finalized = finalizeStagedVersions();
        const collectionSync = await syncCollectionsForState({ skipOsuCheck: !osuRunning });
        hud.syncFromExternal({
          messageZh: `已整理 ${finalized.materialized.length} 个倍速副本（清理 ${finalized.discarded.length} 个未游玩草稿）`,
          messageEn: `Organized ${finalized.materialized.length} rate copy(ies) (cleaned ${finalized.discarded.length} unplayed)`,
          messageType: 'ok',
        });
        return reply(200, {
          ok: true,
          osuRunning,
          finalized,
          collectionSync,
          staged: getPendingStagedSummary(),
          activeOverrides: getActiveOverrides(),
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/sync-collections') {
        const resSync = await syncCollectionsForState();
        if (resSync.pending) {
          startOsuExitWatcher(() => hud.syncFromExternal({}), { assumeOsuRunning: true });
        }
        return reply(200, resSync);
      }

      if (req.method === 'POST' && url.pathname === '/api/restore') {
        const body = await readJsonBody(req);
        if (!body.path) return reply(400, { error: 'Missing path' });
        const result = restoreBeatmap(body.path, { materializeStaged: false });
        const beatmap = getBeatmapInfo(body.path);
        hud.syncFromExternal({
          path: beatmap.path,
          messageZh: '已还原 1.00x 原谱',
          messageEn: 'Restored 1.00x original',
          messageType: 'ok',
        });
        return reply(200, {
          result,
          beatmap,
          staged: getPendingStagedSummary(),
          activeOverrides: getActiveOverrides(),
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/restore-all') {
        const restored = restoreAll({ materializeStaged: false });
        hud.syncFromExternal({
          messageZh: `已还原 ${restored.length} 个原谱`,
          messageEn: `Restored ${restored.length} original(s)`,
          messageType: 'ok',
        });
        return reply(200, {
          restored,
          staged: getPendingStagedSummary(),
          activeOverrides: getActiveOverrides(),
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/delete-version') {
        const body = await readJsonBody(req);
        if (!body.path || !body.rateKey) {
          return reply(400, { error: 'Missing path or rateKey' });
        }
        const result = deleteRateVersion(body.path, body.rateKey);
        const beatmap = getBeatmapInfo(body.path);
        hud.syncFromExternal({ path: beatmap.path });
        return reply(200, {
          result,
          beatmap,
          staged: getPendingStagedSummary(),
          activeOverrides: getActiveOverrides(),
        });
      }

      if (req.method === 'POST' && url.pathname === '/api/open-folder') {
        const body = await readJsonBody(req);
        if (!body.folder || !fs.existsSync(body.folder) || !fs.statSync(body.folder).isDirectory()) {
          return reply(400, { error: 'Folder not found' });
        }
        execFile('explorer.exe', [body.folder]);
        return reply(200, { ok: true });
      }

      if (req.method === 'GET' && url.pathname === '/api/logs') {
        const limit = Number(url.searchParams.get('limit')) || 150;
        const level = url.searchParams.get('level') || undefined;
        const scope = url.searchParams.get('scope') || undefined;
        const event = url.searchParams.get('event') || undefined;
        const since = url.searchParams.get('since') || undefined;
        return reply(200, getRecentLogs({ limit, level, scope, event, since }));
      }

      if (req.method === 'GET' && url.pathname === '/api/diagnostics') {
        return reply(200, runDiagnostics());
      }

      return reply(404, { error: 'Not found' });
    } catch (err) {
      logError('api', 'request_error', {
        method: req.method,
        pathname: url.pathname,
        error: err,
      });
      return reply(500, { error: err.message });
    }
  }

  return { server, hud };
}

const isMain = Boolean(
  process.argv[1] &&
  (process.platform === 'win32'
    ? path.resolve(process.argv[1]).toLowerCase() === __filename.toLowerCase()
    : path.resolve(process.argv[1]) === __filename)
);

if (isMain) {
  const cfg = loadConfig();
  const port = Number(process.env.PORT || cfg.port || 3721);
  const { server, hud } = createAppServer({ port });

  let isShuttingDown = false;
  async function cleanupAndExit() {
    if (isShuttingDown) return;
    isShuttingDown = true;
    stopOsuExitWatcher();
    hud.shutdown();
    const currentCfg = loadConfig();
    let restoredCount = 0;
    let materializedCount = 0;
    let discardedCount = 0;
    let osuRunning = false;

    try {
      osuRunning = await isOsuRunning();
      if (currentCfg.restoreOnExit) {
        if (osuRunning) {
          // Strategy 3A: while osu!.exe is still running, restore original .osu files (with mtime)
          // immediately but keep staged permanent copies in data/staged/ so osu! never auto-refreshes.
          const restored = restoreAll({ materializeStaged: false });
          restoredCount = restored.length;
          const pending = getPendingStagedSummary();
          if (restored.length > 0 || pending.totalStaged > 0) {
            console.log(
              `\n[fosu] 已还原 ${restored.length} 个原谱；检测到 osu! 仍在运行，` +
              `${pending.keptCount} 个待整理的倍速副本将在下次 osu! 关闭后启动 fosu 时自动写入 Songs/。`
            );
          }
        } else {
          const finalized = finalizeStagedVersions();
          restoredCount = finalized.restored.length;
          materializedCount = finalized.materialized.length;
          discardedCount = finalized.discarded.length;
          const colRes = await syncCollectionsForState({ skipOsuCheck: true });
          if (restoredCount > 0 || materializedCount > 0 || discardedCount > 0) {
            console.log(
              `\n[fosu] 退出整理完成：还原原谱 ${restoredCount} 个，写入倍速副本 ${materializedCount} 个，` +
              `清理未游玩草稿 ${discardedCount} 个` +
              `${colRes.added?.length ? `，同步收藏夹 ${colRes.added.length} 条` : ''}。`
            );
          }
        }
      }
    } catch (err) {
      logWarn('server', 'shutdown_cleanup_failed', { error: err });
    }

    logInfo('server', 'shutdown', {
      osuRunning,
      restoredCount,
      materializedCount,
      discardedCount,
    });
    process.exit(0);
  }

  process.on('SIGINT', () => { cleanupAndExit(); });
  process.on('SIGTERM', () => { cleanupAndExit(); });

  server.listen(port, '127.0.0.1', () => {
    const debounceMs = normalizeDebounceMs(cfg.autoRateDebounceMs, 400);
    logInfo('server', 'started', {
      port,
      osuDir: cfg.osuDir,
      songsDir: cfg.songsDir,
      globalHotkeys: cfg.globalHotkeys !== false,
      autoRate: Boolean(cfg.autoRate),
      logFile: getLogFilePath(),
    });
    console.log(`[fosu] 已启动: http://127.0.0.1:${port}`);
    console.log(`[fosu] HUD 预览: http://127.0.0.1:${port}/hud`);
    console.log(`[fosu] 日志文件: ${getLogFilePath()}`);
    if (cfg.songsDir) {
      console.log(`[fosu] Songs 目录: ${cfg.songsDir}`);
    } else {
      console.log('[fosu] 未自动检测到 osu! 目录，请在网页右上角设置。');
    }
    if (cfg.globalHotkeys !== false) {
      hud.applyHotkeyConfig(true, cfg.hotkeyBindings);
      const b = cfg.hotkeyBindings;
      console.log(
        `[fosu] 全局热键已启用: ${b.stepDown05 || '-'}/${b.stepUp05 || '-'} (±0.05x), ` +
        `${b.stepDown01 || '-'}/${b.stepUp01 || '-'} (±0.01x), ` +
        `${b.apply || '-'} (应用), ${b.restore || '-'} (还原), ${b.togglePitch || '-'} (音调), ${b.toggleAutoRate || '-'} (自动倍速)`
      );
    }
    if (cfg.autoRate) {
      hud.ensureStarted();
      console.log(`[fosu] 自动倍速模式已开启（防抖 ${debounceMs}ms，游玩后自动还原）`);
    }
    try {
      const ovUpdate = refreshInstalledTosuOverlay(cfg.tosuDir, OVERLAY_DIR);
      if (ovUpdate.updated) {
        console.log(`[fosu] 已自动更新 tosu HUD 叠加层 (${ovUpdate.files.join(', ')})`);
        logInfo('server', 'overlay_refreshed', { files: ovUpdate.files });
      }
    } catch (err) {
      logWarn('server', 'overlay_refresh_failed', { error: err });
    }

    (async () => {
      try {
        const osuRunning = await isOsuRunning();
        if (!osuRunning) {
          const finalized = finalizeStagedVersions();
          if (
            finalized.restored.length > 0 ||
            finalized.materialized.length > 0 ||
            finalized.discarded.length > 0
          ) {
            console.log(
              `[fosu] 启动整理完成：还原原谱 ${finalized.restored.length} 个，` +
              `写入倍速副本 ${finalized.materialized.length} 个，清理未游玩草稿 ${finalized.discarded.length} 个`
            );
          }
        }
        const resSync = await syncCollectionsForState();
        if (resSync.synced && resSync.added?.length > 0) {
          console.log(`[fosu] 已自动同步 ${resSync.added.length} 条倍速谱面到 collection.db`);
        }
        const pendingSummary = getPendingStagedSummary();
        if (
          resSync.pending ||
          getActiveOverrides().length > 0 ||
          pendingSummary.totalStaged > 0 ||
          pendingSummary.refreshCount > 0
        ) {
          startOsuExitWatcher(() => hud.syncFromExternal({}), { assumeOsuRunning: osuRunning });
        }
      } catch (err) {
        logWarn('server', 'startup_sync_failed', { error: err });
      }
    })();
  });
}
