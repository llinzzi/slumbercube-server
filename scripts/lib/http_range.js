'use strict';

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

/**
 * Parse an RFC 7233 single byte-range header (e.g. "bytes=1024-", "bytes=0-4095", "bytes=-512").
 * Returns:
 *   null             — no Range header provided
 *   { start, end }   — valid inclusive byte range
 *   { error: 416 }   — malformed or unsatisfiable range
 */
function parseByteRange(rangeHeader, totalSize) {
  if (!rangeHeader) return null;
  if (typeof rangeHeader !== 'string' || !Number.isFinite(totalSize) || totalSize <= 0) {
    return { error: 416 };
  }
  const trimmed = rangeHeader.trim();
  const m = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!m) return { error: 416 };

  const startStr = m[1];
  const endStr = m[2];
  if (!startStr && !endStr) return { error: 416 };

  let start, end;
  if (!startStr) {
    // Suffix range: bytes=-N (last N bytes)
    const suffix = parseInt(endStr, 10);
    if (!Number.isFinite(suffix) || suffix <= 0) return { error: 416 };
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  } else {
    start = parseInt(startStr, 10);
    end = endStr ? parseInt(endStr, 10) : totalSize - 1;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return { error: 416 };
    if (start < 0 || start >= totalSize) return { error: 416 };
    if (end >= totalSize) end = totalSize - 1;
    if (end < start) return { error: 416 };
  }
  return { start, end };
}

/**
 * Compute an ETag string from file stat (and optional audio slice bounds).
 */
function makeFileEtag(stat, sliceStart = 0, sliceEnd = null) {
  const mtimeHex = Math.floor(stat.mtimeMs || 0).toString(16);
  const endTag = sliceEnd == null ? stat.size : `${sliceStart}-${sliceEnd}`;
  return `"${stat.size.toString(16)}-${mtimeHex}-${endTag}"`;
}

/**
 * Evaluate RFC 7233 Section 3.2 If-Range precondition.
 * If the client sent If-Range and it does NOT match ETag or Last-Modified,
 * Range must be ignored and the full 200 representation returned instead.
 */
function isIfRangeSatisfied(req, etag, lastModified) {
  const ifRange = req.headers['if-range'];
  if (!ifRange) return true;
  const trimmed = String(ifRange).trim();
  if (etag && trimmed === etag) return true;
  if (lastModified && trimmed === lastModified) return true;
  return false;
}

/**
 * Send an in-memory Buffer with full HTTP 200 / 206 / 416 / HEAD / If-Range support.
 */
function sendBufferWithRange(req, res, buf, extraHeaders = {}) {
  const total = buf.length;
  const etag = extraHeaders['ETag'] || extraHeaders['etag'] || null;
  const lastMod = extraHeaders['Last-Modified'] || extraHeaders['last-modified'] || null;
  const allowRange = isIfRangeSatisfied(req, etag, lastMod);
  const parsed = allowRange ? parseByteRange(req.headers['range'], total) : null;

  if (parsed && parsed.error === 416) {
    res.writeHead(416, Object.assign({
      'Content-Range': `bytes */${total}`,
      'Accept-Ranges': 'bytes',
    }, extraHeaders));
    res.end();
    return { status: 416, start: 0, end: 0, length: 0 };
  }

  if (parsed) {
    const { start, end } = parsed;
    const slice = buf.subarray(start, end + 1);
    res.writeHead(206, Object.assign({
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': slice.length,
    }, extraHeaders));
    if (req.method === 'HEAD') res.end();
    else res.end(slice);
    return { status: 206, start, end, length: slice.length };
  }

  res.writeHead(200, Object.assign({
    'Accept-Ranges': 'bytes',
    'Content-Length': total,
  }, extraHeaders));
  if (req.method === 'HEAD') res.end();
  else res.end(buf);
  return { status: 200, start: 0, end: Math.max(0, total - 1), length: total };
}

