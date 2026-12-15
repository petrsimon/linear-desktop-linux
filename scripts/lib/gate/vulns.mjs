// trivy reads pnpm-lock.yaml from the repo root. vendor/ is gitignored, so a
// scan of the root can miss the node-pty we actually ship; that directory is
// a separate target when the build bundles it. Exit status is not enough:
// trivy exits 0 when it finds vulnerabilities unless told otherwise.

import { capture as captureCommand, log } from '../util.mjs';
import { isEnoent, missingTool } from './tool.mjs';

export function parseTrivy(payload) {
  const results = Array.isArray(payload) ? payload : (payload?.Results ?? []);
  const found = [];
  for (const result of results) {
    for (const vuln of result?.Vulnerabilities ?? []) {
      found.push({
        target: result.Target ?? '',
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

function formatVuln(vuln) {
  const fixed = vuln.fixed ? `, fixed in ${vuln.fixed}` : '';
  return `${vuln.id} (${vuln.severity}) ${vuln.pkg}@${vuln.installed}${fixed} [${vuln.target}]`;
}

export function decideTrivy({ stdout, code, stderr = '' }) {
  if (!stdout.trim()) {
    const detail = stderr.trim();
    return {
      status: 'fail',
      summary: `trivy produced no report (exit ${code})${detail ? `: ${detail.slice(-400)}` : ''}`,
      details: { vulnerabilities: [] },
    };
  }
  let payload;
  try {
    payload = JSON.parse(stdout);
  } catch (error) {
    return {
      status: 'fail',
      summary: `trivy did not return JSON (exit ${code}): ${error.message}`,
      details: { vulnerabilities: [] },
    };
  }
  const vulnerabilities = parseTrivy(payload);
  if (vulnerabilities.length) {
    return { status: 'fail', summary: vulnerabilities.map(formatVuln).join('\n'), details: { vulnerabilities } };
  }
  if (code !== 0) {
    return {
      status: 'fail',
      summary: `trivy failed (exit ${code}) and reported no vulnerabilities`,
      details: { vulnerabilities: [] },
    };
  }
  return { status: 'pass', summary: 'no high or critical vulnerabilities', details: { vulnerabilities } };
}

export async function checkVulns({ targets, capture = captureCommand }) {
  log(`scanning for vulnerabilities: ${targets.join(', ')}`);
  let result;
  try {
    result = await capture('trivy', [
      'fs',
      '--quiet',
      '--scanners',
      'vuln',
      '--severity',
      'HIGH,CRITICAL',
      '--format',
      'json',
      ...targets,
    ]);
  } catch (error) {
    if (isEnoent(error)) return missingTool('vulns', 'trivy');
    throw error;
  }
  const decision = decideTrivy({ stdout: result.stdout, code: result.code, stderr: result.stderr });
  return { id: 'vulns', ...decision, details: { ...decision.details, targets } };
}
