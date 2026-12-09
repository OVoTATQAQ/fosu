import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { md5, parseOsuMetadata, scaleEventLine, scaleOD, transformOsu } from '../src/osuParser.js';
import {
  applyRate,
  deleteRateVersion,
  finalizeStagedVersions,
  getBeatmapInfo,
  getPendingStagedSummary,
  getTosuOverlayStatus,
  installTosuOverlay,
  loadState,
  markActiveVersionPlayed,
  normalizeDebounceMs,
  refreshInstalledTosuOverlay,
  restoreBeatmap,
  saveState,
} from '../src/manager.js';
import { generateRateAudio } from '../src/audio.js';
import {
  getCollectionsForHash,
  parseCollectionDb,
  serializeCollectionDb,
  syncCollections,
} from '../src/collectionDb.js';
import { readScoresForHashes } from '../src/scoresDb.js';
import { createHudController } from '../src/hudController.js';
import { startGlobalHotkeys, stopGlobalHotkeys } from '../src/hotkeys.js';
import { compileHotkeyBindings, HOTKEY_PRESETS, parseHotkeyString } from '../src/hotkeyDefs.js';
import { evaluateCors } from '../src/server.js';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fosu-test-'));
process.env.FOSU_LOG_DIR = path.join(tmpDir, 'logs');
const audioPath = path.join(tmpDir, 'audio.mp3');
const osuPath = path.join(tmpDir, 'Artist - Title (Mapper) [Hard].osu');
const osuPath2 = path.join(tmpDir, 'Various Artists - Pack (Mapper) [Juliet [Oce]].osu');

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
  // Pin a historical mtime to verify mtime preservation across override -> restore
  const origMtime = new Date('2024-01-15T12:00:00.000Z');
  fs.utimesSync(osuPath, origMtime, origMtime);
  const origMtimeMs = fs.statSync(osuPath).mtimeMs;
  const origMd5 = md5(fs.readFileSync(osuPath));

  // 0. Abortable audio generation rejects cleanly before spawning ffmpeg
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(
    () => generateRateAudio(audioPath, path.join(tmpDir, 'aborted_1.30x.mp3'), 1.3, false, { signal: preAborted.signal }),
    (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')
  );
  assert.ok(!fs.existsSync(path.join(tmpDir, 'aborted_1.30x.mp3')));

  // 1. Apply 1.20x (pitch shifts, in-place override + staged permanent version)
  const r1 = await applyRate(osuPath, 1.2, { keepPitch: false, scaleArOd: false, inPlace: true, syncCollections: false });
  assert.equal(r1.audioCached, false);
  assert.equal(r1.activeRate, 1.2);
  assert.equal(r1.staged, true, 'Permanent copy must be staged outside Songs/ while override is active');
  assert.equal(r1.keepOnExit, true, 'Manual apply must be marked keepOnExit=true');

  const permPath = r1.version.versionPath;
  assert.equal(path.basename(permPath), 'Artist - Title (Mapper) [Hard 1.20x].osu');
  assert.ok(!fs.existsSync(permPath), 'Permanent .osu must NOT coexist in Songs/ during active override (prevents duplicates)');
  assert.ok(r1.version.stagedPath && fs.existsSync(r1.version.stagedPath), 'Staged permanent .osu must exist');
  assert.ok(fs.existsSync(r1.version.audioPath), 'Rate audio should exist');
  assert.ok(fs.statSync(r1.version.audioPath).size > 0, 'Rate audio should be non-empty');

  // Verify byte-for-byte MD5 match between in-place file and staged permanent version
  const inPlaceMd5 = md5(fs.readFileSync(osuPath));
  const stagedMd5 = md5(fs.readFileSync(r1.version.stagedPath));
  assert.equal(inPlaceMd5, stagedMd5, 'In-place and staged permanent .osu must have identical MD5');
  assert.equal(inPlaceMd5, r1.version.md5);
  assert.notEqual(inPlaceMd5, origMd5);
  assert.ok(
    Math.abs(fs.statSync(osuPath).mtimeMs - origMtimeMs) < 1000,
    'Overridden .osu must preserve original mtime immediately on write (prevents osu! DateModified refresh)'
  );
  assert.equal(
    fs.readdirSync(tmpDir).filter((f) => f.includes('fosu_tmp') || f.startsWith('fosu_audio_')).length,
    0,
    'No temporary ffmpeg files left inside beatmap folder'
  );
  const infoStaged = getBeatmapInfo(osuPath);
  assert.equal(infoStaged.versions[0].exists, true);
  assert.equal(infoStaged.versions[0].staged, true);

  // Verify scaled fields
  const content = fs.readFileSync(r1.version.stagedPath, 'utf8');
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

  // 2b. Variant filename isolation + deferred staging (zero new .osu written to Songs/ during runtime!)
  const rKp = await applyRate(osuPath, 1.2, { keepPitch: true, scaleArOd: false, inPlace: true, syncCollections: false });
  assert.equal(path.basename(rKp.version.versionPath), 'Artist - Title (Mapper) [Hard 1.20x KP].osu');
  assert.notEqual(rKp.version.versionPath, r1.version.versionPath);
  assert.ok(!fs.existsSync(r1.version.versionPath), 'Previous 1.20x copy stays staged until exit finalization');
  assert.ok(!fs.existsSync(rKp.version.versionPath), 'Active 1.20x KP stays staged until exit finalization');
  assert.ok(getPendingStagedSummary().keptCount >= 2, 'Both staged copies tracked in pending summary');
  // Non-mania scaleArOd tag check
  const stdSample = sampleOsu.replace('Mode: 3', 'Mode: 0');
  const stdScaled = transformOsu(stdSample, { rate: 1.2, newAudioFilename: 'audio_1.20x.mp3', scaleArOd: true, keepPitch: false });
  assert.equal(stdScaled.newVersion, 'Hard 1.20x Scaled');
  // Mania ignores scaleArOd tag
  const maniaNoScale = transformOsu(sampleOsu, { rate: 1.2, newAudioFilename: 'audio_1.20x.mp3', scaleArOd: true, keepPitch: false });
  assert.equal(maniaNoScale.newVersion, 'Hard 1.20x');
  // Taiko uses its own GREAT window (50 - 3*OD); standard uses 80 - 6*OD; catch keeps OD
  assert.equal(scaleOD(5, 1.5, 0), 7.78); // (80 - 50/1.5) / 6
  assert.equal(scaleOD(5, 1.5, 1), 8.89); // (50 - 35/1.5) / 3
  assert.equal(scaleOD(2, 1.2, 1), 4.44); // (50 - 44/1.2) / 3
  assert.equal(scaleOD(5, 1.5, 2), null);
  const taikoScaled = transformOsu(sampleOsu.replace('Mode: 3', 'Mode: 1'), { rate: 1.2, newAudioFilename: 'a.mp3', scaleArOd: true });
  assert.ok(/OverallDifficulty:[\d.]+/.test(taikoScaled.content));
  const catchScaled = transformOsu(sampleOsu.replace('Mode: 3', 'Mode: 2'), { rate: 1.2, newAudioFilename: 'a.mp3', scaleArOd: true });
  const origOdLine = sampleOsu.split('\n').find((l) => l.startsWith('OverallDifficulty:'));
  if (origOdLine) assert.ok(catchScaled.content.includes(origOdLine), 'Catch keeps original OD');
  // BeatmapSetID 0 is preserved (not coerced to -1)
  assert.equal(parseOsuMetadata('[Metadata]\nBeatmapSetID:0').beatmapSetId, 0);
  assert.equal(parseOsuMetadata('[Metadata]\nBeatmapSetID:').beatmapSetId, -1);
  // Storyboard events are time-scaled; indentation/nesting and unchanged lines are preserved
  assert.equal(scaleEventLine(' F,0,1200,2400,0,1', 1.2), ' F,0,1000,2000,0,1');
  assert.equal(scaleEventLine('_M,1,1200,,320,240', 1.2), '_M,1,1000,,320,240');
  assert.equal(scaleEventLine(' L,1200,4', 1.2), ' L,1000,4');
  assert.equal(scaleEventLine('  S,0,120,240,1,1.5', 1.2), '  S,0,100,200,1,1.5');
  assert.equal(scaleEventLine(' T,HitSoundClap,1200,2400', 1.2), ' T,HitSoundClap,1000,2000');
  assert.equal(scaleEventLine('Sample,1200,0,"clap.wav",80', 1.2), 'Sample,1000,0,"clap.wav",80');
  assert.equal(scaleEventLine('Animation,Foreground,Centre,"a.png",320,240,4,120,LoopForever', 1.2), 'Animation,Foreground,Centre,"a.png",320,240,4,100,LoopForever');
  assert.equal(scaleEventLine('2,2400,4800', 1.2), '2,2000,4000');
  assert.equal(scaleEventLine('Video,1200,"v.mp4"', 1.2), 'Video,1000,"v.mp4"');
  assert.equal(scaleEventLine('Sprite,Background,Centre,"bg.png",320,240', 1.2), null);
  assert.equal(scaleEventLine(' F,0,$t,2400', 1.2), ' F,0,$t,2000');
  assert.equal(scaleEventLine('0,0,"bg.jpg",0,0', 1.2), null);

  // 2c. Runtime restore preserves original mtime & leaves staged files out of Songs/; finalizeStagedVersions writes them
  restoreBeatmap(osuPath);
  assert.equal(md5(fs.readFileSync(osuPath)), origMd5);
  assert.ok(
    Math.abs(fs.statSync(osuPath).mtimeMs - origMtimeMs) < 1000,
    'Restored original .osu must preserve original mtime'
  );
  assert.ok(!fs.existsSync(r1.version.versionPath), 'Runtime restore does NOT write staged copies into Songs/');
  assert.ok(!fs.existsSync(rKp.version.versionPath), 'Runtime restore keeps KP staged until exit');

  const fin1 = finalizeStagedVersions();
  assert.ok(fin1.materialized.length >= 2, 'finalizeStagedVersions materializes kept staged copies');
  assert.ok(fs.existsSync(r1.version.versionPath), '1.20x materialized after finalizeStagedVersions');
  assert.ok(fs.existsSync(rKp.version.versionPath), '1.20x KP materialized after finalizeStagedVersions');
  assert.equal(md5(fs.readFileSync(r1.version.versionPath)), r1.version.md5);

  // In-place override targeting a highlighted generated copy (inPlaceTargetPath)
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
  assert.ok(!fs.existsSync(rTarget.version.versionPath), '1.30x permanent copy stays staged until finalize');
  restoreBeatmap(osuPath);
  assert.equal(md5(fs.readFileSync(r1.version.versionPath)), r1.version.md5, 'Restoring restores generated copy back to 1.20x bytes');
  assert.ok(!fs.existsSync(rTarget.version.versionPath), 'Runtime restore keeps 1.30x staged');
  finalizeStagedVersions();
  assert.ok(fs.existsSync(rTarget.version.versionPath), 'Finalizing materializes 1.30x permanent copy');

  // 2d. Single active override across beatmaps + nested brackets filename + inPlace=false + autoGenerated discard
  fs.writeFileSync(osuPath2, sampleOsu.replace('Version:Hard', 'Version:[1.000x]Juliet [Oce]'), 'utf8');
  const origMd5_2 = md5(fs.readFileSync(osuPath2));
  // Re-overriding an already finalized 1.20x leaves the existing permanent file untouched (no delete in Songs/)
  await applyRate(osuPath, 1.2, { keepPitch: false, scaleArOd: false, inPlace: true, syncCollections: false });
  assert.ok(fs.existsSync(r1.version.versionPath), 'Pre-existing matching 1.20x stays untouched on disk (zero Songs/ deletes)');
  // Auto-generated unplayed copy on map 2 -> auto-restores map 1 original, stays staged with keepOnExit=false
  const rMap2 = await applyRate(osuPath2, 1.22, { keepPitch: false, scaleArOd: false, inPlace: true, autoGenerated: true, syncCollections: false });
  assert.equal(path.basename(rMap2.version.versionPath), 'Various Artists - Pack (Mapper) [[1.000x]Juliet [Oce] 1.22x].osu');
  assert.equal(rMap2.keepOnExit, false, 'Unplayed auto-generated version defaults to keepOnExit=false');
  assert.equal(md5(fs.readFileSync(osuPath)), origMd5, 'Applying rate to map 2 auto-restores map 1 original');
  // Mark played -> keepOnExit flips to true, needsOsuDbRefresh flips to true
  const origMtime2Before = fs.statSync(osuPath2).mtimeMs;
  const marked = markActiveVersionPlayed(osuPath2);
  assert.equal(marked.marked, true);
  restoreBeatmap(osuPath2);
  assert.equal(md5(fs.readFileSync(osuPath2)), origMd5_2);
  assert.ok(
    Math.abs(fs.statSync(osuPath2).mtimeMs - origMtime2Before) < 1000,
    'Runtime restore keeps original mtime while osu! is still running'
  );
  const finPlayed = finalizeStagedVersions();
  assert.ok(fs.existsSync(rMap2.version.versionPath), 'Played auto-generated copy is materialized on finalize');
  assert.ok(
    finPlayed.refreshedOriginals.some((p) => path.resolve(p) === path.resolve(osuPath2)),
    'Exit finalization bumps original .osu mtime for played beatmaps so osu!.db refreshes cleanly on next launch'
  );
  assert.ok(
    fs.statSync(osuPath2).mtimeMs > origMtime2Before + 1000,
    'Played original .osu mtime advances strictly after exit finalization'
  );
  // Now test an unplayed auto-generated copy (1.28x) gets discarded + audio cleaned on finalize
  // without bumping original mtime
  const origMtime2AfterPlay = fs.statSync(osuPath2).mtimeMs;
  const rUnplayed = await applyRate(osuPath2, 1.28, { keepPitch: false, scaleArOd: false, inPlace: true, autoGenerated: true, syncCollections: false });
  assert.equal(rUnplayed.keepOnExit, false);
  restoreBeatmap(osuPath2);
  const finDiscard = finalizeStagedVersions();
  assert.ok(finDiscard.discarded.some((d) => d.rateKey === rUnplayed.version.rateKey), 'Unplayed auto-generated copy discarded on finalize');
  assert.ok(!fs.existsSync(rUnplayed.version.versionPath), 'Discarded version never written to Songs/');
  assert.ok(!fs.existsSync(rUnplayed.version.audioPath), 'Unused unplayed auto-rate audio cleaned on finalize');
  assert.ok(
    Math.abs(fs.statSync(osuPath2).mtimeMs - origMtime2AfterPlay) < 1000,
    'Unplayed beatmap original mtime is NOT bumped on finalize'
  );

  const rNoInPlace = await applyRate(osuPath2, 1.15, { keepPitch: false, scaleArOd: false, inPlace: false, syncCollections: false });
  assert.equal(rNoInPlace.staged, false);
  assert.equal(md5(fs.readFileSync(osuPath2)), origMd5_2);
  assert.ok(fs.existsSync(rNoInPlace.version.versionPath));
  deleteRateVersion(osuPath2, rMap2.version.rateKey);
  deleteRateVersion(osuPath2, rNoInPlace.version.rateKey);

  deleteRateVersion(osuPath, rKp.version.rateKey);
  deleteRateVersion(osuPath, rTarget.version.rateKey);
  // Re-apply 1.20x once so step 3 tests restoring original .osu + mtime
  await applyRate(osuPath, 1.2, { keepPitch: false, scaleArOd: false, inPlace: true, syncCollections: false });

  // 3. Restore original -> original MD5 & mtime restored, permanent version preserved
  const res = restoreBeatmap(osuPath);
  assert.equal(res.restored, true);
  assert.equal(md5(fs.readFileSync(osuPath)), origMd5);
  assert.ok(Math.abs(fs.statSync(osuPath).mtimeMs - origMtimeMs) < 1000);
  assert.ok(fs.existsSync(permPath));
  assert.equal(md5(fs.readFileSync(permPath)), r1.version.md5);
  assert.ok(fs.existsSync(r1.version.audioPath), 'Rate audio must stay after restore');

  // 4. Delete version -> removes permanent .osu and unused audio
  const del = deleteRateVersion(osuPath, r1.version.rateKey);
  assert.equal(del.audioDeleted, true);
  assert.ok(!fs.existsSync(permPath));
  assert.ok(!fs.existsSync(r1.version.audioPath));

  // 5. HUD controller actions (step, togglePitch, toggleAutoRate, apply, restore)
  const hud = createHudController({ enableTosuWs: false, autoRate: false });
  try {
    let snap = await hud.handleAction('setRate', { rate: 1.2, keepPitch: false });
    assert.equal(snap.targetRate, 1.2);
    snap = await hud.handleAction('step', { delta: 0.05 });
    assert.equal(snap.targetRate, 1.25);
    snap = await hud.handleAction('togglePitch');
    assert.equal(snap.keepPitch, true);
    snap = await hud.handleAction('toggleAutoRate', { skipSave: true });
    assert.equal(snap.autoRate, true);
    snap = await hud.handleAction('toggleAutoRate', { skipSave: true });
    assert.equal(snap.autoRate, false);
    snap = await hud.handleAction('apply', { path: osuPath, syncCollections: false });
    assert.equal(snap.busy, false);
    assert.equal(snap.messageType, 'ok');
    assert.equal(snap.beatmap.activeRate, 1.25);
    assert.equal(snap.beatmap.activeKeepPitch, true);
    snap = await hud.handleAction('restore', { path: osuPath });
    assert.equal(snap.beatmap.activeRate, 1.0);
    // Finalize and clean up 1.25x copy created by HUD test
    finalizeStagedVersions();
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
  assert.ok(fs.existsSync(path.join(fakeTosu, 'static', 'fosu-hud', 'index.js')));
  assert.ok(fs.existsSync(path.join(fakeTosu, 'static', 'fosu-hud', 'settings.json')));
  assert.ok(fs.existsSync(path.join(fakeTosu, 'static', 'fosu-hud', 'js', 'socket.js')));
  assert.ok(fs.existsSync(path.join(fakeTosu, 'static', 'fosu-hud', 'styles', 'main.css')));
  fs.writeFileSync(path.join(fakeTosu, 'tosu.env'), 'ENABLE_INGAME_OVERLAY=true\n', 'utf8');
  assert.equal(getTosuOverlayStatus(fakeTosu).ingameOverlayEnabled, true);
  // Simulate outdated overlay files (including nested js/socket.js) and verify recursive refresh
  fs.writeFileSync(path.join(fakeTosu, 'static', 'fosu-hud', 'index.html'), '<!-- old -->', 'utf8');
  fs.writeFileSync(path.join(fakeTosu, 'static', 'fosu-hud', 'js', 'socket.js'), '// old', 'utf8');
  const refreshed = refreshInstalledTosuOverlay(fakeTosu, overlaySrc);
  assert.equal(refreshed.updated, true);
  assert.ok(refreshed.files.includes('index.html'));
  assert.ok(refreshed.files.includes('js/socket.js'));
  assert.equal(refreshInstalledTosuOverlay(fakeTosu, overlaySrc).updated, false);

  // 7. JS syntax & settings.json validation for Web UI and tosu HUD overlay
  const webUiHtmlPath = path.resolve(import.meta.dirname, '..', 'public/index.html');
  const webUiHtml = fs.readFileSync(webUiHtmlPath, 'utf8');
  const webUiScript = webUiHtml.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(webUiScript, 'Missing <script> in public/index.html');
  new vm.Script(webUiScript[1], { filename: 'public/index.html' });

  for (const rel of ['tosu-overlay/fosu-hud/index.js', 'tosu-overlay/fosu-hud/js/socket.js']) {
    const jsPath = path.resolve(import.meta.dirname, '..', rel);
    execFileSync(process.execPath, ['--check', jsPath]);
  }
  const hudSettings = JSON.parse(
    fs.readFileSync(path.resolve(import.meta.dirname, '..', 'tosu-overlay/fosu-hud/settings.json'), 'utf8')
  );
  assert.ok(Array.isArray(hudSettings) && hudSettings.length >= 3, 'settings.json must define overlay settings');
  assert.ok(hudSettings.some((item) => item.uniqueID === 'fosuPort' && item.value === 3721));
  const langSetting = hudSettings.find((item) => item.uniqueID === 'language');
  assert.ok(langSetting && langSetting.type === 'options' && Array.isArray(langSetting.options));
  assert.deepEqual(langSetting.options, ['auto', 'en', 'zh']);

  const hudMetadata = fs.readFileSync(
    path.resolve(import.meta.dirname, '..', 'tosu-overlay/fosu-hud/metadata.txt'),
    'utf8'
  );
  assert.match(hudMetadata, /^authorLinks:\s+https:\/\/github\.com\/OVoTATQAQ\s*$/m);

  const hudIndexJs = fs.readFileSync(
    path.resolve(import.meta.dirname, '..', 'tosu-overlay/fosu-hud/index.js'),
    'utf8'
  );
  assert.equal(/\bsetInterval\s*\(/.test(hudIndexJs), false, 'HUD should use event-driven timeouts, not setInterval');

  // 8. Hotkey parser, presets, and Windows global hotkeys helper registration
  assert.equal(parseHotkeyString('alt+left', true).label, 'Alt+Left');
  assert.equal(parseHotkeyString('Alt+Num+', true).vk, 0x6b);
  assert.equal(parseHotkeyString('f6', false).vk, 0x75);
  assert.equal(parseHotkeyString('Ctrl+Alt+-', true).vk, 0xbd);
  const compiledArrows = compileHotkeyBindings(HOTKEY_PRESETS.arrows);
  assert.equal(compiledArrows.compiled.length, 8);
  const compiledPartial = compileHotkeyBindings({ ...HOTKEY_PRESETS.arrows, togglePitch: '' });
  assert.equal(compiledPartial.compiled.length, 7);

  if (process.platform === 'win32') {
    const testBindings = {
      stepDown05: 'Ctrl+Alt+Shift+F11',
      stepUp05: 'Ctrl+Alt+Shift+F12',
      stepDown01: '',
      stepUp01: '',
      apply: '',
      restore: '',
      togglePitch: '',
      toggleAutoRate: '',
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
  // Symmetric recovery: if osu! replaced origMd5 with rateMd5A in a collection, syncing restores origMd5 too
  const swappedColDb = {
    version: 20261118,
    collections: [{ name: '【入门包】120 Jack Practice', hashes: [rateMd5A] }],
  };
  fs.writeFileSync(fakeColDbPath, serializeCollectionDb(swappedColDb));
  const family = [origMd5, rateMd5A, rateMd5B];
  const sync3 = syncCollections(fakeColDbPath, [{ sourceHashes: family, targetHashes: family }], fakeColBakDir);
  assert.equal(sync3.added.length, 2);
  assert.deepEqual(getCollectionsForHash(fakeColDbPath, origMd5), ['【入门包】120 Jack Practice']);
  assert.deepEqual(getCollectionsForHash(fakeColDbPath, rateMd5B), ['【入门包】120 Jack Practice']);

  // 10. scores.db unsigned 16-bit counts/combo (> 32767) & stat-based cache invalidation
  const encodeOsuStr = (s) => {
    if (!s) return Buffer.from([0x00]);
    const utf8 = Buffer.from(s, 'utf8');
    const lenBytes = [];
    let v = utf8.length >>> 0;
    do {
      let b = v & 0x7f;
      v >>>= 7;
      if (v !== 0) b |= 0x80;
      lenBytes.push(b);
    } while (v !== 0);
    return Buffer.concat([Buffer.from([0x0b]), Buffer.from(lenBytes), utf8]);
  };
  const buildScoresDb = (entries) => {
    const chunks = [];
    const pushI32 = (n) => { const b = Buffer.alloc(4); b.writeInt32LE(n, 0); chunks.push(b); };
    const pushU16 = (n) => { const b = Buffer.alloc(2); b.writeUInt16LE(n, 0); chunks.push(b); };
    const pushI64 = (n) => { const b = Buffer.alloc(8); b.writeBigInt64LE(n, 0); chunks.push(b); };
    pushI32(20261118);
    pushI32(entries.length);
    for (const e of entries) {
      chunks.push(encodeOsuStr(e.md5));
      pushI32(e.scores.length);
      for (const s of e.scores) {
        chunks.push(Buffer.from([s.mode]));
        pushI32(20261118);
        chunks.push(encodeOsuStr(e.md5));
        chunks.push(encodeOsuStr(s.player));
        chunks.push(encodeOsuStr('deadbeef'));
        pushU16(s.c300);
        pushU16(s.c100);
        pushU16(s.c50);
        pushU16(s.geki);
        pushU16(s.katu);
        pushU16(s.miss);
        pushI32(s.score);
        pushU16(s.maxCombo);
        chunks.push(Buffer.from([s.perfect ? 1 : 0]));
        pushI32(s.mods || 0);
        chunks.push(encodeOsuStr('')); // hp graph
        pushI64(639000000000000000n);
        pushI32(-1);
        pushI64(0n);
      }
    }
    return Buffer.concat(chunks);
  };
  const fakeScoresDbPath = path.join(tmpDir, 'scores.db');
  fs.writeFileSync(
    fakeScoresDbPath,
    buildScoresDb([
      {
        md5: origMd5,
        scores: [
          { mode: 3, player: 'Marathon', c300: 5000, c100: 0, c50: 0, geki: 40000, katu: 0, miss: 0, score: 999000, maxCombo: 45000, perfect: true },
        ],
      },
    ])
  );
  const scores1 = readScoresForHashes(fakeScoresDbPath, new Set([origMd5])).get(origMd5);
  assert.equal(scores1.length, 1);
  assert.equal(scores1[0].countGeki, 40000, 'countGeki > 32767 must parse as unsigned uint16');
  assert.equal(scores1[0].maxCombo, 45000, 'maxCombo > 32767 must parse as unsigned uint16');
  assert.equal(scores1[0].accuracy, 100);
  // Cached hit returns same data
  const scores1Cached = readScoresForHashes(fakeScoresDbPath, new Set([origMd5])).get(origMd5);
  assert.equal(scores1Cached[0].maxCombo, 45000);
  // Updating scores.db invalidates cache automatically
  fs.writeFileSync(
    fakeScoresDbPath,
    buildScoresDb([
      {
        md5: origMd5,
        scores: [
          { mode: 3, player: 'Marathon', c300: 5000, c100: 0, c50: 0, geki: 40000, katu: 0, miss: 0, score: 999000, maxCombo: 45000, perfect: true },
          { mode: 3, player: 'Marathon', c300: 1000, c100: 0, c50: 0, geki: 1000, katu: 0, miss: 1, score: 850000, maxCombo: 1999, perfect: false },
        ],
      },
    ])
  );
  const scores2 = readScoresForHashes(fakeScoresDbPath, new Set([origMd5])).get(origMd5);
  assert.equal(scores2.length, 2, 'scores.db cache must invalidate when file changes');

  // 11. normalizeDebounceMs preserves explicit 0
  assert.equal(normalizeDebounceMs(0), 0);
  assert.equal(normalizeDebounceMs('0'), 0);
  assert.equal(normalizeDebounceMs(''), 400);
  assert.equal(normalizeDebounceMs(undefined), 400);
  assert.equal(normalizeDebounceMs(-10), 0);
  assert.equal(normalizeDebounceMs(250), 250);

  // 12. Windows case-insensitive state lookup prevents duplicate beatmap entries
  if (process.platform === 'win32' && /^[A-Za-z]:/.test(osuPath)) {
    const flippedDrive = (osuPath[0] === osuPath[0].toUpperCase() ? osuPath[0].toLowerCase() : osuPath[0].toUpperCase()) + osuPath.slice(1);
    const rCase = await applyRate(osuPath, 1.15, { keepPitch: false, scaleArOd: false, inPlace: true, syncCollections: false });
    const countBefore = Object.keys(loadState().beatmaps).length;
    const infoFlipped = getBeatmapInfo(flippedDrive);
    assert.equal(infoFlipped.activeRate, 1.15, 'Case-flipped path must resolve existing active beatmap entry');
    const restoredFlipped = restoreBeatmap(flippedDrive);
    assert.equal(restoredFlipped.restored, true, 'Case-flipped restore must restore original');
    assert.equal(Object.keys(loadState().beatmaps).length, countBefore, 'Must not split state.beatmaps by drive case');
    deleteRateVersion(flippedDrive, rCase.version.rateKey);
  }

  // 13. CORS / Origin policy evaluation
  assert.equal(evaluateCors({ method: 'POST', headers: {} }, '/api/config', 3721, 'http://127.0.0.1:24050').allowed, true);
  assert.equal(evaluateCors({ method: 'POST', headers: { origin: 'http://127.0.0.1:3721' } }, '/api/config', 3721, 'http://127.0.0.1:24050').allowed, true);
  assert.equal(evaluateCors({ method: 'POST', headers: { origin: 'http://localhost:3721' } }, '/api/config', 3721, 'http://127.0.0.1:24050').allowed, true);
  assert.equal(evaluateCors({ method: 'POST', headers: { origin: 'https://evil.example' } }, '/api/config', 3721, 'http://127.0.0.1:24050').allowed, false);
  assert.equal(evaluateCors({ method: 'POST', headers: { origin: 'http://127.0.0.1:24050' } }, '/api/config', 3721, 'http://127.0.0.1:24050').allowed, false);
  assert.equal(evaluateCors({ method: 'POST', headers: { origin: 'http://127.0.0.1:24050' } }, '/api/launch-tosu', 3721, 'http://127.0.0.1:24050').allowed, false);
  const hudCors = evaluateCors({ method: 'GET', headers: { origin: 'http://127.0.0.1:24050' } }, '/api/hud/stream', 3721, 'http://127.0.0.1:24050');
  assert.equal(hudCors.allowed, true);
  assert.equal(hudCors.headers['Access-Control-Allow-Origin'], 'http://127.0.0.1:24050');
  assert.equal(evaluateCors({ method: 'GET', headers: { origin: 'https://evil.example' } }, '/api/hud/stream', 3721, 'http://127.0.0.1:24050').allowed, false);
  assert.equal(evaluateCors({ method: 'GET', headers: { origin: 'null' } }, '/api/hud/stream', 3721, 'http://127.0.0.1:24050').allowed, true);
  assert.equal(evaluateCors({ method: 'POST', headers: { origin: 'null' } }, '/api/config', 3721, 'http://127.0.0.1:24050').allowed, false);

  console.log('ALL TESTS PASSED');
} finally {
  // Clean up test entries from fosu state/backups/staged
  const state = loadState();
  let dirty = false;
  for (const p of [osuPath, osuPath2]) {
    const abs = path.resolve(p);
    const entry = state.beatmaps[abs];
    if (entry) {
      if (entry.backupPath && fs.existsSync(entry.backupPath)) {
        fs.unlinkSync(entry.backupPath);
      }
      if (entry.overrideBackupPath && fs.existsSync(entry.overrideBackupPath)) {
        fs.unlinkSync(entry.overrideBackupPath);
      }
      for (const v of Object.values(entry.versions || {})) {
        if (v.stagedPath && fs.existsSync(v.stagedPath)) {
          fs.unlinkSync(v.stagedPath);
        }
      }
      delete state.beatmaps[abs];
      dirty = true;
    }
  }
  if (dirty) saveState(state);
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
