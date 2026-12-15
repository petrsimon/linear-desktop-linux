// trivy 0.77 rejects `trivy fs` with more than one target, and a directory of
// package.json files comes back as Results: null, which is not a scan. The
// lockfile is one target. Electron and the bundled node-pty are queried from
// OSV, because trivy does not see them in that lockfile result.

import { BuildError, capture as captureCommand, log } from '../util.mjs';
import { isEnoent, missingTool } from './tool.mjs';

const OSV_QUERY = 'https://api.osv.dev/v1/query';

export function parseTrivy(payload) {
  const results = Array.isArray(payload) ? payload : (payload?.Results ?? []);
  const found = [];
  for (const result of results) {
    for (const vuln of result?.Vulnerabilities ?? []) {
      found.push({
        target: result.Target ?? '',
        type: result.Type ?? '',
        id: String(vuln.VulnerabilityID ?? 'unknown'),
        severity: String(vuln.Severity ?? ''),
        pkg: String(vuln.PkgName ?? ''),
        installed: String(vuln.InstalledVersion ?? ''),
        fixed: vuln.FixedVersion ? String(vuln.FixedVersion) : '',
      });
    }
  }
  return found;
}

function lockfileResult(payload, lockfile) {
  const results = Array.isArray(payload) ? payload : payload?.Results;
  if (!Array.isArray(results)) return null;
  return results.find((result) => {
    if (result?.Type !== 'pnpm') return false;
    const target = String(result.Target ?? '');
    return target === lockfile || target === 'pnpm-lock.yaml' || target.endsWith('/pnpm-lock.yaml');
  }) ?? null;
}

function formatVuln(vuln) {
  const fixed = vuln.fixed ? `, fixed in ${vuln.fixed}` : '';
  return `${vuln.id} (${vuln.severity || 'unspecified'}) ${vuln.pkg}@${vuln.installed}${fixed} [${vuln.target}]`;
}

// `{}`, `null` and `Results: null` are not a scan of the lockfile. A pnpm
// result with no vulnerabilities is.
export function decideTrivy({ stdout, code, stderr = '', lockfile }) {
  if (!stdout.trim()) {
    const detail = stderr.trim();
    return {
      status: 'fail',
      summary: `trivy produced no report (exit ${code})${detail ? `: ${detail.slice(-400)}` : ''}`,
      details: { vulnerabilities: [], lockfileScanned: false },
    };
  }
  let payload;
  try {
    payload = JSON.parse(stdout);
  } catch (error) {
    return {
      status: 'fail',
      summary: `trivy did not return JSON (exit ${code}): ${error.message}`,
      details: { vulnerabilities: [], lockfileScanned: false },
    };
  }
  const scanned = lockfileResult(payload, lockfile);
  if (!scanned) {
    return {
      status: 'fail',
      summary: `trivy did not return a pnpm result for ${lockfile} (exit ${code})`,
      details: { vulnerabilities: [], lockfileScanned: false },
    };
  }
  const vulnerabilities = parseTrivy({ Results: [scanned] });
  if (!Array.isArray(scanned.Packages) || scanned.Packages.length < 1) {
    const listed = vulnerabilities.map(formatVuln).join('\n');
    return {
      status: 'fail',
      summary: [`trivy did not list packages for ${lockfile}`, listed].filter(Boolean).join('\n'),
      details: { vulnerabilities, lockfileScanned: true },
    };
  }
  if (vulnerabilities.length) {
    return {
      status: 'fail',
      summary: vulnerabilities.map(formatVuln).join('\n'),
      details: { vulnerabilities, lockfileScanned: true },
    };
  }
  if (code !== 0) {
    return {
      status: 'fail',
      summary: `trivy failed (exit ${code}) and reported no vulnerabilities`,
      details: { vulnerabilities: [], lockfileScanned: true },
    };
  }
  return {
    status: 'pass',
    summary: 'no high or critical vulnerabilities in pnpm-lock.yaml',
    details: { vulnerabilities: [], lockfileScanned: true },
  };
}

function cvssLabel(score) {
  if (score >= 9) return 'CRITICAL';
  if (score >= 7) return 'HIGH';
  if (score >= 4) return 'MEDIUM';
  return 'LOW';
}

function severityOf(vuln) {
  const named = vuln.database_specific?.severity;
  if (typeof named === 'string' && named.trim()) return named.trim().toUpperCase();
  const cvssScore = vuln.database_specific?.cvss?.score;
  if (typeof cvssScore === 'number') return cvssLabel(cvssScore);
  for (const item of vuln.severity ?? []) {
    const score = item?.score;
    if (typeof score === 'number') return cvssLabel(score);
    if (typeof score !== 'string') continue;
    if (/^(LOW|MODERATE|MEDIUM|HIGH|CRITICAL)$/i.test(score)) return score.toUpperCase();
    if (/^\d+(?:\.\d+)?$/.test(score)) return cvssLabel(Number(score));
  }
  return '';
}

