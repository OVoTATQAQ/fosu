import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { md5 } from '../src/osuParser.js';
import { applyRate, deleteRateVersion, loadState, restoreBeatmap, saveState } from '../src/manager.js';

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
  const r1 = await applyRate(osuPath, 1.2, { keepPitch: false, scaleArOd: false, inPlace: true });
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
  const r2 = await applyRate(osuPath, 1.2, { keepPitch: false, scaleArOd: false, inPlace: true });
  assert.equal(r2.audioCached, true);
  assert.equal(r2.version.md5, r1.version.md5);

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