/**
 * Zero-copy stream a logical byte slice [sliceStart, sliceEnd] (inclusive) of a file
 * with full HTTP 200 / 206 / 416 / HEAD / If-Range support and automatic readStream
 * cleanup when the client disconnects early.
 */
function streamFileSliceWithRange(req, res, filePath, sliceStart, sliceEnd, extraHeaders = {}, onStream = null) {
  const total = sliceEnd >= sliceStart ? (sliceEnd - sliceStart + 1) : 0;
  const etag = extraHeaders['ETag'] || extraHeaders['etag'] || null;
  const lastMod = extraHeaders['Last-Modified'] || extraHeaders['last-modified'] || null;
  const allowRange = isIfRangeSatisfied(req, etag, lastMod);
  const parsed = allowRange ? parseByteRange(req.headers['range'], total) : null;

  if (parsed && parsed.error === 416) {
    res.writeHead(416, Object.assign({
      'Content-Range': `bytes */${total}`,
      'Accept-Ranges': 'bytes',
    }, extraHeaders));
    res.end();
    return { status: 416, start: 0, end: 0, length: 0 };
  }

  let status = 200;
  let relStart = 0;
  let relEnd = Math.max(0, total - 1);
  const headers = Object.assign({
    'Accept-Ranges': 'bytes',
  }, extraHeaders);

  if (parsed) {
    status = 206;
    relStart = parsed.start;
    relEnd = parsed.end;
    headers['Content-Range'] = `bytes ${relStart}-${relEnd}/${total}`;
    headers['Content-Length'] = relEnd - relStart + 1;
  } else {
    headers['Content-Length'] = total;
  }

  res.writeHead(status, headers);
  const length = parsed ? (relEnd - relStart + 1) : total;
  if (req.method === 'HEAD' || total === 0) {
    res.end();
    return { status, start: relStart, end: relEnd, length };
  }

  const fileStart = sliceStart + relStart;
  const fileEnd = sliceStart + relEnd;
  const readStream = fs.createReadStream(filePath, { start: fileStart, end: fileEnd });
  res.on('close', () => {
    if (!readStream.destroyed) readStream.destroy();
  });
  readStream.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(500);
    }
    if (!res.writableEnded) res.end();
  });
  if (typeof onStream === 'function') {
    onStream(readStream, { status, start: relStart, end: relEnd, total });
  }
  readStream.pipe(res);
  return { status, start: relStart, end: relEnd, length };
}

/**
 * Stream an entire file from disk with full HTTP 200 / 206 / 416 / HEAD support.
 */
function streamFileWithRange(req, res, filePath, stat, extraHeaders = {}, onStream = null) {
  const total = stat.size;
  const sliceEnd = total > 0 ? total - 1 : -1;
  return streamFileSliceWithRange(req, res, filePath, 0, sliceEnd, extraHeaders, onStream);
}

/**
 * Inspect only the header (10 B) and tail (<= 4 KB) of an MP3 file on disk to
 * locate the exact clean audio byte slice [start, end] (inclusive) with:
 *   - leading ID3v2 header (and optional footer) skipped
 *   - trailing ID3v1 "TAG" (128 B) skipped
 *   - trailing encoder padding runs (0xAA / 0x55 / 0x00) trimmed
 * Enables zero-copy createReadStream serving without loading multi-MB MP3s into RAM.
 */
