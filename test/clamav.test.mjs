import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLAMAV_DB_MAX_AGE_MS,
  checkClamav,
  decideClamscan,
  decideDbUpdate,
  defaultClamavDb,
  freshclamConf,
  newestDailyMtime,
  parseClamscan,
} from '../scripts/lib/gate/clamav.mjs';

test('ClamAV database default follows XDG_CACHE_HOME', () => {
  assert.equal(defaultClamavDb({ XDG_CACHE_HOME: '/xdg' }, '/home/me'), '/xdg/linear-desktop-linux/clamav');
  assert.equal(defaultClamavDb({}, '/home/me'), '/home/me/.cache/linear-desktop-linux/clamav');
});

test('freshclam.conf keeps the update in the foreground and in this directory', () => {
  assert.equal(freshclamConf('/var/cache/clam'), 'DatabaseDirectory /var/cache/clam\nDatabaseMirror database.clamav.net\nForeground yes\n');
});

test('a failed freshclam can use a database younger than 48h', () => {
  const now = Date.parse('2026-12-15T12:00:00Z');
  assert.equal(decideDbUpdate({ freshclamOk: true, dailyMtimeMs: null, now }).status, 'pass');
  assert.equal(decideDbUpdate({ freshclamOk: false, dailyMtimeMs: now - (CLAMAV_DB_MAX_AGE_MS - 1), now }).status, 'warn');
  assert.equal(decideDbUpdate({ freshclamOk: false, dailyMtimeMs: now - CLAMAV_DB_MAX_AGE_MS, now }).status, 'fail');
  assert.equal(decideDbUpdate({ freshclamOk: false, dailyMtimeMs: null, now }).status, 'fail');
});

test('the newer of daily.cvd and daily.cld is the database age', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linear-clam-'));
  try {
    const cvd = join(dir, 'daily.cvd');
    const cld = join(dir, 'daily.cld');
    writeFileSync(cvd, 'old');
    writeFileSync(cld, 'new');
    const older = new Date('2026-12-01T00:00:00Z');
    const newer = new Date('2026-12-14T00:00:00Z');
    utimesSync(cvd, older, older);
    utimesSync(cld, newer, newer);
    const found = await newestDailyMtime(dir);
    assert.ok(Math.abs(found - newer.getTime()) < 2000);
    assert.ok(found > older.getTime());
    assert.equal(await newestDailyMtime(join(dir, 'missing')), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('clamscan: exit 0 is clean, infections and other exits fail', () => {
  const output = '/tmp/a.exe: Eicar-Test-Signature FOUND\n/tmp/b.dll: Win.Malware FOUND\nInfected files: 2\n';
  assert.deepEqual(parseClamscan(output), [
    { file: '/tmp/a.exe', signature: 'Eicar-Test-Signature' },
    { file: '/tmp/b.dll', signature: 'Win.Malware' },
  ]);
  assert.equal(decideClamscan({ exitCode: 0, output: 'OK\n' }).status, 'pass');
  const infected = decideClamscan({ exitCode: 1, output });
  assert.equal(infected.status, 'fail');
  assert.match(infected.summary, /\/tmp\/a.exe: Eicar-Test-Signature/);
  assert.equal(infected.infected.length, 2);
  // A FOUND line is a failure even when the exit status says clean.
  assert.equal(decideClamscan({ exitCode: 0, output }).status, 'fail');
  assert.match(decideClamscan({ exitCode: 2, output: 'ERROR' }).summary, /exit 2/);
});

test('a missing freshclam fails the check', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linear-clam-'));
  const missing = new Error('spawn freshclam ENOENT');
  missing.code = 'ENOENT';
  try {
    const result = await checkClamav({
      db: dir,
      targets: ['/installer'],
      capture: async () => {
        throw missing;
      },
    });
    assert.equal(result.status, 'fail');
    assert.equal(result.details.missingTool, 'freshclam');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a young database is a warning when freshclam cannot update, and an old one is not scanned', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linear-clam-'));
  const daily = join(dir, 'daily.cld');
  writeFileSync(daily, 'db');
  utimesSync(daily, new Date(), new Date());
  let scanned = false;
  try {
    const young = await checkClamav({
      db: dir,
      targets: ['/installer'],
      capture: async (cmd) => {
        if (cmd === 'freshclam') return { code: 11, stdout: '', stderr: 'mirror down' };
        scanned = true;
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(young.status, 'warn');
    assert.equal(scanned, true);
    assert.match(young.summary, /under 48h/);

    scanned = false;
    const stale = mkdtempSync(join(tmpdir(), 'linear-clam-'));
    try {
      const failed = await checkClamav({
        db: stale,
        targets: ['/installer'],
        capture: async (cmd) => {
          if (cmd === 'freshclam') return { code: 11, stdout: '', stderr: 'mirror down' };
          scanned = true;
          return { code: 0, stdout: '', stderr: '' };
        },
      });
      assert.equal(failed.status, 'fail');
      assert.equal(scanned, false);
      assert.match(failed.summary, /older than 48h/);
    } finally {
      rmSync(stale, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the scan raises the default size limits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linear-clam-'));
  let args;
  try {
    const result = await checkClamav({
      db: dir,
      targets: ['/installer.exe', '/staged'],
      capture: async (cmd, commandArgs) => {
        if (cmd === 'freshclam') return { code: 0, stdout: '', stderr: '' };
        args = commandArgs;
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(result.status, 'pass');
    assert.ok(args.includes('--max-filesize=1000M'));
    assert.ok(args.includes('--max-scansize=4000M'));
    assert.ok(args.includes('--infected'));
    assert.deepEqual(args.slice(-2), ['/installer.exe', '/staged']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
