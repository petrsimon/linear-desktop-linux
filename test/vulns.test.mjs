import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkVulns, decideTrivy } from '../scripts/lib/gate/vulns.mjs';

const finding = {
  VulnerabilityID: 'CVE-2026-1',
  Severity: 'CRITICAL',
  PkgName: 'left-pad',
  InstalledVersion: '1.0.0',
  FixedVersion: '1.0.1',
};

test('trivy JSON is a failure when it lists a vulnerability, whatever the exit code', () => {
  const doc = { Results: [{ Target: 'pnpm-lock.yaml', Vulnerabilities: [finding] }] };
  const listed = decideTrivy({ stdout: JSON.stringify(doc), code: 0 });
  assert.equal(listed.status, 'fail');
  assert.match(listed.summary, /CVE-2026-1 \(CRITICAL\) left-pad@1.0.0, fixed in 1.0.1/);
  assert.equal(listed.details.vulnerabilities.length, 1);

  const older = decideTrivy({
    stdout: JSON.stringify([{ Target: 'vendor/node-pty', Vulnerabilities: [finding] }]),
    code: 0,
  });
  assert.equal(older.status, 'fail');
  assert.equal(older.details.vulnerabilities[0].target, 'vendor/node-pty');

  assert.equal(decideTrivy({ stdout: '{"Results":null}', code: 0 }).status, 'pass');
  assert.equal(decideTrivy({ stdout: '{"Results":[{"Target":"lock","Vulnerabilities":null}]}', code: 0 }).status, 'pass');
});

test('unusable trivy output fails closed', () => {
  assert.equal(decideTrivy({ stdout: '', code: 0 }).status, 'fail');
  assert.equal(decideTrivy({ stdout: 'warning: database', code: 0 }).status, 'fail');
  assert.equal(decideTrivy({ stdout: '{"Results":null}', code: 2 }).status, 'fail');
});

test('a missing trivy fails the check and the command scans every target', async () => {
  const missing = new Error('spawn trivy ENOENT');
  missing.code = 'ENOENT';
  const absent = await checkVulns({
    targets: ['/repo'],
    capture: async () => {
      throw missing;
    },
  });
  assert.equal(absent.status, 'fail');
  assert.match(absent.summary, /trivy/);

  let args;
  const clean = await checkVulns({
    targets: ['/repo', '/repo/vendor/node-pty-linux-x64'],
    capture: async (cmd, commandArgs) => {
      assert.equal(cmd, 'trivy');
      args = commandArgs;
      return { code: 0, stdout: '{"Results":null}\n', stderr: '' };
    },
  });
  assert.equal(clean.status, 'pass');
  assert.deepEqual(args.slice(0, 8), ['fs', '--quiet', '--scanners', 'vuln', '--severity', 'HIGH,CRITICAL', '--format', 'json']);
  assert.deepEqual(args.slice(8), ['/repo', '/repo/vendor/node-pty-linux-x64']);
});
