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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');
const OVERLAY_DIR = path.resolve(__dirname, '..', 'tosu-overlay', 'fosu-hud');

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Private-Network': 'true',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

const hud = createHudController();

async function handleApi(req, res, url) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }

  try {
    if (req.method === 'GET' && url.pathname === '/api/config') {
      const currentCfg = loadConfig();
      return sendJson(res, 200, {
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
        autoRateDebounceMs: Number(updated.autoRateDebounceMs) || 400,
        restoreAfterPlay: updated.restoreAfterPlay !== false,
      });
      if (typeof body.autoRate === 'boolean' && Boolean(prevCfg.autoRate) !== updated.autoRate) {
        await hud.handleAction('setAutoRate', { enabled: updated.autoRate, skipSave: true });
      }
      return sendJson(res, 200, {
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
      return sendJson(res, 200, hud.getSnapshot());
    }

    if (req.method === 'GET' && url.pathname === '/api/hud/stream') {
      return hud.attachSse(req, res);
    }

    if (req.method === 'POST' && url.pathname === '/api/hud/action') {
      const body = await readJsonBody(req);
      if (!body.action) return sendJson(res, 400, { error: 'Missing action' });
      const snap = await hud.handleAction(body.action, body);
      return sendJson(res, 200, snap);
    }

    if (req.method === 'POST' && url.pathname === '/api/hotkeys/pause') {
      const body = await readJsonBody(req);
      const cfgNow = loadConfig();
      if (body.paused) {
        hud.applyHotkeyConfig(false, cfgNow.hotkeyBindings);
      } else if (cfgNow.globalHotkeys !== false) {
        hud.applyHotkeyConfig(true, cfgNow.hotkeyBindings);
      }
      return sendJson(res, 200, { hotkeys: getHotkeyStatus() });
    }

    if (req.method === 'POST' && url.pathname === '/api/install-tosu-overlay') {
      const cfgNow = loadConfig();
      const result = installTosuOverlay(cfgNow.tosuDir, OVERLAY_DIR);
      return sendJson(res, 200, {
        result,
        overlayStatus: getTosuOverlayStatus(cfgNow.tosuDir),
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/songs') {
      const q = url.searchParams.get('q') || '';
      const force = url.searchParams.get('refresh') === '1';
      return sendJson(res, 200, searchSongs(q, 80, force));
    }

    if (req.method === 'GET' && url.pathname === '/api/beatmap') {
      const p = url.searchParams.get('path');
      if (!p) return sendJson(res, 400, { error: 'Missing path parameter' });
      const info = getBeatmapInfo(p);
      hud.syncFromExternal({ path: info.path });
      return sendJson(res, 200, info);
    }

    if (req.method === 'GET' && url.pathname === '/api/now-playing') {
      return sendJson(res, 200, await getNowPlaying());
    }

    if (req.method === 'POST' && url.pathname === '/api/launch-tosu') {
      const cfgNow = loadConfig();
      const tosuDir = cfgNow.tosuDir || '';
      const exe = tosuDir.toLowerCase().endsWith('.exe') ? tosuDir : path.join(tosuDir, 'tosu.exe');
      if (!tosuDir || !fs.existsSync(exe)) {
        return sendJson(res, 400, { error: `未找到 tosu.exe: ${exe || '(未设置)'}` });
      }
      execFile(exe, [], { cwd: path.dirname(exe), detached: true, stdio: 'ignore' }).unref();
      return sendJson(res, 200, { ok: true, exe });
    }

    if (req.method === 'POST' && url.pathname === '/api/apply') {
      const body = await readJsonBody(req);
      if (!body.path) return sendJson(res, 400, { error: 'Missing path' });
      const result = await applyRate(body.path, body.rate, {
        keepPitch: body.keepPitch,
        scaleArOd: body.scaleArOd,
        inPlace: body.inPlace,
        inPlaceTargetPath: body.inPlaceTargetPath,
        autoGenerated: false,
      });
      if (result.inPlace || result.staged || result.collectionSync?.pending) {
        startOsuExitWatcher(
          () => hud.syncFromExternal({}),
          { assumeOsuRunning: Boolean(result.collectionSync?.osuRunning) }
        );
      }
      const beatmap = getBeatmapInfo(body.path);
      const rStr = Number(body.rate).toFixed(2);
      hud.syncFromExternal({
        path: beatmap.path,
        rawPath: body.inPlaceTargetPath || beatmap.path,
        fromTosu: Boolean(body.inPlaceTargetPath),
        rate: body.rate,
        keepPitch: Boolean(body.keepPitch),
        scaleArOd: Boolean(body.scaleArOd),
        inPlace: body.inPlace !== false,
        messageZh: result.collectionSync?.pending
          ? `已应用 ${rStr}x（打完还原，退 osu! 整理并同步收藏夹）`
          : `已应用 ${rStr}x（免F5直接进图；退 osu! 后整理副本）`,
        messageEn: result.collectionSync?.pending
          ? `Applied ${rStr}x (restores after play; organizes & syncs collections on exit)`
          : `Applied ${rStr}x (play without F5; organizes copy on exit)`,
        messageType: 'ok',
      });
      return sendJson(res, 200, {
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
        return sendJson(res, 409, {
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
      return sendJson(res, 200, {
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
      return sendJson(res, 200, resSync);
    }

    if (req.method === 'POST' && url.pathname === '/api/restore') {
      const body = await readJsonBody(req);
      if (!body.path) return sendJson(res, 400, { error: 'Missing path' });
      const result = restoreBeatmap(body.path, { materializeStaged: false });
      const beatmap = getBeatmapInfo(body.path);
      hud.syncFromExternal({
        path: beatmap.path,
        messageZh: '已还原 1.00x 原谱',
        messageEn: 'Restored 1.00x original',
        messageType: 'ok',
      });
      return sendJson(res, 200, {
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
      return sendJson(res, 200, {
        restored,
        staged: getPendingStagedSummary(),
        activeOverrides: getActiveOverrides(),
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/delete-version') {
      const body = await readJsonBody(req);
      if (!body.path || !body.rateKey) {
        return sendJson(res, 400, { error: 'Missing path or rateKey' });
      }
      const result = deleteRateVersion(body.path, body.rateKey);
      const beatmap = getBeatmapInfo(body.path);
      hud.syncFromExternal({ path: beatmap.path });
      return sendJson(res, 200, {
        result,
        beatmap,
        activeOverrides: getActiveOverrides(),
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/open-folder') {
      const body = await readJsonBody(req);
      if (!body.folder || !fs.existsSync(body.folder)) {
        return sendJson(res, 400, { error: 'Folder not found' });
      }
      execFile('explorer.exe', [body.folder]);
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/logs') {
      const limit = Number(url.searchParams.get('limit')) || 150;
      const level = url.searchParams.get('level') || undefined;
      const scope = url.searchParams.get('scope') || undefined;
      const event = url.searchParams.get('event') || undefined;
      const since = url.searchParams.get('since') || undefined;
      return sendJson(res, 200, getRecentLogs({ limit, level, scope, event, since }));
    }

    if (req.method === 'GET' && url.pathname === '/api/diagnostics') {
      return sendJson(res, 200, runDiagnostics());
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    logError('api', 'request_error', {
      method: req.method,
      pathname: url.pathname,
      error: err,
    });
    return sendJson(res, 500, { error: err.message });
  }
}

const cfg = loadConfig();
const port = Number(process.env.PORT || cfg.port || 3721);

const server = http.createServer((req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${port}`);
  if (url.pathname.startsWith('/api/')) {
    return handleApi(req, res, url);
  }

  if (url.pathname === '/hud') {
    const hudPath = path.join(OVERLAY_DIR, 'index.html');
    if (fs.existsSync(hudPath)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(hudPath));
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
    console.log(`[fosu] 自动倍速模式已开启（防抖 ${cfg.autoRateDebounceMs || 400}ms，游玩后自动还原）`);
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
