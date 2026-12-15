import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchVerified } from '../scripts/lib/sources.mjs';
import { download, downloadBackoffMs } from '../scripts/lib/util.mjs';

// No real pause: the backoff schedule is asserted on its own.
const immediate = async () => {};

function listen(handler) {
  const server = createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

test('download backoff doubles after each failed attempt', () => {
  assert.equal(downloadBackoffMs(1), 1000);
  assert.equal(downloadBackoffMs(2), 2000);
});

test('download retries HTTP 500 and keeps a .part file off the destination', async () => {
  let hits = 0;
  const server = await listen((_req, res) => {
    hits += 1;
    if (hits < 3) {
      res.writeHead(500);
      res.end('unavailable');
      return;
    }
    const body = 'ok';
    res.writeHead(200, { 'content-length': String(body.length) });
    res.end(body);
  });
  const dir = mkdtempSync(join(tmpdir(), 'linear-dl-'));
  const dest = join(dir, 'nested', 'installer.exe');
  try {
    const { port } = server.address();
    await download(`http://127.0.0.1:${port}/Linear%20Setup.exe`, dest, { sleep: immediate });
    assert.equal(readFileSync(dest, 'utf8'), 'ok');
    assert.equal(hits, 3);
    assert.equal(existsSync(`${dest}.part`), false);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('download retries a truncated body and leaves nothing behind', async () => {
  let hits = 0;
  const server = await listen((_req, res) => {
    hits += 1;
    // end() alone leaves the socket in keep-alive while the client waits for
    // the promised bytes; destroy it so the short body fails immediately.
    res.writeHead(200, { 'content-length': '100' });
    res.end('short');
    res.socket.destroy();
  });
  const dir = mkdtempSync(join(tmpdir(), 'linear-dl-'));
  const dest = join(dir, 'installer.exe');
  try {
    const { port } = server.address();
    await assert.rejects(
      () => download(`http://127.0.0.1:${port}/file`, dest, { sleep: immediate }),
      /truncated body \(5 of 100 bytes\)/,
    );
    assert.equal(hits, 3);
    assert.equal(existsSync(dest), false);
    assert.equal(existsSync(`${dest}.part`), false);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('download retries a dropped connection', async () => {
  let hits = 0;
  const server = await listen((_req, res) => {
    hits += 1;
    if (hits === 1) {
      res.writeHead(200, { 'content-length': '20' });
      res.write('partial');
      res.socket.destroy();
      return;
    }
    const body = 'recovered';
    res.writeHead(200, { 'content-length': String(body.length) });
    res.end(body);
  });
  const dir = mkdtempSync(join(tmpdir(), 'linear-dl-'));
  const dest = join(dir, 'installer.exe');
  try {
    const { port } = server.address();
    await download(`http://127.0.0.1:${port}/file`, dest, { sleep: immediate });
    assert.equal(readFileSync(dest, 'utf8'), 'recovered');
    assert.equal(hits, 2);
    assert.equal(existsSync(`${dest}.part`), false);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('download accepts a body with no content-length', async () => {
  const server = await listen((_req, res) => {
    res.writeHead(200);
    res.end('chunked');
  });
  const dir = mkdtempSync(join(tmpdir(), 'linear-dl-'));
  const dest = join(dir, 'installer.exe');
  try {
    const { port } = server.address();
    await download(`http://127.0.0.1:${port}/file`, dest, { sleep: immediate });
    assert.equal(readFileSync(dest, 'utf8'), 'chunked');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('download does not retry an HTTP 404', async () => {
  let hits = 0;
  const server = await listen((_req, res) => {
    hits += 1;
    res.writeHead(404);
    res.end('missing');
  });
  const dir = mkdtempSync(join(tmpdir(), 'linear-dl-'));
  const dest = join(dir, 'installer.exe');
  try {
    const { port } = server.address();
    await assert.rejects(
      () => download(`http://127.0.0.1:${port}/file`, dest, { sleep: immediate }),
      /HTTP 404/,
    );
    assert.equal(hits, 1);
    assert.equal(existsSync(dest), false);
    assert.equal(existsSync(`${dest}.part`), false);
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fetchVerified throws when a retry after a truncated body has the wrong bytes', async () => {
  let hits = 0;
  const server = await listen((_req, res) => {
    hits += 1;
    if (hits === 1) {
      res.writeHead(200, { 'content-length': '100' });
      res.end('short');
      res.socket.destroy();
      return;
    }
    const body = 'wrong-bytes';
    res.writeHead(200, { 'content-length': String(body.length) });
    res.end(body);
  });
  const dir = mkdtempSync(join(tmpdir(), 'linear-dl-'));
  const dest = join(dir, 'installer.exe');
  try {
    const { port } = server.address();
    await assert.rejects(
      () => fetchVerified({
        url: `http://127.0.0.1:${port}/file`,
        file: dest,
        digest: { algorithm: 'sha512', encoding: 'base64', value: 'not-the-digest' },
      }),
      /failed sha512 verification/,
    );
    assert.equal(hits, 2);
    assert.equal(readFileSync(dest, 'utf8'), 'wrong-bytes');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
