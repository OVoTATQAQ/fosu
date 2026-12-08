import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { formatRate } from './osuParser.js';

const execFileAsync = promisify(execFile);

/**
 * Build a chained ffmpeg atempo filter string for any positive rate.
 * Each atempo filter accepts values in [0.5, 2.0].
 */
function buildAtempoChain(rate) {
  const filters = [];
  let r = rate;
  while (r > 2.0) {
    filters.push('atempo=2.0');
    r /= 2.0;
  }
  while (r < 0.5) {
    filters.push('atempo=0.5');
    r /= 0.5;
  }
  filters.push(`atempo=${r.toFixed(6)}`);
  return filters.join(',');
}

function createAbortError(message = 'Audio generation aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

function isAbortError(err, signal) {
  return Boolean(
    signal?.aborted ||
    err?.name === 'AbortError' ||
    err?.code === 'ABORT_ERR'
  );
}

/**
 * Probe the audio sample rate using ffprobe, falling back to 44100 Hz.
 */
async function probeSampleRate(audioPath, signal) {
  if (signal?.aborted) throw createAbortError();
  try {
    const { stdout } = await execFileAsync(
      'ffprobe',
      [
        '-v', 'error',
        '-select_streams', 'a:0',
        '-show_entries', 'stream=sample_rate',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        audioPath,
      ],
      signal ? { signal } : undefined
    );
    const sr = Number(stdout.trim());
    return Number.isFinite(sr) && sr > 0 ? sr : 44100;
  } catch (err) {
    if (isAbortError(err, signal)) throw createAbortError();
    return 44100;
  }
}

/**
 * Compute the deterministic output audio filename for a given rate and pitch mode.
 */
export function getRateAudioFilename(originalAudioFilename, rate, keepPitch) {
  const ext = path.extname(originalAudioFilename) || '.mp3';
  const base = path.basename(originalAudioFilename, ext);
  const rateStr = formatRate(rate);
  const tag = keepPitch ? `${rateStr}x_kp` : `${rateStr}x`;
  return `${base}_${tag}${ext}`;
}

function moveFileSafe(srcPath, destPath) {
  try {
    fs.renameSync(srcPath, destPath);
  } catch (err) {
    if (err.code === 'EXDEV') {
      fs.copyFileSync(srcPath, destPath);
      try { fs.unlinkSync(srcPath); } catch {}
    } else {
      throw err;
    }
  }
}

/**
 * Generate a rate-adjusted audio file via ffmpeg. Skips if the target already exists and is non-empty.
 * Writes temp output to options.tempDir (or os.tmpdir()) outside Songs/ so aborted jobs never
 * create or delete temp files inside osu!'s watched beatmap folders.
 * Supports cancellation via options.signal (AbortSignal).
 */
export async function generateRateAudio(inputPath, outputPath, rate, keepPitch, options = {}) {
  const { signal, tempDir } = options;
  if (signal?.aborted) throw createAbortError();

  if (fs.existsSync(outputPath)) {
    const stat = fs.statSync(outputPath);
    if (stat.size > 0) {
      return { cached: true, outputPath };
    }
  }

  let filter;
  if (keepPitch) {
    filter = buildAtempoChain(rate);
  } else {
    const sr = await probeSampleRate(inputPath, signal);
    const targetRate = Math.round(sr * rate);
    filter = `asetrate=${targetRate},aresample=${sr}`;
  }

  if (signal?.aborted) throw createAbortError();

  const ext = path.extname(outputPath).toLowerCase();
  const codecArgs = [];
  if (ext === '.mp3') {
    codecArgs.push('-codec:a', 'libmp3lame', '-q:a', '2');
  } else if (ext === '.ogg') {
    codecArgs.push('-codec:a', 'libvorbis', '-q:a', '5');
  }

  const scratchDir = tempDir || os.tmpdir();
  try {
    fs.mkdirSync(scratchDir, { recursive: true });
  } catch {
    // ignore if already exists
  }
  const uniqueTag = `${process.pid}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const tmpPath = path.join(scratchDir, `fosu_audio_${uniqueTag}${ext || '.mp3'}`);
  try {
    await execFileAsync(
      'ffmpeg',
      [
        '-y',
        '-v', 'error',
        '-i', inputPath,
        '-vn',
        '-filter:a', filter,
        ...codecArgs,
        tmpPath,
      ],
      signal ? { signal } : undefined
    );
    if (signal?.aborted) {
      try { fs.unlinkSync(tmpPath); } catch {}
      throw createAbortError();
    }
    moveFileSafe(tmpPath, outputPath);
    return { cached: false, outputPath };
  } catch (err) {
    if (fs.existsSync(tmpPath)) {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
    if (isAbortError(err, signal)) {
      throw createAbortError();
    }
    throw new Error(`ffmpeg failed: ${err.stderr || err.message}`);
  }
}
