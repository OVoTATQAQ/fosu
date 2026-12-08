import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { md5, transformOsu } from '../src/osuParser.js';
import {
  applyRate,
  deleteRateVersion,
  getTosuOverlayStatus,
  installTosuOverlay,
  loadState,
  restoreBeatmap,
  saveState,
} from '../src/manager.js';
import {
  getCollectionsForHash,
  parseCollectionDb,
  serializeCollectionDb,
  syncCollections,
} from '../src/collectionDb.js';
import { createHudController } from '../src/hudController.js';
import { startGlobalHotkeys, stopGlobalHotkeys } from '../src/hotkeys.js';
import { compileHotkeyBindings, HOTKEY_PRESETS, parseHotkeyString } from '../src/hotkeyDefs.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fosu-test-'));
const audioPath = path.join(tmpDir, 'audio.mp3');
const osuPath = path.join(tmpDir, 'Artist - Title (Mapper) [Hard].osu');

const sampleOsu = [
  'osu file format v14',
  '',
  '[General]',
  'AudioFilename: audio.mp3',
  'AudioLeadIn: 1200',
  'PreviewTime: 6000',
  'Mode: 3',
  '',
  '[Metadata]',
  'Title:Title',
  'Artist:Artist',
  'Creator:Mapper',
  'Version:Hard',
  'BeatmapID:123456',
  'BeatmapSetID:654321',
  '',
  '[Difficulty]',
  'CircleSize:4',
  'OverallDifficulty:8',
  'ApproachRate:9',
  '',
  '[Events]',
  '2,2400,4800',
  '',
  '[TimingPoints]',
  '1200,600,4,1,0,100,1,0',
  '2400,-100,4,1,0,100,0,0',
  '',
  '[HitObjects]',
  '64,192,1200,1,0,0:0:0:0:',
  '192,192,2400,128,0,3600:0:0:0:0:',
  '',
].join('\r\n');

