import fs from 'node:fs';
import path from 'node:path';

/**
 * Minimal binary reader for osu!stable scores.db.
 */
class BinaryReader {
  constructor(buf) {
    this.buf = buf;
    this.offset = 0;
  }

  readByte() {
    if (this.offset >= this.buf.length) {
      throw new Error(`Unexpected EOF at offset ${this.offset}`);
    }
    const v = this.buf.readUInt8(this.offset);
    this.offset += 1;
    return v;
  }

  readUInt16() {
    const v = this.buf.readUInt16LE(this.offset);
    this.offset += 2;
    return v;
  }

  readInt16() {
    const v = this.buf.readInt16LE(this.offset);
    this.offset += 2;
    return v;
  }

  readInt32() {
    const v = this.buf.readInt32LE(this.offset);
    this.offset += 4;
    return v;
  }

  readInt64() {
    const v = this.buf.readBigInt64LE(this.offset);
    this.offset += 8;
    return v;
  }

  readULEB128() {
    let result = 0;
    let shift = 0;
    while (true) {
      const byte = this.readByte();
      result |= (byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) break;
      shift += 7;
      if (shift > 35) throw new Error('Invalid ULEB128 length');
    }
    return result;
  }

  readString() {
    const flag = this.readByte();
    if (flag === 0x00) return '';
    if (flag !== 0x0b) {
      throw new Error(`Unexpected string flag 0x${flag.toString(16)} at offset ${this.offset - 1}`);
    }
    const len = this.readULEB128();
    if (this.offset + len > this.buf.length) {
      throw new Error(`String length ${len} exceeds buffer at offset ${this.offset}`);
    }
    const str = this.buf.subarray(this.offset, this.offset + len).toString('utf8');
    this.offset += len;
    return str;
  }

  skipString() {
    const flag = this.readByte();
    if (flag === 0x00) return;
    if (flag !== 0x0b) {
      throw new Error(`Unexpected string flag 0x${flag.toString(16)} at offset ${this.offset - 1}`);
    }
    const len = this.readULEB128();
    if (this.offset + len > this.buf.length) {
      throw new Error(`String length ${len} exceeds buffer at offset ${this.offset}`);
    }
    this.offset += len;
  }
}

/**
 * Convert .NET DateTime ticks (100ns since 0001-01-01) to ISO string.
 */
function ticksToIso(ticks) {
  const epochTicks = 621355968000000000n;
  const ms = Number((ticks - epochTicks) / 10000n);
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return new Date(ms).toISOString();
}

/**
 * Compute accuracy percentage for osu! modes (0=std, 1=taiko, 2=catch, 3=mania).
 */
function computeAccuracy(mode, c300, c100, c50, geki, katu, miss) {
  if (mode === 3) {
    // osu!mania v1 scoring: MAX(geki)=300, 300=300, 200(katu)=200, 100=100, 50=50, miss=0
    const total = geki + c300 + katu + c100 + c50 + miss;
    if (total === 0) return 0;
    return ((300 * (geki + c300) + 200 * katu + 100 * c100 + 50 * c50) / (300 * total)) * 100;
  }
  if (mode === 1) {
    const total = c300 + c100 + miss;
    if (total === 0) return 0;
    return ((c300 + 0.5 * c100) / total) * 100;
  }
  if (mode === 2) {
    const total = c300 + c100 + c50 + katu + miss;
    if (total === 0) return 0;
    return ((c300 + c100 + c50) / total) * 100;
  }
  const total = c300 + c100 + c50 + miss;
  if (total === 0) return 0;
  return ((300 * c300 + 100 * c100 + 50 * c50) / (300 * total)) * 100;
}

function skipScore(r) {
  r.offset += 5; // mode (1) + scoreVersion (4)
  r.skipString(); // beatmap md5
  r.skipString(); // player
  r.skipString(); // replay md5
  r.offset += 19; // 6x uint16 counts (12) + score (4) + maxCombo (2) + perfect (1)
  const mods = r.readInt32();
  r.skipString(); // hp graph
  r.offset += 20; // timestamp (8) + replay length (4) + onlineScoreId (8)
  if ((mods & (1 << 23)) !== 0) {
    r.offset += 8; // Target practice accuracy double
  }
  if (r.offset > r.buf.length) {
    throw new Error(`Unexpected EOF while scanning scores.db at offset ${r.offset}`);
  }
}

