import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { md5 } from '../src/osuParser.js';
import {
  deleteRateVersion,
  finalizeStagedVersions,
  loadState,
  restoreBeatmap,
  saveState,
} from '../src/manager.js';
import { resolveBeatmapOrigin } from '../src/nowPlaying.js';
import { createHudController } from '../src/hudController.js';
import { serializeCollectionDb } from '../src/collectionDb.js';
import { getRecentLogs, logError, logInfo, logWarn } from '../src/logger.js';
import { runDiagnostics } from '../src/diagnostics.js';
import { createAppServer } from '../src/server.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fosu-int-'));
const logDir = path.join(tmpDir, 'logs');
process.env.FOSU_LOG_DIR = logDir;

const fakeOsuDir = path.join(tmpDir, 'osu');
const fakeSongsDir = path.join(fakeOsuDir, 'Songs');
const mapADir = path.join(fakeSongsDir, 'Pack', 'MapA');
const mapBDir = path.join(fakeSongsDir, 'Pack', 'MapB');
const mapCDir = path.join(fakeSongsDir, 'Pack', 'MapC');
const fakeStagedDir = path.join(tmpDir, 'staged');
fs.mkdirSync(mapADir, { recursive: true });
fs.mkdirSync(mapBDir, { recursive: true });
fs.mkdirSync(mapCDir, { recursive: true });
fs.mkdirSync(fakeStagedDir, { recursive: true });

const mapAPath = path.join(mapADir, 'ArtistA - SongA (Mapper) [Hard].osu');
const mapBPath = path.join(mapBDir, 'ArtistB - SongB (Mapper) [Insane].osu');
const mapCPath = path.join(mapCDir, 'ArtistC - SongC (Mapper) [Extra].osu');

function makeSampleOsu(title, artist, version) {
  return [
    'osu file format v14',
    '',
    '[General]',
    'AudioFilename: audio.mp3',
    'AudioLeadIn: 0',
    'PreviewTime: 3000',
    'Mode: 3',
    '',
    '[Metadata]',
    `Title:${title}`,
    `Artist:${artist}`,
    'Creator:Mapper',
    `Version:${version}`,
    'BeatmapID:1001',
    'BeatmapSetID:2002',
    '',
    '[Difficulty]',
    'CircleSize:4',
    'OverallDifficulty:8',
    'ApproachRate:9',
    '',
    '[TimingPoints]',
    '1000,500,4,1,0,100,1,0',
    '',
    '[HitObjects]',
    '64,192,1000,1,0,0:0:0:0:',
    '192,192,1500,1,0,0:0:0:0:',
    '',
  ].join('\r\n');
}

function generateSilentMp3(outPath) {
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
    '-t', '0.4',
    '-codec:a', 'libmp3lame',
    outPath,
  ]);
}

/**
 * Minimal RFC 6455 text frame encoder for our in-process mock tosu /websocket/v2 server.
 */
