'use strict';
/**
 * Bounded, pre-extraction validation for engine release archives.
 * Rejects traversal/absolute paths, symlinks, special files, corrupt central
 * directories, oversized entry counts and oversized extracted trees.
 */
const fs = require('fs');
const zlib = require('zlib');
const { EngineError } = require('./adapters');

const DEFAULT_MAX_ENTRIES = 20000;
const DEFAULT_MAX_EXTRACT_BYTES = 12 * 1024 * 1024 * 1024;
const MAX_CENTRAL_DIRECTORY_BYTES = 64 * 1024 * 1024;
const MAX_METADATA_BYTES = 1024 * 1024;

function invalid(message) {
  return new EngineError(`Invalid engine archive: ${message}`, 'invalid-archive');
}

function safeEntryPath(name) {
  const raw = String(name == null ? '' : name);
  if (!raw) throw invalid('empty entry name');
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw invalid(`control character in entry name ${JSON.stringify(raw)}`);
  const normalized = raw.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw invalid(`absolute path entry "${raw}"`);
  }
  const parts = normalized.split('/');
  if (parts.some(part => part === '..')) throw invalid(`path traversal entry "${raw}"`);
  const clean = parts.filter(part => part && part !== '.').join('/');
  if (!clean) throw invalid(`empty entry name "${raw}"`);
  return clean;
}

function readExact(fd, length, position) {
  const buf = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const n = fs.readSync(fd, buf, done, length - done, position + done);
    if (!n) throw invalid('unexpected end of archive file');
    done += n;
  }
  return buf;
}

function parseZipCentralDirectory(cd, entriesTotal, opts) {
  const maxEntries = opts.maxEntries || DEFAULT_MAX_ENTRIES;
  const maxBytes = opts.maxExtractBytes || DEFAULT_MAX_EXTRACT_BYTES;
  let offset = 0;
  let total = 0;
  const localEntries = [];
  for (let i = 0; i < entriesTotal; i++) {
    if (offset + 46 > cd.length || cd.readUInt32LE(offset) !== 0x02014b50) {
      throw invalid('corrupt zip central directory');
    }
    const madeBy = cd.readUInt16LE(offset + 4);
    const uncompressed = cd.readUInt32LE(offset + 24);
    const nameLen = cd.readUInt16LE(offset + 28);
    const extraLen = cd.readUInt16LE(offset + 30);
    const commentLen = cd.readUInt16LE(offset + 32);
    const externalAttrs = cd.readUInt32LE(offset + 38);
    const localOffset = cd.readUInt32LE(offset + 42);
    if (uncompressed === 0xffffffff || localOffset === 0xffffffff) throw invalid('ZIP64 entries are not supported');
    const nameEnd = offset + 46 + nameLen;
    if (nameEnd > cd.length) throw invalid('truncated zip entry name');
    const name = cd.toString('utf8', offset + 46, nameEnd);
    const cleanName = safeEntryPath(name);
    const nextOffset = nameEnd + extraLen + commentLen;
    if (nextOffset > cd.length) throw invalid('truncated zip central directory entry');
    const host = (madeBy >> 8) & 0xff;
    if (host === 3 || host === 19) { // Unix / macOS
      const mode = (externalAttrs >>> 16) & 0xffff;
      const type = mode & 0o170000;
      if (type === 0o120000) throw invalid(`symbolic link entry "${name}" is not allowed`);
      if (type && type !== 0o100000 && type !== 0o040000) {
        throw invalid(`special file entry "${name}" is not allowed`);
      }
    }
    total += uncompressed;
    if (total > maxBytes) throw invalid(`extracted size exceeds the ${maxBytes} byte cap`);
    localEntries.push({ name: cleanName, localOffset });
    offset = nextOffset;
  }
  return { kind: 'zip', entries: entriesTotal, totalUncompressed: total, localEntries };
}

/**
 * Validate each local file header against the central directory. A zip can
 * contain a safe central name and a traversal name in the local header; some
 * extractors read the local header. Reject any mismatch or out-of-bounds one.
 */
function validateZipLocalHeaders(fd, stat, localEntries) {
  for (const entry of localEntries) {
    const off = entry.localOffset;
    if (!Number.isSafeInteger(off) || off < 0 || off + 30 > stat.size) {
      throw invalid(`local header for "${entry.name}" is outside the archive`);
    }
    const header = readExact(fd, 30, off);
    if (header.readUInt32LE(0) !== 0x04034b50) {
      throw invalid(`invalid local header signature for "${entry.name}"`);
    }
    const nameLen = header.readUInt16LE(26);
    const extraLen = header.readUInt16LE(28);
    const nameStart = off + 30;
    if (nameStart + nameLen + extraLen > stat.size) {
      throw invalid(`truncated local header for "${entry.name}"`);
    }
    const localRaw = readExact(fd, nameLen, nameStart).toString('utf8');
    const localName = safeEntryPath(localRaw);
    if (localName !== entry.name) {
      throw invalid(`local header name "${localRaw}" does not match central directory "${entry.name}"`);
    }
  }
}

