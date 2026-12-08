#!/usr/bin/env node
'use strict';

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const {
  parseByteRange,
  makeFileEtag,
  sendBufferWithRange,
  streamFileSliceWithRange,
  streamFileWithRange,
  findMp3AudioRange,
  stripMp3Tags,
  atomicWriteFileSync,
  atomicWriteFile,
} = require('./scripts/lib/http_range');

function httpRequest(port, reqPath, method = 'GET', headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: reqPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function runTests() {
  // 1. parseByteRange
  assert.strictEqual(parseByteRange(undefined, 1000), null);
  assert.strictEqual(parseByteRange('', 1000), null);
  assert.deepStrictEqual(parseByteRange('bytes=0-99', 1000), { start: 0, end: 99 });
  assert.deepStrictEqual(parseByteRange('bytes=100-', 1000), { start: 100, end: 999 });
  assert.deepStrictEqual(parseByteRange('bytes=-50', 1000), { start: 950, end: 999 });
  assert.deepStrictEqual(parseByteRange('bytes=-5000', 1000), { start: 0, end: 999 });
  assert.deepStrictEqual(parseByteRange('bytes=500-99999', 1000), { start: 500, end: 999 });
  assert.deepStrictEqual(parseByteRange('bytes=1000-', 1000), { error: 416 });
  assert.deepStrictEqual(parseByteRange('bytes=200-100', 1000), { error: 416 });
  assert.deepStrictEqual(parseByteRange('bytes=-0', 1000), { error: 416 });
  assert.deepStrictEqual(parseByteRange('bytes=-', 1000), { error: 416 });
  assert.deepStrictEqual(parseByteRange('items=0-10', 1000), { error: 416 });
  assert.deepStrictEqual(parseByteRange('bytes=0-10', 0), { error: 416 });
  console.log('✓ parseByteRange');

  // 2. stripMp3Tags & findMp3AudioRange
  const payload = Buffer.alloc(4096);
  for (let i = 0; i < payload.length; i++) payload[i] = ((i % 250) + 1); // no trailing 0x00/0x55/0xAA
  payload[0] = 0xff; payload[1] = 0xfb; payload[2] = 0x90; payload[3] = 0x04;
  payload[payload.length - 1] = 0x33;

  assert.deepStrictEqual(stripMp3Tags(payload), payload);

  // Synthetic ID3v2 header (size = 16 bytes -> synchsafe 0,0,0,16)
  const id3v2 = Buffer.alloc(10 + 16, 0x41);
  id3v2.write('ID3', 0, 'ascii');
  id3v2[3] = 3; id3v2[4] = 0; id3v2[5] = 0;
  id3v2[6] = 0; id3v2[7] = 0; id3v2[8] = 0; id3v2[9] = 16;

  // Synthetic encoder padding + ID3v1 trailer
  const pad = Buffer.from([0xaa, 0x55, 0x00, 0x00, 0xaa]);
  const id3v1 = Buffer.alloc(128, 0x42);
  id3v1.write('TAG', 0, 'ascii');

  assert.deepStrictEqual(stripMp3Tags(Buffer.concat([id3v2, payload])), payload);
  assert.deepStrictEqual(stripMp3Tags(Buffer.concat([payload, id3v1])), payload);
  assert.deepStrictEqual(stripMp3Tags(Buffer.concat([id3v2, payload, id3v1])), payload);
  console.log('✓ stripMp3Tags');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'slumbercube-test-'));
  const rawFile = path.join(tmpDir, 'raw.mp3');
  const taggedFile = path.join(tmpDir, 'tagged.mp3');
  fs.writeFileSync(rawFile, payload);
  fs.writeFileSync(taggedFile, Buffer.concat([id3v2, payload, pad, id3v1]));

  const rawStat = fs.statSync(rawFile);
  const taggedStat = fs.statSync(taggedFile);
  const foundRange = await findMp3AudioRange(taggedFile, taggedStat.size);
  assert.strictEqual(foundRange.start, id3v2.length);
  assert.strictEqual(foundRange.end, id3v2.length + payload.length - 1);
  console.log('✓ findMp3AudioRange (ID3v2 + encoder padding + ID3v1)');

  // 3. atomicWriteFileSync & atomicWriteFile
  const atomicPath = path.join(tmpDir, 'state.json');
  atomicWriteFileSync(atomicPath, JSON.stringify({ ok: 1 }));
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(atomicPath, 'utf8')), { ok: 1 });
  await atomicWriteFile(atomicPath, JSON.stringify({ ok: 2 }));
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(atomicPath, 'utf8')), { ok: 2 });
  assert.strictEqual(fs.readdirSync(tmpDir).filter(f => f.includes('.tmp.')).length, 0);
  console.log('✓ atomicWriteFileSync / atomicWriteFile');

  // 4. HTTP tests for sendBufferWithRange, streamFileWithRange, streamFileSliceWithRange + If-Range
  const etagBuf = '"buf-v1"';
  const etagFile = makeFileEtag(rawStat);
  const etagSlice = makeFileEtag(taggedStat, foundRange.start, foundRange.end);

  let lastStream = null;
  const server = http.createServer((req, res) => {
    if (req.url === '/buf') {
      sendBufferWithRange(req, res, payload, { 'Content-Type': 'audio/mpeg', 'ETag': etagBuf });
    } else if (req.url === '/file') {
      streamFileWithRange(req, res, rawFile, rawStat, { 'Content-Type': 'audio/mpeg', 'ETag': etagFile }, (rs) => {
        lastStream = rs;
      });
    } else if (req.url === '/slice') {
      streamFileSliceWithRange(req, res, taggedFile, foundRange.start, foundRange.end, {
        'Content-Type': 'audio/mpeg',
        'ETag': etagSlice,
      }, (rs) => {
        lastStream = rs;
      });
    } else {
      res.writeHead(404);
      res.end();
    }
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const cases = [
      ['/buf', etagBuf],
      ['/file', etagFile],
      ['/slice', etagSlice],
    ];
    for (const [endpoint, expectedEtag] of cases) {
      // Full GET 200
      const r200 = await httpRequest(port, endpoint, 'GET');
      assert.strictEqual(r200.status, 200);
      assert.strictEqual(r200.headers['accept-ranges'], 'bytes');
      assert.strictEqual(r200.headers['etag'], expectedEtag);
      assert.strictEqual(Number(r200.headers['content-length']), payload.length);
      assert.deepStrictEqual(r200.body, payload);

      // HEAD 200
      const rHead = await httpRequest(port, endpoint, 'HEAD');
      assert.strictEqual(rHead.status, 200);
      assert.strictEqual(rHead.headers['accept-ranges'], 'bytes');
      assert.strictEqual(Number(rHead.headers['content-length']), payload.length);
      assert.strictEqual(rHead.body.length, 0);

      // Bounded Range 206
      const r206a = await httpRequest(port, endpoint, 'GET', { Range: 'bytes=100-199' });
      assert.strictEqual(r206a.status, 206);
      assert.strictEqual(r206a.headers['content-range'], `bytes 100-199/${payload.length}`);
      assert.strictEqual(Number(r206a.headers['content-length']), 100);
      assert.deepStrictEqual(r206a.body, payload.subarray(100, 200));

      // Open-ended Range 206 (ESP32 reconnect resume pattern)
      const r206b = await httpRequest(port, endpoint, 'GET', { Range: 'bytes=3000-' });
      assert.strictEqual(r206b.status, 206);
      assert.strictEqual(r206b.headers['content-range'], `bytes 3000-${payload.length - 1}/${payload.length}`);
      assert.strictEqual(Number(r206b.headers['content-length']), payload.length - 3000);
      assert.deepStrictEqual(r206b.body, payload.subarray(3000));

      // Suffix Range 206
      const r206c = await httpRequest(port, endpoint, 'GET', { Range: 'bytes=-64' });
      assert.strictEqual(r206c.status, 206);
      assert.strictEqual(r206c.headers['content-range'], `bytes ${payload.length - 64}-${payload.length - 1}/${payload.length}`);
      assert.strictEqual(Number(r206c.headers['content-length']), 64);
      assert.deepStrictEqual(r206c.body, payload.subarray(payload.length - 64));

      // If-Range matching -> 206; If-Range stale -> 200 full
      const rIfMatch = await httpRequest(port, endpoint, 'GET', { Range: 'bytes=0-15', 'If-Range': expectedEtag });
      assert.strictEqual(rIfMatch.status, 206);
      assert.strictEqual(rIfMatch.body.length, 16);

      const rIfStale = await httpRequest(port, endpoint, 'GET', { Range: 'bytes=0-15', 'If-Range': '"stale-etag"' });
      assert.strictEqual(rIfStale.status, 200);
      assert.strictEqual(rIfStale.body.length, payload.length);

      // Unsatisfiable Range 416
      const r416 = await httpRequest(port, endpoint, 'GET', { Range: 'bytes=99999-' });
      assert.strictEqual(r416.status, 416);
      assert.strictEqual(r416.headers['content-range'], `bytes */${payload.length}`);
      assert.strictEqual(r416.body.length, 0);

      console.log(`✓ ${endpoint} (200 / HEAD / 206 bounded·open·suffix / If-Range / 416)`);
    }

    assert.ok(lastStream && lastStream.destroyed, 'file readStream cleaned up after end');
    console.log('✓ streamFileSliceWithRange stream cleanup');
  } finally {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  console.log('ALL TESTS PASSED');
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
