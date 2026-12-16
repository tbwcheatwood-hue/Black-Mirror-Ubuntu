'use strict';
/**
 * Bounded, pre-extraction validation for engine release archives.
 * Rejects traversal/absolute paths, escaping links, special files, corrupt
 * central directories, oversized entry counts and oversized extracted trees.
 * Safe relative tar symlinks inside the archive root are allowed so official
 * Linux engine bundles with versioned shared-library links can be installed.
 */
const fs = require('fs');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { PassThrough } = require('stream');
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

/** Resolve a relative symlink target and reject any target outside the archive. */
function safeSymlinkTarget(entryName, linkname) {
  const raw = String(linkname == null ? '' : linkname);
  if (!raw) throw invalid(`link entry "${entryName}" has no target`);
  if (/[\u0000-\u001f\u007f]/.test(raw)) throw invalid(`control character in link target for "${entryName}"`);
  const normalized = raw.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw invalid(`link entry "${entryName}" -> "${raw}" is not allowed`);
  }
  const parts = entryName.split('/');
  parts.pop();
  for (const part of normalized.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) throw invalid(`link entry "${entryName}" -> "${raw}" escapes the archive root`);
      parts.pop();
    } else {
      parts.push(part);
    }
  }
  const target = parts.join('/');
  if (!target) throw invalid(`link entry "${entryName}" -> "${raw}" has no safe target`);
  if (target === entryName) throw invalid(`link entry "${entryName}" points to itself`);
  return target;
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

function openDecompressedStream(file, codec) {
  if (codec === 'zst') {
    if (typeof zlib.createZstdDecompress === 'function') {
      const src = fs.createReadStream(file);
      const dec = zlib.createZstdDecompress();
      src.on('error', err => dec.destroy(err));
      src.pipe(dec);
      return { stream: dec, close() { src.destroy(); dec.destroy(); } };
    }
    const child = spawn('zstd', ['-dc', file], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const out = new PassThrough();
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    child.stdout.on('error', err => { if (!out.destroyed) out.destroy(err); });
    child.stdout.pipe(out, { end: false });
    child.on('error', err => { if (!out.destroyed) out.destroy(err); });
    child.on('close', (code, signal) => {
      if (out.destroyed) return;
      if (code === 0) out.end();
      else out.destroy(new Error(stderr.trim() || `zstd exited ${code != null ? code : signal}`));
    });
    return {
      stream: out,
      close() {
        try { child.kill(); } catch (_) { /* already gone */ }
        if (!out.destroyed) out.destroy();
      }
    };
  }
  const src = fs.createReadStream(file);
  const gunzip = zlib.createGunzip();
  src.on('error', err => gunzip.destroy(err));
  src.pipe(gunzip);
  return { stream: gunzip, close() { src.destroy(); gunzip.destroy(); } };
}

async function inspectTar(file, opts = {}, codec = 'gz') {
  const maxEntries = opts.maxEntries || DEFAULT_MAX_ENTRIES;
  const maxBytes = opts.maxExtractBytes || DEFAULT_MAX_EXTRACT_BYTES;
  const { stream, close } = openDecompressedStream(file, codec);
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
  const symlinks = new Map();
  const symlinkAncestor = p => {
    const parts = p.split('/');
    let acc = '';
    for (let i = 0; i < parts.length - 1; i++) {
      acc = acc ? `${acc}/${parts[i]}` : parts[i];
      if (symlinks.has(acc)) return acc;
    }
    return null;
  };
  try {
    for await (const chunk of stream) {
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
          const cleanName = safeEntryPath(effectiveName);
          const parentLink = symlinkAncestor(cleanName);
          if (parentLink) {
            throw invalid(`entry "${cleanName}" is inside symbolic link "${parentLink}"`);
          }
          if (parsed.type === '2') {
            if (symlinks.has(cleanName)) throw invalid(`duplicate symbolic link entry "${cleanName}"`);
            const target = safeSymlinkTarget(cleanName, parsed.linkname);
            symlinks.set(cleanName, target);
          } else if (parsed.type === '1') {
            throw invalid(`link entry "${cleanName}" is not allowed`);
          } else if (!['0', '5', '7'].includes(parsed.type)) {
            throw invalid(`unsupported tar entry type "${parsed.type}" for "${cleanName}"`);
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
          else if (metaType === 'K') { /* link targets are validated on the real entry */ }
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
    throw invalid(`tar archive could not be read: ${e.message}`);
  } finally {
    close();
  }
  if (!ended) throw invalid('truncated tar archive');
  if (entries === 0) throw invalid('archive has no entries');
  for (const [from, target] of symlinks) {
    let cur = target;
    const visited = new Set([from]);
    let depth = 0;
    while (symlinks.has(cur)) {
      if (visited.has(cur) || depth++ > 40) throw invalid(`symbolic link cycle involving "${from}"`);
      visited.add(cur);
      cur = symlinks.get(cur);
    }
  }
  return { kind: codec === 'zst' ? 'tar.zst' : 'tar.gz', entries, totalUncompressed: total };
}

async function inspectTarGz(file, opts = {}) {
  return inspectTar(file, opts, 'gz');
}

async function inspectTarZst(file, opts = {}) {
  return inspectTar(file, opts, 'zst');
}

async function validateArchive(file, opts = {}) {
  const lower = String(file || '').toLowerCase();
  if (lower.endsWith('.zip')) return inspectZip(file, opts);
  if (lower.endsWith('.tar.zst') || lower.endsWith('.tzst')) return inspectTarZst(file, opts);
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return inspectTarGz(file, opts);
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(4);
    const n = fs.readSync(fd, head, 0, 4, 0);
    if (n >= 4 && head[0] === 0x50 && head[1] === 0x4b) return inspectZip(file, opts);
    if (n >= 4 && head[0] === 0x28 && head[1] === 0xb5 && head[2] === 0x2f && head[3] === 0xfd) return inspectTarZst(file, opts);
    if (n >= 2 && head[0] === 0x1f && head[1] === 0x8b) return inspectTarGz(file, opts);
  } finally {
    fs.closeSync(fd);
  }
  throw invalid('unsupported archive format');
}

module.exports = { validateArchive, inspectZip, inspectTarGz, inspectTarZst, safeEntryPath, safeSymlinkTarget };
