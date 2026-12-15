// ClamAV on the installer and, later, on the unpacked app plus the staged
// build. freshclam's own database lives in the cache so the build does not
// need root. The scan limits are not optional: the defaults stopped a real
// run after 107 MiB, and the default 120s scan time aborted the installer.
// Each target is its own clamscan, so one empty directory cannot hide behind
// a neighbour that did get scanned. The late targets run together, up to
// three at a time; a full tree took about twelve minutes single-threaded.

import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { mkdir, writeFile } from 'node:fs/promises';
import { capture as captureCommand, log } from '../util.mjs';
import { isEnoent, missingTool } from './tool.mjs';

export const CLAMAV_DB_MAX_AGE_MS = 48 * 60 * 60 * 1000;
export const CLAMSCAN_CONCURRENCY = 3;

export function defaultClamavDb(env = process.env, home = homedir()) {
  const base = env.XDG_CACHE_HOME || join(home, '.cache');
  return join(base, 'linear-desktop-linux', 'clamav');
}

// Foreground: without it freshclam double-forks and the scan would start
// before the update finishes. DatabaseDirectory makes a non-root run use
// this cache instead of /var/lib/clamav.
export function freshclamConf(db) {
  return `DatabaseDirectory ${db}\nDatabaseMirror database.clamav.net\nForeground yes\n`;
}

export function decideDbUpdate({ freshclamOk, dailyMtimeMs, now }) {
  if (freshclamOk) return { status: 'pass', summary: 'ClamAV database updated' };
  const fresh = dailyMtimeMs != null && now - dailyMtimeMs < CLAMAV_DB_MAX_AGE_MS;
  if (fresh) {
    return {
      status: 'warn',
      summary: `freshclam failed; using the database from ${new Date(dailyMtimeMs).toISOString()} (under 48h)`,
    };
  }
  return { status: 'fail', summary: 'freshclam failed and the ClamAV database is missing or older than 48h' };
}

export async function newestDailyMtime(db) {
  let best = null;
  for (const name of ['daily.cvd', 'daily.cld']) {
    const info = await stat(join(db, name)).catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
    if (info && (best == null || info.mtimeMs > best)) best = info.mtimeMs;
  }
  return best;
}

export function parseClamscan(output) {
  const infected = [];
  let scannedFiles = null;
  let infectedFiles = null;
  let limitsExceeded = false;
  let contradictory = false;
  for (const line of output.split('\n')) {
    if (line.includes('Heuristics.Limits.Exceeded')) limitsExceeded = true;
    const match = /^(.*): (.*) FOUND\s*$/.exec(line);
    if (match) infected.push({ file: match[1], signature: match[2] });
    const scanned = /^Scanned files:\s*(\d+)\s*$/.exec(line.trim());
    if (scanned) {
      const value = Number(scanned[1]);
      if (scannedFiles != null && scannedFiles !== value) contradictory = true;
      scannedFiles = value;
    }
    const infectedCount = /^Infected files:\s*(\d+)\s*$/.exec(line.trim());
    if (infectedCount) {
      const value = Number(infectedCount[1]);
      if (infectedFiles != null && infectedFiles !== value) contradictory = true;
      infectedFiles = value;
    }
  }
  if (infectedFiles != null && infectedFiles !== infected.length) contradictory = true;
  return { infected, scannedFiles, infectedFiles, limitsExceeded, contradictory };
}