function inspectZip(file, opts = {}) {
  const maxEntries = opts.maxEntries || DEFAULT_MAX_ENTRIES;
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    const tailLen = Math.min(stat.size, 65557);
    if (tailLen < 22) throw invalid('zip end-of-central-directory record not found');
    const tail = readExact(fd, tailLen, stat.size - tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        const commentLen = tail.readUInt16LE(i + 20);
        if (i + 22 + commentLen <= tail.length) { eocd = i; break; }
      }
    }
    if (eocd < 0) throw invalid('zip end-of-central-directory record not found');
    const disk = tail.readUInt16LE(eocd + 4);
    const cdDisk = tail.readUInt16LE(eocd + 6);
    const entriesDisk = tail.readUInt16LE(eocd + 8);
    const entriesTotal = tail.readUInt16LE(eocd + 10);
    const cdSize = tail.readUInt32LE(eocd + 12);
    const cdOffset = tail.readUInt32LE(eocd + 16);
    if (disk !== 0 || cdDisk !== 0 || entriesDisk !== entriesTotal) {
      throw invalid('multi-disk zip archives are not supported');
    }
    if (entriesTotal === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      throw invalid('ZIP64 archives are not supported');
    }
    if (entriesTotal === 0) throw invalid('archive has no entries');
    if (entriesTotal > maxEntries) throw invalid(`too many archive entries (${entriesTotal})`);
    if (cdSize > MAX_CENTRAL_DIRECTORY_BYTES) throw invalid('zip central directory is too large');
    if (cdOffset + cdSize > stat.size) throw invalid('zip central directory is outside the file');
    const cd = readExact(fd, cdSize, cdOffset);
    const { localEntries, ...summary } = parseZipCentralDirectory(cd, entriesTotal, opts);
    validateZipLocalHeaders(fd, stat, localEntries);
    return summary;
  } finally {
    fs.closeSync(fd);
  }
}

function cString(buf, start, length) {
  let end = start;
  const limit = start + length;
  while (end < limit && buf[end] !== 0) end++;
  return buf.toString('utf8', start, end);
}

function parseTarSize(buf) {
  if (buf[0] & 0x80) throw invalid('base-256 tar sizes are not supported');
  const text = cString(buf, 0, buf.length).trim();
  if (!text || !/^[0-7]+$/.test(text)) throw invalid('invalid tar entry size');
  const size = parseInt(text, 8);
  if (!Number.isSafeInteger(size) || size < 0) throw invalid('invalid tar entry size');
  return size;
}

function parseTarHeader(header) {
  let allZero = true;
  for (const b of header) { if (b !== 0) { allZero = false; break; } }
  if (allZero) return { zero: true };
  const storedText = cString(header, 148, 8).trim();
  if (!/^[0-7]+$/.test(storedText)) throw invalid('tar header checksum is missing');
  const stored = parseInt(storedText, 8);
  const copy = Buffer.from(header);
  copy.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of copy) sum += b;
  if (sum !== stored) throw invalid('tar header checksum mismatch');
  const namePart = cString(header, 0, 100);
  const magic = cString(header, 257, 6);
  const prefix = cString(header, 345, 155);
  const name = magic.startsWith('ustar') && prefix ? `${prefix}/${namePart}` : namePart;
  let type = String.fromCharCode(header[156] || 0x30);
  if (header[156] === 0) type = '0';
  return {
    zero: false,
    name,
    type,
    size: parseTarSize(header.subarray(124, 136)),
    linkname: cString(header, 157, 100)
  };
}

function parsePaxRecords(buf) {
  const out = {};
  let pos = 0;
  while (pos < buf.length) {
    const space = buf.indexOf(0x20, pos);
    if (space < 0) break;
    const lenText = buf.toString('ascii', pos, space);
    if (!/^\d+$/.test(lenText)) throw invalid('malformed PAX header');
    const len = parseInt(lenText, 10);
    const end = pos + len;
    if (len <= space - pos + 1 || end > buf.length) throw invalid('malformed PAX record length');
    const record = buf.toString('utf8', space + 1, end).replace(/\n$/, '');
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    pos = end;
  }
  return out;
}

