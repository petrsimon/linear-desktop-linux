import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { detectElectronVersion, stageInstaller } from '../scripts/lib/sources.mjs';

const require = createRequire(import.meta.url);
const { badgeCount } = require('../src/app/badge.js');
const { compareVersions, parseLatestYml } = require('../src/app/release-feed.js');
const { childEnv } = require('../src/app/env.js');

const LATEST_YML = `version: 1.32.8
files:
  - url: Linear Setup 1.32.8.exe
    sha512: 0Uj1P5Th6+WkOjOHitCmvhkKc3X0KOZghwG1v5B8P+otBt5AaYQDxr7dZ3vAxACSKyvX7mh9apLLmmNc3rv4Rw==
    size: 233629176
path: Linear Setup 1.32.8.exe
sha512: 0Uj1P5Th6+WkOjOHitCmvhkKc3X0KOZghwG1v5B8P+otBt5AaYQDxr7dZ3vAxACSKyvX7mh9apLLmmNc3rv4Rw==
releaseDate: '2026-10-30T17:03:22.590Z'
`;

test('badge count from Linear badge strings', () => {
  assert.equal(badgeCount(undefined), 0);
  assert.equal(badgeCount(''), 0);
  assert.equal(badgeCount('0'), 0);
  assert.equal(badgeCount('12'), 12);
  assert.equal(badgeCount('•'), 1);
  assert.equal(badgeCount('-4'), 0);
});

test('latest.yml parsing uses the top-level fields', () => {
  assert.deepEqual(parseLatestYml(LATEST_YML), {
    version: '1.32.8',
    path: 'Linear Setup 1.32.8.exe',
    sha512: '0Uj1P5Th6+WkOjOHitCmvhkKc3X0KOZghwG1v5B8P+otBt5AaYQDxr7dZ3vAxACSKyvX7mh9apLLmmNc3rv4Rw==',
  });
  assert.throws(() => parseLatestYml('version: 1.0.0\n'), /Could not parse/);
});

test('version comparison is numeric', () => {
  assert.equal(compareVersions('1.32.9', '1.32.8'), 1);
  assert.equal(compareVersions('1.32.8', '1.32.8'), 0);
  assert.equal(compareVersions('1.4.0', '1.32.0'), -1);
  assert.equal(compareVersions('2.0.0', '1.99.99'), 1);
});

test('Electron version is found across a read-chunk boundary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linear-ev-'));
  const file = join(dir, 'Linear.exe');
  const chunk = 8 * 1024 * 1024;
  const fd = openSync(file, 'w');
  writeSync(fd, Buffer.from('Chrome/152.0 Electron/44.9.1 Safari'), 0, undefined, chunk - 19);
  writeSync(fd, Buffer.alloc(1024), 0, 1024, chunk + 100);
  closeSync(fd);
  try {
    assert.equal(await detectElectronVersion(file), '44.9.1');
    const pre = join(dir, 'pre.exe');
    writeFileSync(pre, 'Mozilla/5.0 Electron/44.9.1-nightly.20261215 Chrome/120.0');
    assert.equal(await detectElectronVersion(pre), '44.9.1-nightly.20261215');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('child environment drops Electron variables and restores the desktop', () => {
  const env = childEnv({
    PATH: '/bin',
    ELECTRON_RUN_AS_NODE: '1',
    CHROME_DESKTOP: 'linear.desktop',
    XDG_CURRENT_DESKTOP: 'Unity',
    ORIGINAL_XDG_CURRENT_DESKTOP: 'sway',
  });
  assert.deepEqual(env, { PATH: '/bin', XDG_CURRENT_DESKTOP: 'sway' });
});

test('notification log: outcome per notification, trimmed when large', () => {
  const { entry, append } = require('../src/app/notification-log.js');
  const at = new Date('2026-12-06T10:00:00Z');
  assert.equal(entry({ title: 'Mention in\nABC-1' }, false, at), '2026-12-06T10:00:00.000Z shown: Mention in ABC-1\n');
  assert.match(entry({ title: 'x' }, true, at), / suppressed \(Linear window focused\): x/);
  assert.match(entry({ title: 'x', forcedPush: true }, true, at), / shown \[test\]: x/);
  assert.match(entry({ title: 'x', presentation: { notification: false } }, false, at), / no popup/);
  assert.match(entry({ title: 'x', isWorkbenchNotification: true }, true, at), / shown unless the agent workbench is open/);

  const dir = mkdtempSync(join(tmpdir(), 'linear-notes-'));
  try {
    const file = join(dir, 'logs', 'n.log');
    const line = `${'y'.repeat(1023)}\n`;
    for (let i = 0; i < 300; i++) append(file, line);
    const size = readFileSync(file).length;
    assert.ok(size < 300 * 1024 && size > 100 * 1024, String(size));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stageInstaller copies the installer and rechecks its SHA-512', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linear-stage-'));
  try {
    const source = join(dir, 'cache', 'Linear Setup 1.32.10.exe');
    mkdirSync(join(dir, 'cache'), { recursive: true });
    writeFileSync(source, 'installer-bytes');
    const sha512 = createHash('sha512').update('installer-bytes').digest('base64');
    const dest = join(dir, 'work', 'Linear Setup 1.32.10.exe');
    assert.equal(await stageInstaller({ source, dest, sha512 }), dest);
    assert.equal(readFileSync(dest, 'utf8'), 'installer-bytes');
    assert.equal(readFileSync(source, 'utf8'), 'installer-bytes');
    await assert.rejects(
      () => stageInstaller({ source, dest: join(dir, 'other', 'setup.exe'), sha512: 'not-the-digest' }),
      /failed SHA-512 verification/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