export function fixedVersionOf(vuln) {
  for (const affected of vuln.affected ?? []) {
    for (const range of affected.ranges ?? []) {
      for (const event of range.events ?? []) {
        if (event?.fixed) return String(event.fixed);
      }
    }
  }
  return '';
}

export function classifyOsvVuln(vuln) {
  if (!vuln || typeof vuln !== 'object' || Array.isArray(vuln)) {
    throw new BuildError('OSV returned an unexpected document');
  }
  const fixed = fixedVersionOf(vuln);
  const severity = severityOf(vuln);
  const high = severity === 'HIGH' || severity === 'CRITICAL';
  // No readable severity and no fixed version is not a warning: the advisory
  // matches the shipped version and we cannot tell how bad it is.
  const action = fixed || high || !severity ? 'fail' : 'warn';
  return {
    id: String(vuln.id ?? 'unknown'),
    severity,
    fixed,
    action,
  };
}

export function parseOsv(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new BuildError('OSV returned an unexpected document');
  }
  if (payload.vulns == null) return [];
  if (!Array.isArray(payload.vulns)) throw new BuildError('OSV returned an unexpected document');
  return payload.vulns.map(classifyOsvVuln);
}

function formatOsv(name, version, vuln) {
  const severity = vuln.severity ? ` (${vuln.severity})` : '';
  const fixed = vuln.fixed ? `, fixed in ${vuln.fixed}` : '';
  return `${vuln.id}${severity} ${name}@${version}${fixed}`;
}

export function decideOsv(advisories) {
  const lines = [];
  let status = 'pass';
  for (const advisory of advisories) {
    for (const vuln of advisory.vulns) {
      if (vuln.action === 'fail') status = 'fail';
      else if (status !== 'fail') status = 'warn';
      lines.push(formatOsv(advisory.name, advisory.version, vuln));
    }
  }
  return {
    status,
    summary: lines.length ? lines.join('\n') : 'OSV reports no vulnerabilities',
    advisories,
  };
}

async function postJsonDefault(url, body) {
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'linear-desktop-linux' },
      body: JSON.stringify(body),
    });
  } catch (error) {
    throw new BuildError(error.message);
  }
  if (!response.ok) throw new BuildError(`HTTP ${response.status}`);
  try {
    return JSON.parse(await response.text());
  } catch (error) {
    throw new BuildError(error.message);
  }
}

function worse(a, b) {
  const rank = { pass: 1, warn: 2, fail: 3 };
  return rank[a] >= rank[b] ? a : b;
}

export async function checkVulns({ lockfile, packages = [], capture = captureCommand, postJson = postJsonDefault }) {
  const electron = packages.find((pkg) => pkg.name === 'electron' && pkg.version);
  if (!electron) {
    return {
      id: 'vulns',
      status: 'fail',
      summary: 'Electron version was not available to query',
      details: { vulnerabilities: [], advisories: [] },
    };
  }

  log(`scanning ${lockfile} for vulnerabilities`);
  let trivy;
  try {
    const result = await capture('trivy', [
      'fs',
      '--quiet',
      '--scanners',
      'vuln',
      '--severity',
      'HIGH,CRITICAL',
      '--format',
      'json',
      '--list-all-pkgs',
      lockfile,
    ]);
    trivy = decideTrivy({ stdout: result.stdout, code: result.code, stderr: result.stderr, lockfile });
  } catch (error) {
    if (isEnoent(error)) return missingTool('vulns', 'trivy');
    throw error;
  }

  const advisories = [];
  for (const pkg of packages) {
    if (!pkg.version) continue;
    log(`querying OSV for ${pkg.name}@${pkg.version}`);
    try {
      const payload = await postJson(OSV_QUERY, {
        package: { name: pkg.name, ecosystem: 'npm' },
        version: pkg.version,
      });
      advisories.push({ name: pkg.name, version: pkg.version, vulns: parseOsv(payload) });
    } catch (error) {
      return {
        id: 'vulns',
        status: 'fail',
        summary: `could not query OSV for ${pkg.name}@${pkg.version}: ${error.message}`,
        details: { ...trivy.details, advisories },
      };
    }
  }
  const osv = decideOsv(advisories);
  const status = worse(trivy.status, osv.status);
  const summary = [trivy.summary, osv.status === 'pass' ? null : osv.summary].filter(Boolean).join('\n');
  return {
    id: 'vulns',
    status,
    summary,
    details: { ...trivy.details, advisories, targets: [lockfile] },
  };
}
