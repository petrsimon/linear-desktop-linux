// ClamAV on the installer and, later, on the unpacked app plus the staged
// build. freshclam's own database lives in the cache so the build does not
// need root. The scan limits are not optional: ClamAV's defaults stopped a
// real run after 107 MiB of a 621 MiB tree.

import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { mkdir, writeFile } from 'node:fs/promises';
import { capture as captureCommand, log } from '../util.mjs';
import { isEnoent, missingTool } from './tool.mjs';

export const CLAMAV_DB_MAX_AGE_MS = 48 * 60 * 60 * 1000;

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
  let limitsExceeded = false;
  for (const line of output.split('\n')) {
    if (line.includes('Heuristics.Limits.Exceeded')) limitsExceeded = true;
    const match = /^(.*): (.*) FOUND\s*$/.exec(line);
    if (match) infected.push({ file: match[1], signature: match[2] });
    const scanned = /^Scanned files:\s*(\d+)\s*$/.exec(line.trim());
    if (scanned) scannedFiles = Number(scanned[1]);
  }
  return { infected, scannedFiles, limitsExceeded };
}

export function decideClamscan({ exitCode, output }) {
  const { infected, scannedFiles, limitsExceeded } = parseClamscan(output);
  const listed = infected.map((item) => `${item.file}: ${item.signature}`).join('\n');
  const details = { infected, scannedFiles, limitsExceeded };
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
  if (scannedFiles === 0) {
    return { status: 'fail', summary: 'clamscan scanned 0 files', ...details };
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

  log(`clamav: scanning ${targets.join(', ')}`);
  let result;
  try {
    result = await capture('clamscan', [
      `--database=${db}`,
      '-r',
      '--alert-exceeds-max=yes',
      '--max-filesize=1000M',
      '--max-scansize=4000M',
      ...targets,
    ]);
  } catch (error) {
    if (isEnoent(error)) return missingTool('clamav', 'clamscan');
    throw error;
  }
  const decision = decideClamscan({ exitCode: result.code, output: `${result.stdout}\n${result.stderr}` });
  const status = database ? worse(database.status, decision.status) : decision.status;
  const summary = [database?.summary, decision.summary].filter(Boolean).join('\n');
  return {
    id: 'clamav',
    status,
    summary,
    details: {
      ...(database ? { database: database.details } : {}),
      scans: [{ targets, exitCode: result.code, infected: decision.infected }],
    },
  };
}

function worse(a, b) {
  const rank = { pass: 1, warn: 2, fail: 3 };
  return rank[a] >= rank[b] ? a : b;
}