export function decideClamscan({ exitCode, output }) {
  const parsed = parseClamscan(output);
  const { infected, scannedFiles, infectedFiles, limitsExceeded, contradictory } = parsed;
  const listed = infected.map((item) => `${item.file}: ${item.signature}`).join('\n');
  const details = { infected, scannedFiles, infectedFiles, limitsExceeded, contradictory };
  if (limitsExceeded) {
    return {
      status: 'fail',
      summary: ['ClamAV hit a scan limit (Heuristics.Limits.Exceeded)', listed].filter(Boolean).join('\n'),
      ...details,
    };
  }
  if (scannedFiles == null) {
    return { status: 'fail', summary: 'clamscan summary missing (no Scanned files count)', ...details };
  }
  if (scannedFiles < 1) {
    return { status: 'fail', summary: 'clamscan scanned 0 files', ...details };
  }
  if (infectedFiles == null) {
    return { status: 'fail', summary: 'clamscan summary missing (no Infected files count)', ...details };
  }
  // Exit 0 with a positive infection count, or a count that does not match
  // the FOUND lines, means the summary cannot be trusted.
  if (contradictory || (exitCode === 0 && infectedFiles > 0)) {
    return {
      status: 'fail',
      summary: `clamscan summary is contradictory (exit ${exitCode}, Infected files: ${infectedFiles}, FOUND lines: ${infected.length})`,
      ...details,
    };
  }
  if (exitCode === 0 && infected.length === 0) {
    return { status: 'pass', summary: `no infections (${scannedFiles} files)`, ...details };
  }
  if (exitCode === 1 || infected.length > 0) {
    return {
      status: 'fail',
      summary: listed || 'clamscan reported an infection but named no file',
      ...details,
    };
  }
  return { status: 'fail', summary: `clamscan failed (exit ${exitCode})`, ...details };
}

function tail(text) {
  const trimmed = text.trim();
  if (!trimmed) return '';
  return trimmed.length <= 400 ? trimmed : trimmed.slice(-400);
}

async function updateDatabase({ db, now, capture }) {
  await mkdir(db, { recursive: true });
  const conf = join(db, 'freshclam.conf');
  await writeFile(conf, freshclamConf(db));
  log(`updating the ClamAV database in ${db}`);
  let result;
  try {
    result = await capture('freshclam', [`--config-file=${conf}`]);
  } catch (error) {
    if (isEnoent(error)) return { missing: 'freshclam' };
    throw error;
  }
  if (result.code === 0) return { status: 'pass', summary: 'ClamAV database updated', details: { freshclam: 0 } };
  const dailyMtimeMs = await newestDailyMtime(db);
  const decision = decideDbUpdate({ freshclamOk: false, dailyMtimeMs, now: now() });
  const reason = tail(result.stderr || result.stdout);
  return {
    status: decision.status,
    summary: reason ? `${decision.summary}\n${reason}` : decision.summary,
    details: { freshclam: result.code, dailyMtime: dailyMtimeMs == null ? null : new Date(dailyMtimeMs).toISOString() },
  };
}

export async function checkClamav({ db, targets, now = () => Date.now(), update = true, capture = captureCommand }) {
  let database;
  if (update) {
    const updated = await updateDatabase({ db, now, capture });
    if (updated.missing) return missingTool('clamav', updated.missing);
    database = updated;
    if (updated.status === 'fail') {
      return { id: 'clamav', status: 'fail', summary: updated.summary, details: { database: updated.details, scans: [] } };
    }
  }

  const args = [
    `--database=${db}`,
    '-r',
    '--alert-exceeds-max=yes',
    '--max-filesize=1000M',
    '--max-scansize=4000M',
    '--max-scantime=1800000',
  ];
  let scans;
  try {
    scans = await mapLimit(targets, CLAMSCAN_CONCURRENCY, async (target) => {
      log(`clamav: scanning ${target}`);
      const result = await capture('clamscan', [...args, target]);
      const decision = decideClamscan({ exitCode: result.code, output: `${result.stdout}\n${result.stderr}` });
      return {
        target,
        exitCode: result.code,
        status: decision.status,
        summary: decision.summary,
        infected: decision.infected,
        scannedFiles: decision.scannedFiles,
        infectedFiles: decision.infectedFiles,
        limitsExceeded: decision.limitsExceeded,
      };
    });
  } catch (error) {
    if (isEnoent(error)) return missingTool('clamav', 'clamscan');
    throw error;
  }
  let status = database ? database.status : 'pass';
  for (const scan of scans) status = worse(status, scan.status);
  const summary = [database?.summary, ...scans.map((scan) => `${scan.target}: ${scan.summary}`)].filter(Boolean).join('\n');
  return {
    id: 'clamav',
    status,
    summary,
    details: {
      ...(database ? { database: database.details } : {}),
      scans,
    },
  };
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  async function worker() {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await fn(items[index]);
    }
  }
  const workers = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

function worse(a, b) {
  const rank = { pass: 1, warn: 2, fail: 3 };
  return rank[a] >= rank[b] ? a : b;
}
