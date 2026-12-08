import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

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

  readInt32() {
    if (this.offset + 4 > this.buf.length) {
      throw new Error(`Unexpected EOF reading Int32 at offset ${this.offset}`);
    }
    const v = this.buf.readInt32LE(this.offset);
    this.offset += 4;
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
    if (flag === 0x00) return null;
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
}

function encodeULEB128(value) {
  const bytes = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    bytes.push(byte);
  } while (v !== 0);
  return Buffer.from(bytes);
}

function encodeOsuString(str) {
  if (str === null || str === undefined) {
    return Buffer.from([0x00]);
  }
  const utf8 = Buffer.from(String(str), 'utf8');
  return Buffer.concat([Buffer.from([0x0b]), encodeULEB128(utf8.length), utf8]);
}

function encodeInt32(value) {
  const b = Buffer.allocUnsafe(4);
  b.writeInt32LE(value, 0);
  return b;
}

/**
 * Parse an osu!stable collection.db Buffer.
 * Validates full buffer consumption to prevent corrupting unrecognized formats.
 */
export function parseCollectionDb(buf) {
  const r = new BinaryReader(buf);
  const version = r.readInt32();
  const count = r.readInt32();
  if (count < 0 || count > 100_000) {
    throw new Error(`Invalid collection count: ${count}`);
  }
  const collections = [];
  for (let i = 0; i < count; i++) {
    const name = r.readString();
    const mapCount = r.readInt32();
    if (mapCount < 0 || mapCount > 5_000_000) {
      throw new Error(`Invalid beatmap count in collection "${name}": ${mapCount}`);
    }
    const hashes = [];
    for (let j = 0; j < mapCount; j++) {
      hashes.push(r.readString());
    }
    collections.push({ name, hashes });
  }
  if (r.offset !== buf.length) {
    throw new Error(`Trailing bytes in collection.db: parsed ${r.offset} of ${buf.length}`);
  }
  return { version, collections };
}

/**
 * Serialize a parsed collection.db object back to osu!stable binary format.
 */
export function serializeCollectionDb(db) {
  const chunks = [encodeInt32(db.version), encodeInt32(db.collections.length)];
  for (const col of db.collections) {
    chunks.push(encodeOsuString(col.name));
    chunks.push(encodeInt32(col.hashes.length));
    for (const hash of col.hashes) {
      chunks.push(encodeOsuString(hash));
    }
  }
  return Buffer.concat(chunks);
}

let collectionDbCache = null;

/**
 * Clear the in-memory collection.db parse cache.
 */
export function clearCollectionDbCache() {
  collectionDbCache = null;
}

