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
  loadConfig,
  restoreAll,
  restoreBeatmap,
  saveConfig,
  searchSongs,
} from './manager.js';
import { getNowPlaying } from './nowPlaying.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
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
      } catch (err) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

async function handleApi(req, res, url) {
  try {
    if (req.method === 'GET' && url.pathname === '/api/config') {
      return sendJson(res, 200, {
        config: loadConfig(),
        activeOverrides: getActiveOverrides(),
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/config') {
      const body = await readJsonBody(req);
      const updated = saveConfig(body);
      return sendJson(res, 200, { config: updated });
    }

    if (req.method === 'GET' && url.pathname === '/api/songs') {
      const q = url.searchParams.get('q') || '';
      const force = url.searchParams.get('refresh') === '1';
      return sendJson(res, 200, searchSongs(q, 80, force));
    }

    if (req.method === 'GET' && url.pathname === '/api/beatmap') {
      const p = url.searchParams.get('path');
      if (!p) return sendJson(res, 400, { error: 'Missing path parameter' });
      return sendJson(res, 200, getBeatmapInfo(p));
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
      });
      return sendJson(res, 200, {
        result,
        beatmap: getBeatmapInfo(body.path),
        activeOverrides: getActiveOverrides(),
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/restore') {
      const body = await readJsonBody(req);
      if (!body.path) return sendJson(res, 400, { error: 'Missing path' });
      const result = restoreBeatmap(body.path);
      return sendJson(res, 200, {
        result,
        beatmap: getBeatmapInfo(body.path),
        activeOverrides: getActiveOverrides(),
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/restore-all') {
      const restored = restoreAll();
      return sendJson(res, 200, { restored, activeOverrides: getActiveOverrides() });
    }

    if (req.method === 'POST' && url.pathname === '/api/delete-version') {
      const body = await readJsonBody(req);
      if (!body.path || !body.rateKey) {
        return sendJson(res, 400, { error: 'Missing path or rateKey' });
      }
      const result = deleteRateVersion(body.path, body.rateKey);
      return sendJson(res, 200, {
        result,
        beatmap: getBeatmapInfo(body.path),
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
  if (cfg.songsDir) {
    console.log(`[fosu] Songs 目录: ${cfg.songsDir}`);
  } else {
    console.log('[fosu] 未自动检测到 osu! 目录，请在网页右上角设置。');
  }
});
