'use strict';
/**
 * Minimal dependency-free ZIP reader/writer for skill import and export.
 * Supports stored (method 0) and deflated (method 8) entries with CRC-32
 * verification. It rejects encrypted, multi-disk and ZIP64 archives.
 */
const zlib = require('zlib');

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const MAX_ENTRIES = 500;
const MAX_ENTRY_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 4 * 1024 * 1024;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    c = CRC_TABLE[(c ^ buffer[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

class ZipError extends Error {
  constructor(message, code = 'INVALID_ZIP') {
    super(message);
    this.name = 'ZipError';
    this.code = code;
  }
}

/** Read a ZIP buffer into `[{ name, data }]`. */
function readZip(buffer) {
  if (!Buffer.isBuffer(buffer)) throw new ZipError('ZIP input must be a Buffer');
  if (buffer.length < 22) throw new ZipError('ZIP archive is too small');
  let eocd = -1;
  const min = Math.max(0, buffer.length - 22 - 0xffff);
  for (let i = buffer.length - 22; i >= min; i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = buffer.readUInt16LE(i + 20);
      if (i + 22 + commentLen === buffer.length) { eocd = i; break; }
    }
  }
  if (eocd < 0) throw new ZipError('ZIP end-of-central-directory record not found');
  const disk = buffer.readUInt16LE(eocd + 4);
  const cdDisk = buffer.readUInt16LE(eocd + 6);
  const countDisk = buffer.readUInt16LE(eocd + 8);
  const count = buffer.readUInt16LE(eocd + 10);
  const cdSize = buffer.readUInt32LE(eocd + 12);
  const cdOffset = buffer.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0 || countDisk !== count) throw new ZipError('Multi-disk ZIP archives are not supported');
  if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) throw new ZipError('ZIP64 archives are not supported');
  if (count > MAX_ENTRIES) throw new ZipError('ZIP archive has too many entries');
  if (cdOffset + cdSize > buffer.length) throw new ZipError('ZIP central directory is truncated');

  const entries = [];
  let pos = cdOffset;
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== CENTRAL_SIG) {
      throw new ZipError('ZIP central directory entry is invalid');
    }
    const flags = buffer.readUInt16LE(pos + 8);
    const method = buffer.readUInt16LE(pos + 10);
    const expectedCrc = buffer.readUInt32LE(pos + 16);
    const compSize = buffer.readUInt32LE(pos + 20);
    const uncompSize = buffer.readUInt32LE(pos + 24);
    const nameLen = buffer.readUInt16LE(pos + 28);
    const extraLen = buffer.readUInt16LE(pos + 30);
    const commentLen = buffer.readUInt16LE(pos + 32);
    const localOffset = buffer.readUInt32LE(pos + 42);
    if (flags & 0x1) throw new ZipError('Encrypted ZIP entries are not supported');
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
      throw new ZipError('ZIP64 entries are not supported');
    }
    if (uncompSize > MAX_ENTRY_BYTES) throw new ZipError('ZIP entry is too large');
    total += uncompSize;
    if (total > MAX_TOTAL_BYTES) throw new ZipError('ZIP archive is too large');
    const nameStart = pos + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > buffer.length) throw new ZipError('ZIP entry name is truncated');
    const name = buffer.subarray(nameStart, nameEnd).toString('utf8');
    pos = nameEnd + extraLen + commentLen;
    if (pos > buffer.length) throw new ZipError('ZIP central directory entry is truncated');
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOCAL_SIG) {
      throw new ZipError(`ZIP local header is invalid for ${name}`);
    }
    const localNameLen = buffer.readUInt16LE(localOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > buffer.length) throw new ZipError(`ZIP entry data is truncated for ${name}`);
    const raw = buffer.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) data = Buffer.from(raw);
    else if (method === 8) {
      try { data = zlib.inflateRawSync(raw, { maxOutputLength: MAX_ENTRY_BYTES }); }
      catch (error) { throw new ZipError(`ZIP entry ${name} could not be inflated: ${error.message}`); }
    } else {
      throw new ZipError(`Unsupported ZIP compression method ${method} for ${name}`);
    }
    if (data.length !== uncompSize) throw new ZipError(`ZIP entry size mismatch for ${name}`);
    if (crc32(data) !== expectedCrc) throw new ZipError(`ZIP entry CRC mismatch for ${name}`);
    entries.push({ name, data });
  }
  return entries;
}

/** Write `[{ name, data }]` entries to a ZIP buffer (deflate). */
function writeZip(entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (list.length > MAX_ENTRIES) throw new ZipError('Too many ZIP entries');
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of list) {
    const name = String(entry && entry.name ? entry.name : '');
    if (!name) throw new ZipError('ZIP entry name is required');
    const nameBuf = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data == null ? '' : entry.data), 'utf8');
    const compressed = zlib.deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(LOCAL_SIG, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);
    locals.push(local, compressed);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(CENTRAL_SIG, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0x21, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centrals.push(central);
    offset += local.length + compressed.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(list.length, 8);
  eocd.writeUInt16LE(list.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, centralBuf, eocd]);
}

module.exports = { readZip, writeZip, crc32, ZipError };
