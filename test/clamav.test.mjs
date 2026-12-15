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
  const output = '/tmp/a.exe: Eicar-Test-Signature FOUND\n/tmp/b.dll: Win.Malware FOUND\nScanned files: 2\nInfected files: 2\n';
  assert.deepEqual(parseClamscan(output).infected, [
    { file: '/tmp/a.exe', signature: 'Eicar-Test-Signature' },
    { file: '/tmp/b.dll', signature: 'Win.Malware' },
  ]);
  assert.equal(parseClamscan(output).scannedFiles, 2);
  const clean = decideClamscan({ exitCode: 0, output: 'Scanned files: 12\nInfected files: 0\n' });
  assert.equal(clean.status, 'pass');
  assert.match(clean.summary, /12 files/);
  const infected = decideClamscan({ exitCode: 1, output });
  assert.equal(infected.status, 'fail');
  assert.match(infected.summary, /\/tmp\/a.exe: Eicar-Test-Signature/);
  assert.equal(infected.infected.length, 2);
  // A FOUND line is a failure even when the exit status says clean.
  assert.equal(decideClamscan({ exitCode: 0, output }).status, 'fail');
  assert.match(decideClamscan({ exitCode: 2, output: 'ERROR\nScanned files: 1\nInfected files: 0\n' }).summary, /exit 2/);
  assert.match(decideClamscan({ exitCode: 0, output: 'OK\n' }).summary, /summary missing/);
  assert.match(decideClamscan({ exitCode: 0, output: 'Scanned files: 0\nInfected files: 0\n' }).summary, /scanned 0 files/);
  assert.match(decideClamscan({ exitCode: 0, output: 'Scanned files: 3\n' }).summary, /Infected files/);
  assert.match(
    decideClamscan({ exitCode: 0, output: 'Scanned files: 3\nInfected files: 2\n' }).summary,
    /contradictory/,
  );
  const limited = decideClamscan({
    exitCode: 2,
    output: '/big.exe: Heuristics.Limits.Exceeded.MaxFileSize FOUND\nScanned files: 1\n',
  });
  assert.equal(limited.status, 'fail');
  assert.equal(limited.limitsExceeded, true);
  assert.match(limited.summary, /Heuristics\.Limits\.Exceeded/);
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
        return { code: 0, stdout: 'Scanned files: 4\nInfected files: 0\n', stderr: '' };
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

test('each target is scanned on its own, with the raised limits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linear-clam-'));
  const calls = [];
  let active = 0;
  let maxActive = 0;
  const clean = { code: 0, stdout: 'Scanned files: 2\nInfected files: 0\n', stderr: '' };
  try {
    const result = await checkClamav({
      db: dir,
      targets: ['/unpatched', '/staged', '/app.AppImage'],
      capture: async (cmd, commandArgs) => {
        if (cmd === 'freshclam') return { code: 0, stdout: '', stderr: '' };
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => { setImmediate(resolve); });
        active -= 1;
        calls.push(commandArgs);
        return commandArgs.at(-1) === '/staged'
          ? { code: 0, stdout: 'Scanned files: 0\nInfected files: 0\n', stderr: '' }
          : clean;
      },
    });
    assert.equal(result.status, 'fail');
    assert.match(result.summary, /\/staged: clamscan scanned 0 files/);
    assert.equal(result.details.scans.length, 3);
    assert.deepEqual(result.details.scans.map((scan) => scan.target), ['/unpatched', '/staged', '/app.AppImage']);
    assert.equal(maxActive, 3);
    for (const args of calls) {
      assert.ok(args.includes('--max-filesize=1000M'));
      assert.ok(args.includes('--max-scansize=4000M'));
      assert.ok(args.includes('--max-scantime=1800000'));
      assert.ok(args.includes('--alert-exceeds-max=yes'));
      assert.equal(args.includes('--infected'), false);
      assert.equal(args.filter((arg) => arg.startsWith('/')).length, 1);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
