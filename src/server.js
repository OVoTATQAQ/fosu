import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  applyRate,
  deleteRateVersion,
  getActiveOverrides,
  getBeatmapInfo,
  getCollectionSyncStatus,
  getTosuOverlayStatus,
  installTosuOverlay,
  loadConfig,
  restoreAll,
  restoreBeatmap,
  saveConfig,
  searchSongs,
  startCollectionSyncWatcher,
  stopCollectionSyncWatcher,
  syncCollectionsForState,
} from './manager.js';
import { getNowPlaying } from './nowPlaying.js';
import { createHudController } from './hudController.js';
import { getHotkeyStatus } from './hotkeys.js';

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
      return sendJson(res, 200, {
        config: updated,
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
      });
      if (result.collectionSync?.pending) {
        startCollectionSyncWatcher();
      }
      const beatmap = getBeatmapInfo(body.path);
      const rStr = Number(body.rate).toFixed(2);
      hud.syncFromExternal({
        path: beatmap.path,
        rawPath: body.inPlaceTargetPath || beatmap.path,
        rate: body.rate,
        keepPitch: Boolean(body.keepPitch),
        scaleArOd: Boolean(body.scaleArOd),
        inPlace: body.inPlace !== false,
        messageZh: result.collectionSync?.pending
          ? `已应用 ${rStr}x（退出 osu! 后自动同步收藏夹）`
          : `已应用 ${rStr}x（免F5直接进图）`,
        messageEn: result.collectionSync?.pending
          ? `Applied ${rStr}x (collections sync after osu! closes)`
          : `Applied ${rStr}x (play without F5)`,
        messageType: 'ok',
      });
      return sendJson(res, 200, {
        result,
        beatmap,
        activeOverrides: getActiveOverrides(),
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/sync-collections') {
      const resSync = await syncCollectionsForState();
      if (resSync.pending) {
        startCollectionSyncWatcher();
      }
      return sendJson(res, 200, resSync);
    }

    if (req.method === 'POST' && url.pathname === '/api/restore') {
      const body = await readJsonBody(req);
      if (!body.path) return sendJson(res, 400, { error: 'Missing path' });
      const result = restoreBeatmap(body.path);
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
        activeOverrides: getActiveOverrides(),
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/restore-all') {
      const restored = restoreAll();
      hud.syncFromExternal({
        messageZh: `已还原 ${restored.length} 个原谱`,
        messageEn: `Restored ${restored.length} original(s)`,
        messageType: 'ok',
      });
      return sendJson(res, 200, { restored, activeOverrides: getActiveOverrides() });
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

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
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

function cleanupAndExit() {
  stopCollectionSyncWatcher();
  hud.shutdown();
  const currentCfg = loadConfig();
  if (currentCfg.restoreOnExit) {
    const restored = restoreAll();
    if (restored.length > 0) {
      console.log(`\n[fosu] 已自动还原 ${restored.length} 个原谱（生成的倍速版本已保留）。`);
    }
  }
  process.exit(0);
}

process.on('SIGINT', cleanupAndExit);
process.on('SIGTERM', cleanupAndExit);

server.listen(port, '127.0.0.1', () => {
  console.log(`[fosu] 已启动: http://127.0.0.1:${port}`);
  console.log(`[fosu] HUD 预览: http://127.0.0.1:${port}/hud`);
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
      `${b.apply || '-'} (应用), ${b.restore || '-'} (还原), ${b.togglePitch || '-'} (音调)`
    );
  }
  syncCollectionsForState()
    .then((resSync) => {
      if (resSync.synced && resSync.added?.length > 0) {
        console.log(`[fosu] 已自动同步 ${resSync.added.length} 条倍速谱面到 collection.db`);
      } else if (resSync.pending) {
        startCollectionSyncWatcher();
      }
    })
    .catch(() => {});
});
