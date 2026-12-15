// Runs the opt-in checks and keeps their results for the report. The baseline
// is held in memory until the build has swapped the staging directory into
// place; a failed check must not move the recorded "last good" inventory.

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { BuildError, log } from '../util.mjs';
import { checkAuthenticode } from './authenticode.mjs';
import { checkClamav, defaultClamavDb } from './clamav.mjs';
import { checkElectronEol } from './electron-eol.mjs';
import { baselineDocument, baselinePath, collectInventory, decideInventory, defaultStateDir, diffInventory } from './inventory.mjs';
import { checkVulns } from './vulns.mjs';

export { defaultClamavDb, baselinePath, defaultStateDir };

export const CHECK_IDS = ['authenticode', 'clamav', 'electron-eol', 'vulns', 'inventory'];

const RANK = { skipped: 0, pass: 1, warn: 2, review: 3, fail: 4 };

export function worseStatus(a, b) {
  return RANK[a] >= RANK[b] ? a : b;
}

export function isBlocking(result, { acceptReview = false } = {}) {
  if (result.status === 'fail') return true;
  if (result.status === 'review' && !acceptReview) return true;
  return false;
}

export function scanSummary(results) {
  const summary = {};
  for (const result of results) summary[result.id] = result.status;
  return summary;
}

export function formatScanLine(summary) {
  return Object.entries(summary)
    .map(([id, status]) => `${id}=${status}`)
    .join(' ');
}

export function reportFileName(version, arch, date) {
  const stamp = date.toISOString().replace(/[:.]/g, '-');
  return `linear-${version}-${arch}-${stamp}.json`;
}

function skipped(id) {
  return { id, status: 'skipped', summary: 'skipped (--skip-check)', details: { skipped: true } };
}

function isStringMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return Object.values(value).every((item) => typeof item === 'string');
}

// A missing file is a first run. null, a non-object, or a document without
// the inventory arrays and maps is a corrupt baseline and must not be
// replaced by treating this build as the first one.
export function validBaseline(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  if (!Array.isArray(value.files) || !Array.isArray(value.nativeBinaries) || !Array.isArray(value.hosts)) return false;
  return isStringMap(value.dependencies) && isStringMap(value.optionalDependencies);
}

async function writeAtomic(path, contents) {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(tmp, contents);
    await rename(tmp, path);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
}

function logResult(result) {
  const [first, ...rest] = result.summary.split('\n');
  log(`scan ${result.id}: ${result.status} — ${first}`);
  for (const line of rest) log(`  ${line}`);
}

export function createGate({
  cache,
  stateDir,
  arch,
  skip = new Set(),
  acceptReview = false,
  caBundle,
  clamavDb,
  electronPatch = 'exact',
  root,
  now = () => Date.now(),
  // Tests pass these instead of the real commands, endoflife.date and OSV.
  capture,
  fetchText,
  postJson,
} = {}) {
  const results = [];
  const generatedAt = new Date();
  let previous;
  let previousLoaded = false;
  let pendingBaseline = null;
  let clamavReady = false;
  const baselineFile = baselinePath(stateDir, arch);

  async function previousBaseline() {
    if (previousLoaded) return previous;
    previousLoaded = true;
    const path = baselineFile;
    try {
      previous = JSON.parse(await readFile(path, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw new BuildError(`Could not read the inventory baseline: ${error.message}`);
      previous = null;
      return previous;
    }
    if (!validBaseline(previous)) {
      throw new BuildError(`inventory baseline ${path} is not a baseline this build can trust`);
    }
    return previous;
  }

  function store(result) {
    const existing = results.find((item) => item.id === result.id);
    if (!existing) {
      results.push(result);
    } else if (result.id === 'clamav') {
      existing.status = worseStatus(existing.status, result.status);
      existing.summary = `${existing.summary}\n${result.summary}`;
      existing.details.scans.push(...(result.details.scans ?? []));
      if (result.details.database) existing.details.database = result.details.database;
    } else {
      throw new BuildError(`security gate ran ${result.id} twice`);
    }
    logResult(result);
    if (isBlocking(result, { acceptReview })) {
      throw new BuildError(`security gate (${result.id}): ${result.summary}`);
    }
    return existing ?? result;
  }

  return {
    results,
    async authenticode(installer) {
      if (skip.has('authenticode')) return store(skipped('authenticode'));
      const previousSerial = (await previousBaseline())?.authenticodeSerial;
      return store(await checkAuthenticode({ installer, caBundle, previousSerial, capture }));
    },
    async clamav(targets) {
      if (skip.has('clamav')) {
        if (results.some((item) => item.id === 'clamav')) return results.find((item) => item.id === 'clamav');
        return store(skipped('clamav'));
      }
      const result = await checkClamav({ db: clamavDb, targets, now, update: !clamavReady, capture });
      if (result.details.scans?.length) clamavReady = true;
      return store(result);
    },
    async electronEol(linearVersion) {
      if (skip.has('electron-eol')) {
        store(skipped('electron-eol'));
        return linearVersion;
      }
      const result = await checkElectronEol({ version: linearVersion, patch: electronPatch, fetchText });
      store(result);
      return result.details.electronVersion ?? linearVersion;
    },
    async inventory(tree, { linearVersion } = {}) {
      if (skip.has('inventory')) return store(skipped('inventory'));
      const prev = await previousBaseline();
      const current = await collectInventory(tree);
      const diff = diffInventory(current, prev);
      const serial = results.find((item) => item.id === 'authenticode')?.details?.serial ?? prev?.authenticodeSerial ?? null;
      pendingBaseline = baselineDocument({ arch, linearVersion, authenticodeSerial: serial, inventory: current });
      return store(decideInventory(diff, { acceptReview, baselineFile }));
    },
    async vulns({ electronVersion, nodePtyVersion } = {}) {
      if (skip.has('vulns')) return store(skipped('vulns'));
      const packages = [{ name: 'electron', version: electronVersion }];
      if (nodePtyVersion) packages.push({ name: 'node-pty', version: nodePtyVersion });
      return store(await checkVulns({ lockfile: join(root, 'pnpm-lock.yaml'), packages, capture, postJson }));
    },
    summary() {
      return scanSummary(results);
    },
    // Called only after the staging directory has been swapped into dist.
    async commitBaseline() {
      if (!pendingBaseline) return null;
      if (results.some((result) => result.status === 'skipped')) {
        log('inventory baseline was not recorded because a check was skipped');
        return null;
      }
      const path = baselineFile;
      await writeAtomic(path, `${JSON.stringify(pendingBaseline, null, 2)}\n`);
      return path;
    },
    async writeReport(info) {
      const name = reportFileName(info.linearVersion ?? 'unknown', arch, generatedAt);
      const path = join(cache, 'reports', name);
      const report = {
        generatedAt: generatedAt.toISOString(),
        linearVersion: info.linearVersion ?? null,
        arch,
        linearElectronVersion: info.linearElectronVersion ?? null,
        electronVersion: info.electronVersion ?? null,
        acceptReview,
        appImageSha256: info.appImageSha256 ?? null,
        tarballSha256: info.tarballSha256 ?? null,
        checks: results,
      };
      await writeAtomic(path, `${JSON.stringify(report, null, 2)}\n`);
      return path;
    },
  };
}