async function inspectTarGz(file, opts = {}) {
  const maxEntries = opts.maxEntries || DEFAULT_MAX_ENTRIES;
  const maxBytes = opts.maxExtractBytes || DEFAULT_MAX_EXTRACT_BYTES;
  const stream = fs.createReadStream(file);
  const gunzip = zlib.createGunzip();
  stream.on('error', err => gunzip.destroy(err));
  stream.pipe(gunzip);
  let header = Buffer.alloc(0);
  let mode = 'header';
  let skipBytes = 0;
  let metaType = null;
  let metaSize = 0;
  let metaParts = [];
  let metaReceived = 0;
  let pendingLongName = null;
  let pendingPaxPath = null;
  let entries = 0;
  let total = 0;
  let ended = false;
  try {
    for await (const chunk of gunzip) {
      let offset = 0;
      while (offset < chunk.length && !ended) {
        if (skipBytes > 0) {
          const take = Math.min(skipBytes, chunk.length - offset);
          offset += take;
          skipBytes -= take;
          continue;
        }
        if (mode === 'header') {
          const need = 512 - header.length;
          const take = Math.min(need, chunk.length - offset);
          if (take > 0) {
            header = Buffer.concat([header, chunk.subarray(offset, offset + take)]);
            offset += take;
          }
          if (header.length < 512) break;
          const parsed = parseTarHeader(header);
          header = Buffer.alloc(0);
          if (parsed.zero) { ended = true; break; }
          if (parsed.type === 'x' || parsed.type === 'g' || parsed.type === 'L' || parsed.type === 'K') {
            if (parsed.size > MAX_METADATA_BYTES) throw invalid('tar metadata header is too large');
            metaType = parsed.type;
            metaSize = parsed.size;
            metaParts = [];
            metaReceived = 0;
            if (metaSize === 0) {
              if (metaType === 'L') pendingLongName = '';
              mode = 'header';
            } else {
              mode = 'meta';
            }
            continue;
          }
          const effectiveName = pendingLongName || pendingPaxPath || parsed.name;
          pendingLongName = null;
          pendingPaxPath = null;
          safeEntryPath(effectiveName);
          if (parsed.type === '1' || parsed.type === '2') {
            throw invalid(`link entry "${effectiveName}" is not allowed`);
          }
          if (!['0', '5', '7'].includes(parsed.type)) {
            throw invalid(`unsupported tar entry type "${parsed.type}" for "${effectiveName}"`);
          }
          entries++;
          if (entries > maxEntries) throw invalid(`too many archive entries (${entries})`);
          total += parsed.size;
          if (total > maxBytes) throw invalid(`extracted size exceeds the ${maxBytes} byte cap`);
          skipBytes = Math.ceil(parsed.size / 512) * 512;
          continue;
        }
        if (mode === 'meta') {
          const need = metaSize - metaReceived;
          const take = Math.min(need, chunk.length - offset);
          if (take > 0) {
            metaParts.push(chunk.subarray(offset, offset + take));
            metaReceived += take;
            offset += take;
          }
          if (metaReceived < metaSize) break;
          const data = Buffer.concat(metaParts);
          if (metaType === 'L') pendingLongName = data.toString('utf8').replace(/\0+$/, '');
          else if (metaType === 'K') { /* link targets are rejected on the real entry */ }
          else {
            const records = parsePaxRecords(data);
            if (records.path) pendingPaxPath = records.path;
            if (records.linkpath) throw invalid('PAX link entries are not allowed');
          }
          skipBytes = Math.ceil(metaSize / 512) * 512 - metaSize;
          metaParts = [];
          metaReceived = 0;
          metaType = null;
          mode = 'header';
          continue;
        }
      }
      if (ended) break;
    }
  } catch (e) {
    if (e && e.code === 'invalid-archive') throw e;
    throw invalid(`tar.gz could not be read: ${e.message}`);
  } finally {
    stream.destroy();
    gunzip.destroy();
  }
  if (!ended) throw invalid('truncated tar archive');
  if (entries === 0) throw invalid('archive has no entries');
  return { kind: 'tar.gz', entries, totalUncompressed: total };
}

async function validateArchive(file, opts = {}) {
  const lower = String(file || '').toLowerCase();
  if (lower.endsWith('.zip')) return inspectZip(file, opts);
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return inspectTarGz(file, opts);
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(4);
    const n = fs.readSync(fd, head, 0, 4, 0);
    if (n >= 4 && head[0] === 0x50 && head[1] === 0x4b) return inspectZip(file, opts);
    if (n >= 2 && head[0] === 0x1f && head[1] === 0x8b) return inspectTarGz(file, opts);
  } finally {
    fs.closeSync(fd);
  }
  throw invalid('unsupported archive format');
}

module.exports = { validateArchive, inspectZip, inspectTarGz, safeEntryPath };