function readScore(r) {
  const mode = r.readByte();
  const scoreVersion = r.readInt32();
  r.skipString(); // beatmap md5
  const player = r.readString();
  const replayMd5 = r.readString();
  const count300 = r.readUInt16();
  const count100 = r.readUInt16();
  const count50 = r.readUInt16();
  const countGeki = r.readUInt16();
  const countKatu = r.readUInt16();
  const countMiss = r.readUInt16();
  const score = r.readInt32();
  const maxCombo = r.readUInt16();
  const perfect = r.readByte() === 1;
  const mods = r.readInt32();
  r.skipString(); // hp graph (always empty in scores.db)
  const timestamp = r.readInt64();
  r.readInt32(); // replay bytes length (always -1 in scores.db)
  const onlineScoreId = r.readInt64();
  // Target practice mod (bit 23) has an extra double
  if ((mods & (1 << 23)) !== 0) {
    r.offset += 8;
  }

  return {
    mode,
    scoreVersion,
    player,
    replayMd5,
    score,
    maxCombo,
    perfect,
    mods,
    countGeki,
    count300,
    countKatu,
    count100,
    count50,
    countMiss,
    accuracy: Number(
      computeAccuracy(mode, count300, count100, count50, countGeki, countKatu, countMiss).toFixed(2)
    ),
    date: ticksToIso(timestamp),
    onlineScoreId: onlineScoreId.toString(),
  };
}

let scoresDbCache = null;

/**
 * Clear the in-memory scores.db index cache (primarily for tests).
 */
export function clearScoresDbCache() {
  scoresDbCache = null;
}

function loadScoresDbIndex(scoresDbPath) {
  const key = path.resolve(scoresDbPath).toLowerCase();
  const st = fs.statSync(scoresDbPath, { bigint: true });
  const sig = `${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  if (scoresDbCache && scoresDbCache.key === key && scoresDbCache.sig === sig) {
    return scoresDbCache;
  }

  const buf = fs.readFileSync(scoresDbPath);
  const r = new BinaryReader(buf);
  r.readInt32(); // version
  const beatmapCount = r.readInt32();
  const index = new Map();

  for (let i = 0; i < beatmapCount; i++) {
    const beatmapMd5 = r.readString().toLowerCase();
    const scoreCount = r.readInt32();
    const startOffset = r.offset;
    for (let j = 0; j < scoreCount; j++) {
      skipScore(r);
    }
    if (scoreCount > 0) {
      let spans = index.get(beatmapMd5);
      if (!spans) {
        spans = [];
        index.set(beatmapMd5, spans);
      }
      spans.push({ offset: startOffset, scoreCount });
    }
  }

  scoresDbCache = { key, sig, buf, index };
  return scoresDbCache;
}

/**
 * Read scores.db (read-only) and return scores matching the requested MD5 set.
 * Caches a lightweight byte-offset index keyed by file size/mtime/ctime to avoid
 * re-parsing the full database on repeated HUD refreshes.
 *
 * @param {string} scoresDbPath - Absolute path to osu!'s scores.db
 * @param {Set<string>} targetHashes - Set of lowercase MD5 hashes to extract
 * @returns {Map<string, Array<object>>}
 */
export function readScoresForHashes(scoresDbPath, targetHashes) {
  const result = new Map();
  if (!scoresDbPath || !fs.existsSync(scoresDbPath) || targetHashes.size === 0) {
    return result;
  }

  const cached = loadScoresDbIndex(scoresDbPath);
  for (const rawHash of targetHashes) {
    if (!rawHash) continue;
    const beatmapMd5 = String(rawHash).toLowerCase();
    const spans = cached.index.get(beatmapMd5);
    if (!spans) continue;

    const list = [];
    const r = new BinaryReader(cached.buf);
    for (const span of spans) {
      r.offset = span.offset;
      for (let j = 0; j < span.scoreCount; j++) {
        list.push(readScore(r));
      }
    }
    list.sort((a, b) => b.score - a.score);
    result.set(beatmapMd5, list);
  }

  return result;
}