async function findMp3AudioRange(filePath, fileSize) {
  if (!Number.isFinite(fileSize) || fileSize <= 0) {
    return { start: 0, end: -1 };
  }
  const fh = await fs.promises.open(filePath, 'r');
  try {
    let start = 0;
    if (fileSize >= 10) {
      const head = Buffer.alloc(10);
      const { bytesRead } = await fh.read(head, 0, 10, 0);
      if (bytesRead === 10 && head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) {
        const tagSize = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) |
                        ((head[8] & 0x7f) << 7)  |  (head[9] & 0x7f);
        const hasFooter = (head[5] & 0x10) !== 0;
        const endOfTag = 10 + tagSize + (hasFooter ? 10 : 0);
        if (endOfTag < fileSize) start = endOfTag;
      }
    }

    let endExclusive = fileSize;
    const avail = endExclusive - start;
    if (avail > 0) {
      const tailLen = Math.min(avail, 4096);
      const tailPos = endExclusive - tailLen;
      const tail = Buffer.alloc(tailLen);
      const { bytesRead } = await fh.read(tail, 0, tailLen, tailPos);
      let relEnd = bytesRead;

      // Strip ID3v1 trailer if present at the very end
      if (relEnd >= 128 &&
          tail[relEnd - 128] === 0x54 &&
          tail[relEnd - 127] === 0x41 &&
          tail[relEnd - 126] === 0x47) {
        relEnd -= 128;
      }
      // Trim trailing encoder padding bytes (0xAA / 0x55 / 0x00)
      while (relEnd > 0) {
        const b = tail[relEnd - 1];
        if (b === 0xAA || b === 0x55 || b === 0x00) relEnd--;
        else break;
      }
      endExclusive = tailPos + relEnd;
    }

    if (endExclusive <= start) {
      // Degenerate file — fall back to raw bounds
      return { start: 0, end: fileSize - 1 };
    }
    return { start, end: endExclusive - 1 };
  } finally {
    await fh.close();
  }
}

/**
 * Strip ID3v2 header and ID3v1 trailer from an MP3 buffer so stitched MP3 files
 * have no mid-stream metadata garbage.
 */
function stripMp3Tags(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 10) return buf;
  let start = 0;
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) { // "ID3"
    const tagSize = ((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) |
                    ((buf[8] & 0x7f) << 7)  |  (buf[9] & 0x7f);
    const hasFooter = (buf[5] & 0x10) !== 0;
    const endOfTag = 10 + tagSize + (hasFooter ? 10 : 0);
    if (endOfTag < buf.length) start = endOfTag;
  }
  let end = buf.length;
  if (end - start >= 128 &&
      buf[end - 128] === 0x54 && buf[end - 127] === 0x41 && buf[end - 126] === 0x47) { // "TAG"
    end -= 128;
  }
  return (start === 0 && end === buf.length) ? buf : buf.subarray(start, end);
}

/**
 * Crash-safe synchronous atomic file write (temp file in same dir + rename).
 */
function atomicWriteFileSync(filePath, data, encoding = 'utf-8') {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, data, encoding);
  fs.renameSync(tmpPath, filePath);
}

/**
 * Crash-safe async atomic file write (temp file in same dir + rename).
 */
async function atomicWriteFile(filePath, data, encoding = 'utf-8') {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    await fs.promises.writeFile(tmpPath, data, encoding);
    await fs.promises.rename(tmpPath, filePath);
  } catch (err) {
    try { await fs.promises.unlink(tmpPath); } catch {}
    throw err;
  }
}

function detectFfmpegBin() {
  const candidates = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg'];
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  try {
    const found = execSync('which ffmpeg', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (found) return found;
  } catch {}
  return null;
}

function detectLameBin(projectRoot) {
  if (process.platform === 'linux' && process.arch === 'x64' && projectRoot) {
    const vendored = path.join(projectRoot, 'node_modules', 'node-lame', 'vendor', 'lame', 'linux-x64', 'lame');
    if (fs.existsSync(vendored)) return vendored;
  }
  const candidates = ['/opt/homebrew/bin/lame', '/usr/local/bin/lame', '/usr/bin/lame'];
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  try {
    const found = execSync('which lame', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (found) return found;
  } catch {}
  return null;
}

module.exports = {
  parseByteRange,
  makeFileEtag,
  isIfRangeSatisfied,
  sendBufferWithRange,
  streamFileSliceWithRange,
  streamFileWithRange,
  findMp3AudioRange,
  stripMp3Tags,
  atomicWriteFileSync,
  atomicWriteFile,
  detectFfmpegBin,
  detectLameBin,
};
