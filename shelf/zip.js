// Zip reader and writer for .hatch packages. No dependencies.
// The reader treats every archive as hostile; its rules match runtime/src/packages.rs (unzip_to).
'use strict';

const zlib = require('zlib');

const MAX_BYTES = 200 * 1024 * 1024;
const MAX_ENTRIES = 5000;
const MAX_DEPTH = 32;

class ZipError extends Error {}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/// A name inside the package: plain components only, no "." or "..", no backslash, no root,
/// no control characters.
function safeRelPath(p) {
  if (typeof p !== 'string' || p === '' || p.includes('\\') || p.startsWith('/')) return false;
  if (/[\u0000-\u001f\u007f]/.test(p)) return false;
  if (/^[a-zA-Z]:/.test(p)) return false;
  return p.split('/').every((c) => c !== '' && c !== '.' && c !== '..');
}

/// Read a zip held in memory. Returns Map(path -> Buffer). Throws ZipError on anything ambiguous.
function readZip(buf, { maxBytes = MAX_BYTES, maxEntries = MAX_ENTRIES } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new ZipError('not a zip archive');
  // End of central directory: the last 22 bytes, or further back if there is a comment.
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 0xffff); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new ZipError('not a zip archive');
  const disk = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (disk !== 0 || cdDisk !== 0) throw new ZipError('multi-part archives are not supported');
  if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) throw new ZipError('zip64 archives are not supported');
  if (count > maxEntries) throw new ZipError(`package has more than ${maxEntries} files`);
  if (cdOffset + cdSize > eocd) throw new ZipError('corrupt archive');

  const files = new Map();
  const seen = new Set();
  const fileKeys = new Set();
  const dirKeys = new Set();
  const spans = [];
  let written = 0;
  let p = cdOffset;
  for (let n = 0; n < count; n++) {
    if (p + 46 > eocd || buf.readUInt32LE(p) !== 0x02014b50) throw new ZipError('corrupt archive');
    const madeBy = buf.readUInt16LE(p + 4);
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const csize = buf.readUInt32LE(p + 20);
    const usize = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const external = buf.readUInt32LE(p + 38);
    const localOff = buf.readUInt32LE(p + 42);
    if (p + 46 + nameLen > eocd) throw new ZipError('corrupt archive');
    const raw = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;

    if (flags & 0x1) throw new ZipError('encrypted packages are not supported');
    if (csize === 0xffffffff || usize === 0xffffffff || localOff === 0xffffffff) throw new ZipError('zip64 archives are not supported');
    const isDir = raw.endsWith('/');
    const name = isDir ? raw.slice(0, -1) : raw;
    if (!safeRelPath(name)) throw new ZipError(`package entry ${JSON.stringify(raw)} is not allowed`);
    if (name.split('/').length > MAX_DEPTH) throw new ZipError('package nests folders too deep');
    const key = name.toLowerCase();
    if (seen.has(key)) throw new ZipError(`package has two entries named ${JSON.stringify(raw)}`);
    seen.add(key);
    // Links are not unpacked at all, as in the runtime.
    const unixMode = (madeBy >> 8) === 3 ? external >>> 16 : 0;
    if ((unixMode & 0o170000) === 0o120000) continue;
    if (isDir) continue;
    // A file and a folder of the same name would be ambiguous too.
    const parts = key.split('/');
    if (dirKeys.has(key)) throw new ZipError(`package entry ${JSON.stringify(raw)} is also a folder`);
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      if (fileKeys.has(parent)) throw new ZipError(`package entry ${JSON.stringify(raw)} is inside a file`);
      dirKeys.add(parent);
    }
    fileKeys.add(key);

    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== 0x04034b50) throw new ZipError('corrupt archive');
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    // The local header must name the same file as the directory, and every entry must own
    // its bytes: entries that share or overlap data are refused, so the work done is bounded
    // by the size of the upload.
    if (localOff + 30 + lNameLen > buf.length || buf.subarray(localOff + 30, localOff + 30 + lNameLen).toString('utf8') !== raw) {
      throw new ZipError(`package entry ${JSON.stringify(raw)} does not match its local header`);
    }
    const start = localOff + 30 + lNameLen + lExtraLen;
    if (start + csize > buf.length || start + csize > cdOffset) throw new ZipError('corrupt archive');
    spans.push([localOff, start + csize]);
    const comp = buf.subarray(start, start + csize);
    const left = maxBytes - written;
    let data;
    if (method === 0) {
      data = Buffer.from(comp);
    } else if (method === 8) {
      try {
        // Count what actually inflates: the sizes in the headers can lie.
        data = zlib.inflateRawSync(comp, { maxOutputLength: Math.max(1, left + 1) });
      } catch (e) {
        if (e && (e.code === 'ERR_BUFFER_TOO_LARGE' || e instanceof RangeError)) throw new ZipError('package larger than 200 MB');
        throw new ZipError('corrupt archive');
      }
    } else {
      throw new ZipError(`compression method ${method} is not supported`);
    }
    written += data.length;
    if (written > maxBytes) throw new ZipError('package larger than 200 MB');
    if (crc32(data) !== crc) throw new ZipError(`checksum mismatch in ${JSON.stringify(raw)}`);
    files.set(name, data);
  }
  spans.sort((a, b) => a[0] - b[0]);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i][0] < spans[i - 1][1]) throw new ZipError('package entries overlap');
  }
  return files;
}

/// Write a zip. entries: iterable of [path, Buffer].
function writeZip(entries) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, data] of entries) {
    if (!safeRelPath(name)) throw new ZipError(`bad entry name ${JSON.stringify(name)}`);
    const nameBuf = Buffer.from(name, 'utf8');
    const comp = zlib.deflateRawSync(data);
    const useStored = comp.length >= data.length;
    const body = useStored ? data : comp;
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6); // UTF-8 names
    lh.writeUInt16LE(useStored ? 0 : 8, 8);
    lh.writeUInt32LE(0, 10); // time/date
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(body.length, 18);
    lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, body);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE((3 << 8) | 20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(useStored ? 0 : 8, 10);
    ch.writeUInt32LE(0, 12);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(body.length, 20);
    ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    ch.writeUInt32LE(offset, 42);
    central.push(ch, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

module.exports = { readZip, writeZip, safeRelPath, crc32, ZipError, MAX_BYTES, MAX_ENTRIES };