function encodeWsTextFrame(str) {
  const payload = Buffer.from(str, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const hdr = Buffer.alloc(4);
  hdr[0] = 0x81;
  hdr[1] = 126;
  hdr.writeUInt16BE(payload.length, 2);
  return Buffer.concat([hdr, payload]);
}

async function waitFor(predicate, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

let mockTosuServer = null;
const wsSockets = new Set();
let hud = null;
let wsHud = null;
let appServer = null;
let appHud = null;

try {
  // 1. Structured JSONL logger verification (incl. Error & circular safety)
  const circular = { name: 'loop' };
  circular.self = circular;
  logInfo('test-scope', 'boot', { circular, count: 1n });
  logWarn('test-scope', 'minor_warn', { detail: 'ok' });
  logError('test-scope', 'boom', { error: new Error('sample failure') });

  const allLogs = getRecentLogs({ limit: 50, scope: 'test-scope' });
  assert.equal(allLogs.entries.length, 3);
  assert.equal(allLogs.entries[0].count, '1');
  assert.equal(allLogs.entries[0].circular.self, '[Circular]');
  assert.equal(allLogs.entries[2].error.message, 'sample failure');
  const errOnly = getRecentLogs({ limit: 50, scope: 'test-scope', level: 'error' });
  assert.equal(errOnly.entries.length, 1);
  assert.equal(errOnly.entries[0].event, 'boom');

  // 2. Prepare 3 synthetic beatmaps with pinned historical mtimes
  generateSilentMp3(path.join(mapADir, 'audio.mp3'));
  generateSilentMp3(path.join(mapBDir, 'audio.mp3'));
  generateSilentMp3(path.join(mapCDir, 'audio.mp3'));
  fs.writeFileSync(mapAPath, makeSampleOsu('SongA', 'ArtistA', 'Hard'), 'utf8');
  fs.writeFileSync(mapBPath, makeSampleOsu('SongB', 'ArtistB', 'Insane'), 'utf8');
  fs.writeFileSync(mapCPath, makeSampleOsu('SongC', 'ArtistC', 'Extra'), 'utf8');

  const histDate = new Date('2023-06-01T08:00:00.000Z');
  for (const fp of [mapAPath, mapBPath, mapCPath]) {
    fs.utimesSync(fp, histDate, histDate);
  }
  const origMtimeA = fs.statSync(mapAPath).mtimeMs;
  const origMtimeB = fs.statSync(mapBPath).mtimeMs;
  const origMtimeC = fs.statSync(mapCPath).mtimeMs;
  const origMd5A = md5(fs.readFileSync(mapAPath));
  const origMd5B = md5(fs.readFileSync(mapBPath));
  const origMd5C = md5(fs.readFileSync(mapCPath));

  // Mock tosu v2 HTTP + WebSocket server
  const tosuPayload = {
    state: { number: 5 },
    folders: { songs: fakeSongsDir, beatmap: path.join('Pack', 'MapA') },
    files: { beatmap: path.basename(mapAPath) },
    beatmap: { title: 'SongA', version: 'Hard' },
  };
  mockTosuServer = http.createServer((req, res) => {
    if (req.url === '/json/v2') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(tosuPayload));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  mockTosuServer.on('upgrade', (req, socket) => {
    if (req.url !== '/websocket/v2') {
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    wsSockets.add(socket);
    socket.on('close', () => wsSockets.delete(socket));
    socket.on('error', () => wsSockets.delete(socket));
    socket.write(encodeWsTextFrame(JSON.stringify(tosuPayload)));
  });
  const pushWsPayload = (payload) => {
    const frame = encodeWsTextFrame(JSON.stringify(payload));
    for (const sock of wsSockets) {
      try { sock.write(frame); } catch {}
    }
  };

  await new Promise((resolve) => mockTosuServer.listen(0, '127.0.0.1', resolve));
  const { port: tosuPort } = mockTosuServer.address();

  const mockGetNowPlaying = async () => {
    const res = await fetch(`http://127.0.0.1:${tosuPort}/json/v2`);
    const data = await res.json();
    const candidate = path.resolve(path.join(data.folders.songs, data.folders.beatmap, data.files.beatmap));
    const origin = resolveBeatmapOrigin(candidate);
    return {
      connected: true,
      source: 'tosu-v2',
      path: origin.originalPath,
      rawPath: origin.rawPath,
      isGeneratedCopy: origin.isGeneratedCopy,
      stateNumber: data.state.number,
      title: data.beatmap.title,
      version: data.beatmap.version,
    };
  };

  // =========================================================================
  // Part A: Manual apply -> gameplay -> immediate post-play mtime restore ->
  //         zero new .osu in Songs/ during runtime -> exit-only finalization
  // =========================================================================
  hud = createHudController({
    getNowPlaying: mockGetNowPlaying,
    pollIntervalMs: 60_000,
    enableTosuWs: false,
    autoRate: false,
    autoRateDebounceMs: 30,
    syncCollections: false,
  });

  // A1: Song select on Map A
  await hud.pollOnce();
  assert.equal(hud.getSnapshot().currentPath, path.resolve(mapAPath));

  // A2: Apply 1.20x in-place -> Map A overridden, permanent copy staged (zero new .osu in folder)
  const snapApply = await hud.handleAction('apply', { rate: 1.2, syncCollections: false });
  assert.equal(snapApply.messageType, 'ok');
  assert.equal(snapApply.beatmap.activeRate, 1.2);
  assert.deepEqual(
    fs.readdirSync(mapADir).filter((f) => f.endsWith('.osu')),
    [path.basename(mapAPath)],
    'No duplicate .osu in folder while overridden'
  );
  assert.notEqual(md5(fs.readFileSync(mapAPath)), origMd5A);

  // A3: Enter gameplay (state 2) on Map A -> override stays active (for Quick Retry) and marked played
  tosuPayload.state.number = 2;
  await hud.pollOnce();
  assert.notEqual(md5(fs.readFileSync(mapAPath)), origMd5A, 'Override stays active during gameplay');
  assert.equal(loadState().beatmaps[path.resolve(mapAPath)].versions['1.20x_pt_raw'].played, true);

  // A4: Results (state 7) -> Map A IMMEDIATELY restored with original bytes + original mtime!
  //     AND zero new .osu written to Songs/ (still staged in data/staged/)
  tosuPayload.state.number = 7;
  await hud.pollOnce();
  assert.equal(md5(fs.readFileSync(mapAPath)), origMd5A, 'Map A immediately restored on 2->7');
  assert.ok(
    Math.abs(fs.statSync(mapAPath).mtimeMs - origMtimeA) < 1000,
    'Map A original mtime preserved on post-play restore'
  );
  assert.deepEqual(
    fs.readdirSync(mapADir).filter((f) => f.endsWith('.osu')),
    [path.basename(mapAPath)],
    'Zero new .osu files written into Songs/ while osu! is running'
  );

  // A5: Return to Song Select (5) on Map A -> stays original, still zero new .osu in Songs/
  tosuPayload.state.number = 5;
  await hud.pollOnce();
  assert.equal(md5(fs.readFileSync(mapAPath)), origMd5A);

  // A6: Simulate osu! exit finalization -> permanent 1.20x .osu materializes cleanly
  //     and played Map A original mtime bumps strictly forward so osu!.db re-hashes on next launch
  const finA = finalizeStagedVersions();
  assert.equal(finA.materialized.length, 1);
  assert.ok(finA.refreshedOriginals.includes(path.resolve(mapAPath)));
  assert.ok(fs.statSync(mapAPath).mtimeMs > origMtimeA + 1000);
  const osuFilesAfterFinA = fs.readdirSync(mapADir).filter((f) => f.endsWith('.osu')).sort();
  assert.equal(osuFilesAfterFinA.length, 2, 'Map A permanent 1.20x materialized on exit finalization');
  assert.ok(osuFilesAfterFinA.includes('ArtistA - SongA (Mapper) [Hard 1.20x].osu'));

  // Verify lifecycle events were captured in JSONL log
  const tosuLogs = getRecentLogs({ limit: 100, scope: 'tosu' }).entries;
  assert.ok(tosuLogs.some((e) => e.event === 'state_transition' && e.prevState === 5 && e.state === 2));
  assert.ok(tosuLogs.some((e) => e.event === 'state_transition' && e.prevState === 2 && e.state === 7));
  const postPlayLogs = getRecentLogs({ limit: 100, scope: 'hud', event: 'auto_restore_after_play' }).entries;
  assert.equal(postPlayLogs.length, 1);

  // =========================================================================
  // Part B: Auto-Rate mode (debounce + fast-scroll cancel + played kept +
  //         Strategy 2A no-reapply + Strategy 1A unplayed discard + skip generated)
  // =========================================================================
  await hud.handleAction('setRate', { rate: 1.2, keepPitch: false });
  await hud.handleAction('setAutoRate', { enabled: true, skipSave: true });
  assert.equal(hud.getSnapshot().autoRate, true);

  // Fast scroll: Map A -> Map C -> Map B within 5ms (< 30ms debounce) -> ONLY Map B should be generated!
  tosuPayload.state.number = 5;
  tosuPayload.folders.beatmap = path.join('Pack', 'MapC');
  tosuPayload.files.beatmap = path.basename(mapCPath);
  tosuPayload.beatmap = { title: 'SongC', version: 'Extra' };
  await hud.pollOnce();

  tosuPayload.folders.beatmap = path.join('Pack', 'MapB');
  tosuPayload.files.beatmap = path.basename(mapBPath);
  tosuPayload.beatmap = { title: 'SongB', version: 'Insane' };
  await hud.pollOnce();

  await hud.waitForAutoIdle();
  assert.equal(md5(fs.readFileSync(mapCPath)), origMd5C, 'Fast-scrolled Map C must NOT have been generated');
  assert.notEqual(md5(fs.readFileSync(mapBPath)), origMd5B, 'Settled Map B must be auto-overridden to 1.20x');
  assert.deepEqual(
    fs.readdirSync(mapBDir).filter((f) => f.endsWith('.osu')),
    [path.basename(mapBPath)],
    'Auto-Rate writes zero new .osu into Songs/ while osu! runs'
  );

  // Play Map B (5 -> 2) then finish (2 -> 7 -> 5) -> marked played, immediately restored with original mtime,
  // and Strategy 2A suppresses auto-reapply while cursor remains on Map B!
  tosuPayload.state.number = 2;
  await hud.pollOnce();
  tosuPayload.state.number = 7;
  await hud.pollOnce();
  assert.equal(md5(fs.readFileSync(mapBPath)), origMd5B, 'Map B restored right after play');
  assert.ok(Math.abs(fs.statSync(mapBPath).mtimeMs - origMtimeB) < 1000, 'Map B mtime preserved');

  tosuPayload.state.number = 5;
  await hud.pollOnce();
  await new Promise((r) => setTimeout(r, 70));
  await hud.waitForAutoIdle();
  assert.equal(md5(fs.readFileSync(mapBPath)), origMd5B, 'Strategy 2A: stays 1.00x on same map after play');

  // Switch to Map C and settle (auto-generates 1.20x), do NOT play it -> switch back to Map A -> Map C restored
  tosuPayload.folders.beatmap = path.join('Pack', 'MapC');
  tosuPayload.files.beatmap = path.basename(mapCPath);
  tosuPayload.beatmap = { title: 'SongC', version: 'Extra' };
  await hud.pollOnce();
  await hud.waitForAutoIdle();
  assert.notEqual(md5(fs.readFileSync(mapCPath)), origMd5C, 'Map C auto-overridden after settling');

  // Turn off Auto-Rate -> immediately restores Map C with original mtime
  await hud.handleAction('setAutoRate', { enabled: false, skipSave: true });
  assert.equal(md5(fs.readFileSync(mapCPath)), origMd5C, 'Disabling Auto-Rate immediately restores active map');
  assert.ok(Math.abs(fs.statSync(mapCPath).mtimeMs - origMtimeC) < 1000, 'Map C mtime preserved');

  // Exit finalization (Strategy 1A):
  // - Played Map B 1.20x MUST be materialized into Songs/ and Map B original mtime bumped
  // - Unplayed Auto-Rate Map C 1.20x MUST be discarded (no .osu, audio cleaned, original mtime untouched!)
  const finB = finalizeStagedVersions();
  const mapBPerm = path.join(mapBDir, 'ArtistB - SongB (Mapper) [Insane 1.20x].osu');
  const mapCPerm = path.join(mapCDir, 'ArtistC - SongC (Mapper) [Extra 1.20x].osu');
  assert.ok(fs.existsSync(mapBPerm), 'Played Auto-Rate Map B materialized on exit');
  assert.ok(fs.statSync(mapBPath).mtimeMs > origMtimeB + 1000, 'Played Map B original mtime bumped on exit');
  assert.ok(!fs.existsSync(mapCPerm), 'Unplayed Auto-Rate Map C discarded on exit');
  assert.ok(Math.abs(fs.statSync(mapCPath).mtimeMs - origMtimeC) < 1000, 'Unplayed Map C original mtime untouched');
  assert.ok(
    !fs.existsSync(path.join(mapCDir, 'audio_1.20x.mp3')),
    'Unplayed Auto-Rate Map C audio cleaned on exit'
  );
  assert.ok(finB.discarded.some((d) => path.resolve(d.originalPath) === path.resolve(mapCPath)));

  // Selecting an already-generated permanent copy in Auto-Rate mode must SKIP (no double-scaling)
  await hud.handleAction('setAutoRate', { enabled: true, skipSave: true });
  const permMd5B = md5(fs.readFileSync(mapBPerm));
  tosuPayload.state.number = 5;
  tosuPayload.folders.beatmap = path.join('Pack', 'MapB');
  tosuPayload.files.beatmap = path.basename(mapBPerm);
  tosuPayload.beatmap = { title: 'SongB', version: 'Insane 1.20x' };
  await hud.pollOnce();
  await new Promise((r) => setTimeout(r, 70));
  await hud.waitForAutoIdle();
  assert.equal(md5(fs.readFileSync(mapBPerm)), permMd5B, 'Auto-Rate skips permanent generated copies');
  assert.equal(md5(fs.readFileSync(mapBPath)), origMd5B);
  await hud.handleAction('setAutoRate', { enabled: false, skipSave: true });

  // =========================================================================
  // Part C: Real tosu v2 WebSocket client (/websocket/v2) instant transition test
  // =========================================================================
  tosuPayload.state.number = 5;
  tosuPayload.folders.beatmap = path.join('Pack', 'MapC');
  tosuPayload.files.beatmap = path.basename(mapCPath);
  tosuPayload.beatmap = { title: 'SongC', version: 'Extra' };

  wsHud = createHudController({
    getNowPlaying: async () => ({ connected: false, source: 'none', path: null }),
    enableTosuWs: true,
    tosuWsUrl: `ws://127.0.0.1:${tosuPort}/websocket/v2`,
    pollIntervalMs: 60_000,
    autoRate: true,
    autoRateDebounceMs: 25,
    syncCollections: false,
  });
  wsHud.ensureStarted();

  await waitFor(() => wsHud.getSnapshot().wsConnected === true);
  // Wait for WS-triggered Auto-Rate on Map C
  await waitFor(() => md5(fs.readFileSync(mapCPath)) !== origMd5C);

  // Push Gameplay (2) then Results (7) over real WebSocket
  pushWsPayload({ ...tosuPayload, state: { number: 2 } });
  await waitFor(() => wsHud.getSnapshot().lastStateNumber === 2);
  assert.equal(loadState().beatmaps[path.resolve(mapCPath)].versions['1.20x_pt_raw'].played, true);

  pushWsPayload({ ...tosuPayload, state: { number: 7 } });
  await waitFor(() => md5(fs.readFileSync(mapCPath)) === origMd5C);
  assert.ok(Math.abs(fs.statSync(mapCPath).mtimeMs - origMtimeC) < 1000, 'WS post-play restore preserves mtime');

  wsHud.shutdown();
  wsHud = null;
  finalizeStagedVersions();
  assert.ok(fs.existsSync(mapCPerm), 'WS-played Map C materialized on exit');

  // =========================================================================
  // Part D: Diagnostics checker (healthy state vs injected faults)
  // =========================================================================
  const stateNow = loadState();
  const isolatedState = {
    beatmaps: {
      [path.resolve(mapAPath)]: stateNow.beatmaps[path.resolve(mapAPath)],
    },
  };
  const healthy = runDiagnostics({
    osuDir: fakeOsuDir,
    songsDir: fakeSongsDir,
    state: isolatedState,
    stagedDir: fakeStagedDir,
    skipLogs: true,
  });
  assert.equal(healthy.ok, true, `Expected healthy diagnostics, got: ${JSON.stringify(healthy.issues)}`);
  assert.equal(healthy.summary.errors, 0);
  assert.equal(healthy.summary.warnings, 0);

  // Inject 4 faults: duplicate MD5 in folder, original mismatch, orphaned staged file, collection.db missing rate MD5
  const dupPath = path.join(mapADir, 'DuplicateCopy.osu');
  fs.copyFileSync(path.join(mapADir, 'ArtistA - SongA (Mapper) [Hard 1.20x].osu'), dupPath);
  fs.writeFileSync(path.join(fakeStagedDir, 'orphan.osu'), 'dummy', 'utf8');
  fs.writeFileSync(
    path.join(fakeOsuDir, 'collection.db'),
    serializeCollectionDb({ version: 20261118, collections: [{ name: 'TestPack', hashes: [origMd5A] }] })
  );
  // Corrupt Map A original on disk while no override is active
  fs.writeFileSync(mapAPath, 'corrupted', 'utf8');

  const faulty = runDiagnostics({
    osuDir: fakeOsuDir,
    songsDir: fakeSongsDir,
    state: isolatedState,
    stagedDir: fakeStagedDir,
    skipLogs: true,
  });
  const codes = new Set(faulty.issues.map((i) => i.code));
  assert.equal(faulty.ok, false);
  assert.ok(codes.has('duplicate_md5_in_folder'), 'Should detect duplicate MD5 in folder');
  assert.ok(codes.has('original_md5_mismatch'), 'Should detect un-restored / mismatched original MD5');
  assert.ok(codes.has('orphaned_staged_file'), 'Should detect orphaned staged file');
  assert.ok(codes.has('collection_sync_pending'), 'Should detect pending collection.db sync');

  // =========================================================================
  // Part E: HTTP server security (Origin/CORS), 1.00x apply restore & guards
  // =========================================================================
  const created = createAppServer({
    port: 0,
    hudOptions: { enableTosuWs: false, autoRate: false, syncCollections: false },
  });
  appServer = created.server;
  appHud = created.hud;
  await new Promise((resolve) => appServer.listen(0, '127.0.0.1', resolve));
  const { port: appPort } = appServer.address();
  const appBase = `http://127.0.0.1:${appPort}`;

  // Cross-origin mutating requests must be rejected with 403
  const evilPost = await fetch(`${appBase}/api/config`, {
    method: 'POST',
    headers: { Origin: 'https://evil.example', 'Content-Type': 'text/plain' },
    body: JSON.stringify({ tosuDir: 'C:\\Windows\\System32\\cmd.exe' }),
  });
  assert.equal(evilPost.status, 403, 'Cross-origin POST /api/config must be blocked');

  const tosuPost = await fetch(`${appBase}/api/launch-tosu`, {
    method: 'POST',
    headers: { Origin: 'http://127.0.0.1:24050' },
  });
  assert.equal(tosuPost.status, 403, 'tosu origin must not access POST /api/launch-tosu');

  // Read-only /api/hud allows tosu loopback origin and rejects external origins
  const tosuHudGet = await fetch(`${appBase}/api/hud`, {
    headers: { Origin: 'http://127.0.0.1:24050' },
  });
  assert.equal(tosuHudGet.status, 200);
  assert.equal(tosuHudGet.headers.get('access-control-allow-origin'), 'http://127.0.0.1:24050');

  const evilHudGet = await fetch(`${appBase}/api/hud`, {
    headers: { Origin: 'https://evil.example' },
  });
  assert.equal(evilHudGet.status, 403, 'External origin must be blocked even on /api/hud');

  // /api/open-folder rejects non-directory paths
  const openFileRes = await fetch(`${appBase}/api/open-folder`, {
    method: 'POST',
    headers: { Origin: appBase, 'Content-Type': 'application/json' },
    body: JSON.stringify({ folder: mapAPath }),
  });
  assert.equal(openFileRes.status, 400, '/api/open-folder must reject file paths');

  // /hud redirects to /hud/ and serves nested overlay assets while blocking path traversal
  const hudRedirect = await fetch(`${appBase}/hud?lang=zh`, { redirect: 'manual' });
  assert.equal(hudRedirect.status, 302);
  assert.equal(hudRedirect.headers.get('location'), '/hud/?lang=zh');

  const hudHtmlRes = await fetch(`${appBase}/hud/`);
  assert.equal(hudHtmlRes.status, 200);
  assert.ok((hudHtmlRes.headers.get('content-type') || '').includes('text/html'));

  const hudJsRes = await fetch(`${appBase}/hud/index.js`);
  assert.equal(hudJsRes.status, 200);
  assert.ok((hudJsRes.headers.get('content-type') || '').includes('text/javascript'));

  const hudSocketRes = await fetch(`${appBase}/hud/js/socket.js`);
  assert.equal(hudSocketRes.status, 200);
  assert.ok((hudSocketRes.headers.get('content-type') || '').includes('text/javascript'));

  const hudCssRes = await fetch(`${appBase}/hud/styles/main.css`);
  assert.equal(hudCssRes.status, 200);
  assert.ok((hudCssRes.headers.get('content-type') || '').includes('text/css'));

  const hudTraversal = await fetch(`${appBase}/hud/..%2F..%2Fpackage.json`);
  assert.equal(hudTraversal.status, 404, 'Path traversal under /hud/ must be blocked');

  // /api/apply at 1.00x restores cleanly and sets restore HUD message (not "applied 1.00x")
  const apply1xRes = await fetch(`${appBase}/api/apply`, {
    method: 'POST',
    headers: { Origin: appBase, 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: mapAPath, rate: 1.0, syncCollections: false }),
  });
  assert.equal(apply1xRes.status, 200);
  const apply1xData = await apply1xRes.json();
  assert.equal(apply1xData.result.activeRate, 1.0);
  assert.equal(appHud.getSnapshot().messageEn, 'Restored 1.00x original');

  // Restore Map A via restoreBeatmap so cleanup is tidy
  restoreBeatmap(mapAPath);
  assert.equal(md5(fs.readFileSync(mapAPath)), origMd5A);
  assert.equal(md5(fs.readFileSync(mapBPath)), origMd5B);
  assert.equal(md5(fs.readFileSync(mapCPath)), origMd5C);
  deleteRateVersion(mapAPath, '1.20x_pt_raw');
  deleteRateVersion(mapBPath, '1.20x_pt_raw');
  deleteRateVersion(mapCPath, '1.20x_pt_raw');

  console.log('ALL INTEGRATION TESTS PASSED');
} finally {
  if (appHud) appHud.shutdown();
  if (appServer) {
    await new Promise((resolve) => appServer.close(resolve));
  }
  if (wsHud) wsHud.shutdown();
  if (hud) hud.shutdown();
  for (const sock of wsSockets) {
    try { sock.destroy(); } catch {}
  }
  if (mockTosuServer) {
    await new Promise((resolve) => mockTosuServer.close(resolve));
  }
  const state = loadState();
  let dirty = false;
  for (const p of [mapAPath, mapBPath, mapCPath]) {
    const abs = path.resolve(p);
    const entry = state.beatmaps[abs];
    if (entry) {
      if (entry.backupPath && fs.existsSync(entry.backupPath)) fs.unlinkSync(entry.backupPath);
      if (entry.overrideBackupPath && fs.existsSync(entry.overrideBackupPath)) fs.unlinkSync(entry.overrideBackupPath);
      for (const v of Object.values(entry.versions || {})) {
        if (v.stagedPath && fs.existsSync(v.stagedPath)) fs.unlinkSync(v.stagedPath);
      }
      delete state.beatmaps[abs];
      dirty = true;
    }
  }
  if (dirty) saveState(state);
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