try {
  // Generate 0.5s silent test mp3 with ffmpeg
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
    '-t', '0.5',
    '-codec:a', 'libmp3lame',
    audioPath,
  ]);

  fs.writeFileSync(osuPath, sampleOsu, 'utf8');
  const origMd5 = md5(fs.readFileSync(osuPath));

  // 1. Apply 1.20x (pitch shifts, in-place + permanent version)
  const r1 = await applyRate(osuPath, 1.2, { keepPitch: false, scaleArOd: false, inPlace: true, syncCollections: false });
  assert.equal(r1.audioCached, false);
  assert.equal(r1.activeRate, 1.2);

  const permPath = r1.version.versionPath;
  assert.ok(fs.existsSync(permPath), 'Permanent version .osu should exist');
  assert.equal(path.basename(permPath), 'Artist - Title (Mapper) [Hard 1.20x].osu');
  assert.ok(fs.existsSync(r1.version.audioPath), 'Rate audio should exist');
  assert.ok(fs.statSync(r1.version.audioPath).size > 0, 'Rate audio should be non-empty');

  // Verify byte-for-byte MD5 match between in-place file and permanent version
  const inPlaceMd5 = md5(fs.readFileSync(osuPath));
  const permMd5 = md5(fs.readFileSync(permPath));
  assert.equal(inPlaceMd5, permMd5, 'In-place and permanent .osu must have identical MD5');
  assert.equal(inPlaceMd5, r1.version.md5);
  assert.notEqual(inPlaceMd5, origMd5);

  // Verify scaled fields
  const content = fs.readFileSync(permPath, 'utf8');
  assert.ok(content.includes('AudioFilename: audio_1.20x.mp3'));
  assert.ok(content.includes('AudioLeadIn: 1000'));
  assert.ok(content.includes('PreviewTime: 5000'));
  assert.ok(content.includes('Version:Hard 1.20x'));
  assert.ok(content.includes('BeatmapID:0'));
  assert.ok(content.includes('BeatmapSetID:654321'));
  assert.ok(content.includes('2,2000,4000'));
  assert.ok(content.includes('1000,500,4,1,0,100,1,0'));
  assert.ok(content.includes('2000,-100,4,1,0,100,0,0')); // SV preserved
  assert.ok(content.includes('64,192,1000,1,0,0:0:0:0:'));
  assert.ok(content.includes('192,192,2000,128,0,3000:0:0:0:0:')); // Mania LN endTime scaled

  // 2. Re-apply 1.20x -> should reuse cached audio and produce identical MD5
  const r2 = await applyRate(osuPath, 1.2, { keepPitch: false, scaleArOd: false, inPlace: true, syncCollections: false });
  assert.equal(r2.audioCached, true);
  assert.equal(r2.version.md5, r1.version.md5);

  // 2b. Variant filename isolation: keepPitch at same rate must NOT collide with pitch-shifted copy
  const rKp = await applyRate(osuPath, 1.2, { keepPitch: true, scaleArOd: false, inPlace: true, syncCollections: false });
  assert.equal(path.basename(rKp.version.versionPath), 'Artist - Title (Mapper) [Hard 1.20x KP].osu');
  assert.notEqual(rKp.version.versionPath, r1.version.versionPath);
  assert.ok(fs.existsSync(r1.version.versionPath), 'Original 1.20x permanent copy must remain untouched');
  assert.equal(md5(fs.readFileSync(r1.version.versionPath)), r1.version.md5);
  // Non-mania scaleArOd tag check
  const stdSample = sampleOsu.replace('Mode: 3', 'Mode: 0');
  const stdScaled = transformOsu(stdSample, { rate: 1.2, newAudioFilename: 'audio_1.20x.mp3', scaleArOd: true, keepPitch: false });
  assert.equal(stdScaled.newVersion, 'Hard 1.20x Scaled');
  // Mania ignores scaleArOd tag
  const maniaNoScale = transformOsu(sampleOsu, { rate: 1.2, newAudioFilename: 'audio_1.20x.mp3', scaleArOd: true, keepPitch: false });
  assert.equal(maniaNoScale.newVersion, 'Hard 1.20x');

  // 2c. In-place override targeting a highlighted generated copy (inPlaceTargetPath)
  restoreBeatmap(osuPath);
  assert.equal(md5(fs.readFileSync(osuPath)), origMd5);
  const rTarget = await applyRate(osuPath, 1.3, {
    keepPitch: false,
    scaleArOd: false,
    inPlace: true,
    inPlaceTargetPath: r1.version.versionPath,
    syncCollections: false,
  });
  assert.equal(rTarget.overrideTargetPath, r1.version.versionPath);
  assert.equal(md5(fs.readFileSync(osuPath)), origMd5, 'Original .osu must stay untouched when overriding generated copy');
  assert.equal(md5(fs.readFileSync(r1.version.versionPath)), rTarget.version.md5, 'Highlighted generated copy receives 1.30x bytes');
  restoreBeatmap(osuPath);
  assert.equal(md5(fs.readFileSync(r1.version.versionPath)), r1.version.md5, 'Restoring restores generated copy back to 1.20x bytes');
  deleteRateVersion(osuPath, rKp.version.rateKey);
  deleteRateVersion(osuPath, rTarget.version.rateKey);
  // Re-apply 1.20x once so step 3 tests restoring original .osu
  await applyRate(osuPath, 1.2, { keepPitch: false, scaleArOd: false, inPlace: true, syncCollections: false });

  // 3. Restore original -> original MD5 restored, permanent version kept
  const res = restoreBeatmap(osuPath);
  assert.equal(res.restored, true);
  assert.equal(md5(fs.readFileSync(osuPath)), origMd5);
  assert.ok(fs.existsSync(permPath), 'Permanent version must stay after restore');
  assert.ok(fs.existsSync(r1.version.audioPath), 'Rate audio must stay after restore');

  // 4. Delete version -> removes permanent .osu and unused audio
  const del = deleteRateVersion(osuPath, r1.version.rateKey);
  assert.equal(del.audioDeleted, true);
  assert.ok(!fs.existsSync(permPath));
  assert.ok(!fs.existsSync(r1.version.audioPath));

  // 5. HUD controller actions (step, togglePitch, apply, restore)
  const hud = createHudController();
  try {
    let snap = await hud.handleAction('setRate', { rate: 1.2, keepPitch: false });
    assert.equal(snap.targetRate, 1.2);
    snap = await hud.handleAction('step', { delta: 0.05 });
    assert.equal(snap.targetRate, 1.25);
    snap = await hud.handleAction('togglePitch');
    assert.equal(snap.keepPitch, true);
    snap = await hud.handleAction('apply', { path: osuPath });
    assert.equal(snap.busy, false);
    assert.equal(snap.messageType, 'ok');
    assert.equal(snap.beatmap.activeRate, 1.25);
    assert.equal(snap.beatmap.activeKeepPitch, true);
    snap = await hud.handleAction('restore', { path: osuPath });
    assert.equal(snap.beatmap.activeRate, 1.0);
    // Clean up 1.25x copy created by HUD test
    deleteRateVersion(osuPath, '1.25x_kp_raw');
  } finally {
    hud.shutdown();
  }

  // 6. tosu overlay installer & env detection
  const fakeTosu = path.join(tmpDir, 'fake-tosu');
  fs.mkdirSync(fakeTosu, { recursive: true });
  fs.writeFileSync(path.join(fakeTosu, 'tosu.env'), 'ENABLE_INGAME_OVERLAY=false\n', 'utf8');
  const overlaySrc = path.resolve(import.meta.dirname, '..', 'tosu-overlay', 'fosu-hud');
  assert.equal(getTosuOverlayStatus(fakeTosu).installed, false);
  const inst = installTosuOverlay(fakeTosu, overlaySrc);
  assert.equal(inst.installed, true);
  assert.equal(inst.ingameOverlayEnabled, false);
  assert.ok(fs.existsSync(path.join(fakeTosu, 'static', 'fosu-hud', 'metadata.txt')));
  assert.ok(fs.existsSync(path.join(fakeTosu, 'static', 'fosu-hud', 'index.html')));
  fs.writeFileSync(path.join(fakeTosu, 'tosu.env'), 'ENABLE_INGAME_OVERLAY=true\n', 'utf8');
  assert.equal(getTosuOverlayStatus(fakeTosu).ingameOverlayEnabled, true);

  // 7. Inline JS syntax validation for Web UI and tosu HUD overlay
  for (const rel of ['public/index.html', 'tosu-overlay/fosu-hud/index.html']) {
    const htmlPath = path.resolve(import.meta.dirname, '..', rel);
    const html = fs.readFileSync(htmlPath, 'utf8');
    const m = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(m, `Missing <script> in ${rel}`);
    new vm.Script(m[1], { filename: rel });
  }

  // 8. Hotkey parser, presets, and Windows global hotkeys helper registration
  assert.equal(parseHotkeyString('alt+left', true).label, 'Alt+Left');
  assert.equal(parseHotkeyString('Alt+Num+', true).vk, 0x6b);
  assert.equal(parseHotkeyString('f6', false).vk, 0x75);
  assert.equal(parseHotkeyString('Ctrl+Alt+-', true).vk, 0xbd);
  const compiledArrows = compileHotkeyBindings(HOTKEY_PRESETS.arrows);
  assert.equal(compiledArrows.compiled.length, 7);
  const compiledPartial = compileHotkeyBindings({ ...HOTKEY_PRESETS.arrows, togglePitch: '' });
  assert.equal(compiledPartial.compiled.length, 6);

  if (process.platform === 'win32') {
    const testBindings = {
      stepDown05: 'Ctrl+Alt+Shift+F11',
      stepUp05: 'Ctrl+Alt+Shift+F12',
      stepDown01: '',
      stepUp01: '',
      apply: '',
      restore: '',
      togglePitch: '',
    };
    const hkStatus = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        stopGlobalHotkeys();
        reject(new Error('Global hotkey helper timed out'));
      }, 15000);
      startGlobalHotkeys(
        testBindings,
        () => {},
        (st) => {
          if (st.active || st.error) {
            clearTimeout(timer);
            stopGlobalHotkeys();
            resolve(st);
          }
        }
      );
    });
    assert.equal(hkStatus.active, true, `Hotkey helper failed: ${hkStatus.error}`);
    assert.ok(hkStatus.registered.includes('Ctrl+Alt+Shift+F11'), 'Expected Ctrl+Alt+Shift+F11 registered');
    assert.ok(hkStatus.registered.includes('Ctrl+Alt+Shift+F12'), 'Expected Ctrl+Alt+Shift+F12 registered');
  }

  // 9. collection.db binary round-trip and MD5 inheritance sync
  const fakeColDbPath = path.join(tmpDir, 'collection.db');
  const fakeColBakDir = path.join(tmpDir, 'col-backups');
  const sampleColDb = {
    version: 20261118,
    collections: [
      { name: '【入门包】120 Jack Practice', hashes: [origMd5, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'] },
      { name: 'Empty Collection', hashes: [] },
      { name: 'Other Pack', hashes: ['bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'] },
    ],
  };
  const encodedCol = serializeCollectionDb(sampleColDb);
  const decodedCol = parseCollectionDb(encodedCol);
  assert.deepEqual(decodedCol, sampleColDb);
  assert.equal(Buffer.compare(serializeCollectionDb(decodedCol), encodedCol), 0);
  fs.writeFileSync(fakeColDbPath, encodedCol);
  assert.deepEqual(getCollectionsForHash(fakeColDbPath, origMd5), ['【入门包】120 Jack Practice']);

  const rateMd5A = '11111111111111111111111111111111';
  const rateMd5B = '22222222222222222222222222222222';
  const sync1 = syncCollections(
    fakeColDbPath,
    [{ sourceHashes: [origMd5], targetHashes: [rateMd5A, rateMd5B] }],
    fakeColBakDir
  );
  assert.equal(sync1.synced, true);
  assert.equal(sync1.added.length, 2);
  assert.ok(fs.existsSync(path.join(fakeColBakDir, 'collection.db.orig.bak')));
  assert.deepEqual(getCollectionsForHash(fakeColDbPath, rateMd5A), ['【入门包】120 Jack Practice']);
  assert.deepEqual(getCollectionsForHash(fakeColDbPath, rateMd5B), ['【入门包】120 Jack Practice']);
  const afterCol = parseCollectionDb(fs.readFileSync(fakeColDbPath));
  assert.equal(afterCol.collections[1].hashes.length, 0, 'Empty collection untouched');
  assert.equal(afterCol.collections[2].hashes.length, 1, 'Unrelated collection untouched');
  // Idempotent on second sync
  const sync2 = syncCollections(
    fakeColDbPath,
    [{ sourceHashes: [origMd5], targetHashes: [rateMd5A, rateMd5B] }],
    fakeColBakDir
  );
  assert.equal(sync2.added.length, 0);

  console.log('ALL TESTS PASSED');
} finally {
  // Clean up test entry from fosu state/backups
  const state = loadState();
  const abs = path.resolve(osuPath);
  if (state.beatmaps[abs]) {
    if (fs.existsSync(state.beatmaps[abs].backupPath)) {
      fs.unlinkSync(state.beatmaps[abs].backupPath);
    }
    delete state.beatmaps[abs];
    saveState(state);
  }
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