function loadCollectionDbCached(collectionDbPath) {
  const key = path.resolve(collectionDbPath).toLowerCase();
  const st = fs.statSync(collectionDbPath, { bigint: true });
  const sig = `${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  if (collectionDbCache && collectionDbCache.key === key && collectionDbCache.sig === sig) {
    return collectionDbCache;
  }

  const db = parseCollectionDb(fs.readFileSync(collectionDbPath));
  const byHash = new Map();
  for (const col of db.collections) {
    const colName = col.name || '';
    const seenInCol = new Set();
    for (const h of col.hashes) {
      if (!h) continue;
      const lower = h.toLowerCase();
      if (seenInCol.has(lower)) continue;
      seenInCol.add(lower);
      let list = byHash.get(lower);
      if (!list) {
        list = [];
        byHash.set(lower, list);
      }
      list.push(colName);
    }
  }

  collectionDbCache = { key, sig, db, byHash };
  return collectionDbCache;
}

/**
 * Read-only lookup: return the names of all collections containing md5Hash.
 */
export function getCollectionsForHash(collectionDbPath, md5Hash) {
  if (!collectionDbPath || !md5Hash || !fs.existsSync(collectionDbPath)) {
    return [];
  }
  try {
    const cached = loadCollectionDbCached(collectionDbPath);
    const list = cached.byHash.get(String(md5Hash).toLowerCase());
    return list ? [...list] : [];
  } catch {
    return [];
  }
}

/**
 * Determine which target MD5 hashes are missing from collections that contain any of their source MD5s.
 *
 * @param {{ version: number, collections: Array<{ name: string|null, hashes: Array<string|null> }> }} db
 * @param {Array<{ sourceHashes: string[], targetHashes: string[] }>} pairs
 * @returns {Array<{ collectionIndex: number, collection: string, md5: string }>}
 */
export function computePendingCollectionAdds(db, pairs) {
  const adds = [];
  if (!Array.isArray(pairs) || pairs.length === 0) return adds;

  for (let i = 0; i < db.collections.length; i++) {
    const col = db.collections[i];
    const existing = new Set(col.hashes.filter(Boolean).map((h) => h.toLowerCase()));
    for (const pair of pairs) {
      const hasSource = (pair.sourceHashes || []).some((h) => h && existing.has(h.toLowerCase()));
      if (!hasSource) continue;
      for (const rawTarget of pair.targetHashes || []) {
        if (!rawTarget) continue;
        const target = rawTarget.toLowerCase();
        if (!existing.has(target)) {
          existing.add(target);
          adds.push({ collectionIndex: i, collection: col.name || '', md5: target });
        }
      }
    }
  }
  return adds;
}

/**
 * Read-only check: inspect what would be added to collection.db without modifying disk.
 */
export function inspectPendingCollectionSync(collectionDbPath, pairs) {
  if (!collectionDbPath || !fs.existsSync(collectionDbPath)) {
    return { available: false, pending: [] };
  }
  const { db } = loadCollectionDbCached(collectionDbPath);
  const pending = computePendingCollectionAdds(db, pairs);
  return { available: true, pending, totalCollections: db.collections.length };
}

/**
 * Safely sync rate-version MD5 hashes into every collection that contains their original beatmap MD5.
 * Backs up collection.db into backupDir, validates round-trip serialization, and writes atomically.
 *
 * NOTE: Caller should ensure osu!.exe is not running, otherwise osu! will overwrite collection.db on exit.
 */
export function syncCollections(collectionDbPath, pairs, backupDir) {
  if (!collectionDbPath || !fs.existsSync(collectionDbPath)) {
    return { available: false, synced: false, added: [], totalCollections: 0 };
  }

  const rawBuf = fs.readFileSync(collectionDbPath);
  const db = parseCollectionDb(rawBuf);
  const adds = computePendingCollectionAdds(db, pairs);
  if (adds.length === 0) {
    return { available: true, synced: true, added: [], totalCollections: db.collections.length };
  }

  for (const item of adds) {
    db.collections[item.collectionIndex].hashes.push(item.md5);
  }

  const outBuf = serializeCollectionDb(db);
  // Sanity-verify our output parses back cleanly before replacing the real file
  parseCollectionDb(outBuf);

  if (backupDir) {
    fs.mkdirSync(backupDir, { recursive: true });
    const origBak = path.join(backupDir, 'collection.db.orig.bak');
    if (!fs.existsSync(origBak)) {
      fs.writeFileSync(origBak, rawBuf);
    }
    fs.writeFileSync(path.join(backupDir, 'collection.db.bak'), rawBuf);
  }

  const tmpPath = `${collectionDbPath}.fosu.tmp`;
  fs.writeFileSync(tmpPath, outBuf);
  fs.renameSync(tmpPath, collectionDbPath);
  collectionDbCache = null;

  return {
    available: true,
    synced: true,
    added: adds.map(({ collection, md5 }) => ({ collection, md5 })),
    totalCollections: db.collections.length,
  };
}

/**
 * Check whether osu!.exe is currently running on Windows.
 */
export async function isOsuRunning() {
  if (process.platform !== 'win32') return false;
  try {
    const { stdout } = await execFileAsync(
      'tasklist',
      ['/FI', 'IMAGENAME eq osu!.exe', '/NH', '/FO', 'CSV'],
      { timeout: 2500 }
    );
    return /"osu!\.exe"/i.test(stdout || '');
  } catch {
    return false;
  }
}
