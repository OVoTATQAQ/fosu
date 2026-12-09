import crypto from 'node:crypto';

/**
 * Format a rate multiplier consistently (e.g. 1.2 -> "1.20").
 */
export function formatRate(rate) {
  const num = Number(rate);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Invalid rate: ${rate}`);
  }
  return num.toFixed(2);
}

/**
 * Compute lowercase hex MD5 of a Buffer or UTF-8 string.
 */
export function md5(data) {
  return crypto.createHash('md5').update(data).digest('hex');
}

/**
 * Scale osu!standard/catch Approach Rate (AR) to maintain equivalent visual time window.
 */
function scaleAR(ar, rate) {
  const preempt = ar < 5 ? 1800 - 120 * ar : 1200 - 150 * (ar - 5);
  const newPreempt = preempt / rate;
  const scaled = newPreempt > 1200 ? (1800 - newPreempt) / 120 : (1200 - newPreempt) / 150 + 5;
  return Number(Math.max(0, Math.min(10, scaled)).toFixed(2));
}

/**
 * Scale Overall Difficulty (OD) to maintain an equivalent hit window for the given mode.
 * - osu!standard (0): 300 window = 80 - 6 * OD (ms)
 * - osu!taiko    (1): GREAT window = 50 - 3 * OD (ms)
 * Returns null for modes where OD does not define a timing window (catch) or is unsupported (mania).
 */
export function scaleOD(od, rate, mode = 0) {
  let base;
  let step;
  if (mode === 0) {
    base = 80;
    step = 6;
  } else if (mode === 1) {
    base = 50;
    step = 3;
  } else {
    return null;
  }
  const newWindow = (base - step * od) / rate;
  const scaled = (base - newWindow) / step;
  return Number(Math.max(0, Math.min(10, scaled)).toFixed(2));
}

/**
 * Extract basic metadata from a .osu file string.
 */
export function parseOsuMetadata(content) {
  const lines = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let section = '';
  const meta = {
    audioFilename: '',
    mode: 0,
    title: '',
    titleUnicode: '',
    artist: '',
    artistUnicode: '',
    creator: '',
    version: '',
    beatmapId: 0,
    beatmapSetId: -1,
    cs: null,
    ar: null,
    od: null,
    hp: null,
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith('//')) continue;
    if (line.startsWith('[') && line.endsWith(']')) {
      section = line.slice(1, -1);
      continue;
    }
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const key = line.slice(0, colon).trim();
    const val = line.slice(colon + 1).trim();

    if (section === 'General') {
      if (key === 'AudioFilename') meta.audioFilename = val;
      else if (key === 'Mode') meta.mode = Number(val) || 0;
    } else if (section === 'Metadata') {
      if (key === 'Title') meta.title = val;
      else if (key === 'TitleUnicode') meta.titleUnicode = val;
      else if (key === 'Artist') meta.artist = val;
      else if (key === 'ArtistUnicode') meta.artistUnicode = val;
      else if (key === 'Creator') meta.creator = val;
      else if (key === 'Version') meta.version = val;
      else if (key === 'BeatmapID') meta.beatmapId = Number(val) || 0;
      else if (key === 'BeatmapSetID') {
        const n = Number(val);
        meta.beatmapSetId = val !== '' && Number.isFinite(n) ? n : -1;
      }
    } else if (section === 'Difficulty') {
      if (key === 'CircleSize') meta.cs = Number(val);
      else if (key === 'ApproachRate') meta.ar = Number(val);
      else if (key === 'OverallDifficulty') meta.od = Number(val);
      else if (key === 'HPDrainRate') meta.hp = Number(val);
    }
  }

  return meta;
}

/**
 * Sanitize a string for safe Windows filenames.
 */
export function sanitizeFilename(name) {
  return name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/\.+$/, '').trim();
}

const STORYBOARD_COMMANDS = new Set(['F', 'M', 'MX', 'MY', 'S', 'V', 'R', 'C', 'P']);

function scaleTimeField(parts, idx, rate) {
  if (idx >= parts.length) return false;
  const raw = parts[idx].trim();
  if (raw === '') return false; // e.g. omitted storyboard endTime
  const val = Number(raw);
  if (!Number.isFinite(val)) return false; // e.g. $variables
  parts[idx] = String(Math.round(val / rate));
  return true;
}

/**
 * Rate-scale a single line from the [Events] section.
 * Handles breaks, videos, storyboard samples, animation frame delays and inline storyboard
 * commands (indented with spaces/underscores; loop-relative times scale the same way).
 * Returns null when the line needs no change (caller keeps the original line verbatim).
 *
 * Note: external .osb storyboards are shared by every difficulty in the set and are not modified.
 */
export function scaleEventLine(line, rate) {
  const indentMatch = /^[ _]+/.exec(line);
  if (indentMatch) {
    const indent = indentMatch[0];
    const parts = line.slice(indent.length).trimEnd().split(',');
    const cmd = parts[0];
    let changed = false;
    if (STORYBOARD_COMMANDS.has(cmd)) {
      // _CMD,easing,startTime,endTime,...
      changed = scaleTimeField(parts, 2, rate);
      changed = scaleTimeField(parts, 3, rate) || changed;
    } else if (cmd === 'L') {
      // _L,startTime,loopCount
      changed = scaleTimeField(parts, 1, rate);
    } else if (cmd === 'T') {
      // _T,triggerType,startTime,endTime
      changed = scaleTimeField(parts, 2, rate);
      changed = scaleTimeField(parts, 3, rate) || changed;
    }
    return changed ? indent + parts.join(',') : null;
  }

  const parts = line.trim().split(',');
  const type = parts[0];
  // Break period: 2,startTime,endTime
  if ((type === '2' || type === 'Break') && parts.length >= 3) {
    if (Number.isFinite(Number(parts[1])) && Number.isFinite(Number(parts[2]))) {
      scaleTimeField(parts, 1, rate);
      scaleTimeField(parts, 2, rate);
      return parts.join(',');
    }
    return null;
  }
  // Video: Video,startTime,"filename"  /  Sample: Sample,time,layer,"filepath",volume
  if ((type === 'Video' || type === '1' || type === 'Sample' || type === '5') && parts.length >= 3) {
    return scaleTimeField(parts, 1, rate) ? parts.join(',') : null;
  }
  // Animation: Animation,layer,origin,"filepath",x,y,frameCount,frameDelay[,looptype]
  if ((type === 'Animation' || type === '6') && (parts.length === 8 || parts.length === 9)) {
    const delay = Number(parts[7]);
    if (Number.isFinite(delay) && delay > 0) {
      parts[7] = String(Number((delay / rate).toFixed(6)));
      return parts.join(',');
    }
  }
  return null;
}

/**
 * Transform an original .osu file buffer deterministically for a given rate.
 * Always normalizes line endings to CRLF so identical inputs yield the exact same MD5.
 *
 * @param {string} originalContent - Original .osu text content
 * @param {object} opts
 * @param {number} opts.rate - Speed multiplier (e.g. 1.2)
 * @param {string} opts.newAudioFilename - Filename of the rate-adjusted audio
 * @param {boolean} [opts.scaleArOd=false] - Scale AR/OD for non-mania modes
 * @param {boolean} [opts.keepPitch=false] - Included in version label only if desired
 * @returns {{ content: string, buffer: Buffer, hash: string, newVersion: string, meta: object }}
 */
export function transformOsu(originalContent, opts) {
  const rate = Number(opts.rate);
  const rateStr = formatRate(rate);
  const keepPitch = Boolean(opts.keepPitch);
  const newAudioFilename = opts.newAudioFilename;

  const meta = parseOsuMetadata(originalContent);
  const scaleArOd = Boolean(opts.scaleArOd) && meta.mode !== 3;
  const tags = [`${rateStr}x`];
  if (keepPitch) tags.push('KP');
  if (scaleArOd) tags.push('Scaled');
  const newVersion = `${meta.version} ${tags.join(' ')}`;

  const lines = originalContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  let section = '';
  const out = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      section = trimmed.slice(1, -1);
      out.push(line);
      continue;
    }

    if (!trimmed || trimmed.startsWith('//')) {
      out.push(line);
      continue;
    }

    if (section === 'General') {
      if (trimmed.startsWith('AudioFilename:')) {
        out.push(`AudioFilename: ${newAudioFilename}`);
        continue;
      }
      if (trimmed.startsWith('AudioLeadIn:')) {
        const val = Number(trimmed.slice('AudioLeadIn:'.length).trim());
        out.push(`AudioLeadIn: ${Number.isFinite(val) ? Math.round(val / rate) : 0}`);
        continue;
      }
      if (trimmed.startsWith('PreviewTime:')) {
        const val = Number(trimmed.slice('PreviewTime:'.length).trim());
        out.push(`PreviewTime: ${Number.isFinite(val) && val > 0 ? Math.round(val / rate) : val}`);
        continue;
      }
      out.push(line);
      continue;
    }

    if (section === 'Metadata') {
      if (trimmed.startsWith('Version:')) {
        out.push(`Version:${newVersion}`);
        continue;
      }
      if (trimmed.startsWith('BeatmapID:')) {
        // Set BeatmapID to 0 so osu! does not confuse the rate copy with the ranked map ID
        out.push('BeatmapID:0');
        continue;
      }
      out.push(line);
      continue;
    }

    if (section === 'Difficulty' && scaleArOd && meta.mode !== 3) {
      if (trimmed.startsWith('ApproachRate:')) {
        const val = Number(trimmed.slice('ApproachRate:'.length).trim());
        if (Number.isFinite(val)) {
          out.push(`ApproachRate:${scaleAR(val, rate)}`);
          continue;
        }
      }
      if (trimmed.startsWith('OverallDifficulty:')) {
        const val = Number(trimmed.slice('OverallDifficulty:'.length).trim());
        const scaledOd = Number.isFinite(val) ? scaleOD(val, rate, meta.mode) : null;
        if (scaledOd !== null) {
          out.push(`OverallDifficulty:${scaledOd}`);
          continue;
        }
      }
      out.push(line);
      continue;
    }

    if (section === 'Events') {
      const scaledEvent = scaleEventLine(line, rate);
      out.push(scaledEvent ?? line);
      continue;
    }

    if (section === 'TimingPoints') {
      const parts = trimmed.split(',');
      if (parts.length >= 2) {
        const time = Number(parts[0]);
        const beatLength = Number(parts[1]);
        if (Number.isFinite(time) && Number.isFinite(beatLength)) {
          parts[0] = String(Math.round(time / rate));
          // Positive beatLength = uninherited timing point (BPM)
          // Negative beatLength = inherited SV multiplier (must stay unchanged)
          if (beatLength > 0) {
            parts[1] = String(Number((beatLength / rate).toFixed(6)));
          }
          out.push(parts.join(','));
          continue;
        }
      }
      out.push(line);
      continue;
    }

    if (section === 'HitObjects') {
      const parts = trimmed.split(',');
      if (parts.length >= 5) {
        const time = Number(parts[2]);
        const type = Number(parts[3]);
        if (Number.isFinite(time) && Number.isFinite(type)) {
          parts[2] = String(Math.round(time / rate));
          const isSpinner = (type & 8) !== 0;
          const isManiaHold = (type & 128) !== 0;

          if (isSpinner && parts.length >= 6) {
            const endTime = Number(parts[5]);
            if (Number.isFinite(endTime)) {
              parts[5] = String(Math.round(endTime / rate));
            }
          } else if (isManiaHold && parts.length >= 6) {
            const sub = parts[5].split(':');
            const endTime = Number(sub[0]);
            if (Number.isFinite(endTime)) {
              sub[0] = String(Math.round(endTime / rate));
              parts[5] = sub.join(':');
            }
          }
          out.push(parts.join(','));
          continue;
        }
      }
      out.push(line);
      continue;
    }

    out.push(line);
  }

  const content = out.join('\r\n');
  const buffer = Buffer.from(content, 'utf8');
  return {
    content,
    buffer,
    hash: md5(buffer),
    newVersion,
    meta,
  };
}
