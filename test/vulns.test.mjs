import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkVulns, classifyOsvVuln, decideOsv, decideTrivy, parseOsv } from '../scripts/lib/gate/vulns.mjs';

const finding = {
  VulnerabilityID: 'CVE-2026-1',
  Severity: 'CRITICAL',
  PkgName: 'left-pad',
  InstalledVersion: '1.0.0',
  FixedVersion: '1.0.1',
};

const lockfile = '/repo/pnpm-lock.yaml';
const pnpm = (vulns = null, packages = [{ Name: 'left-pad', Version: '1.0.0' }]) => JSON.stringify({
  Results: [{ Target: 'pnpm-lock.yaml', Type: 'pnpm', Vulnerabilities: vulns, Packages: packages }],
});

test('trivy fails on a vulnerability and on a report that did not scan the lockfile', () => {
  const listed = decideTrivy({ stdout: pnpm([finding]), code: 0, lockfile });
  assert.equal(listed.status, 'fail');
  assert.match(listed.summary, /CVE-2026-1 \(CRITICAL\) left-pad@1.0.0, fixed in 1.0.1/);
  assert.equal(listed.details.lockfileScanned, true);

  assert.equal(decideTrivy({ stdout: '{"Results":null}', code: 0, lockfile }).status, 'fail');
  assert.equal(decideTrivy({ stdout: '{}', code: 0, lockfile }).status, 'fail');
  assert.equal(decideTrivy({ stdout: 'null', code: 0, lockfile }).status, 'fail');
  assert.equal(decideTrivy({
    stdout: '{"Results":[{"Target":"pnpm-lock.yaml","Vulnerabilities":null}]}',
    code: 0,
    lockfile,
  }).status, 'fail');
  assert.equal(decideTrivy({ stdout: pnpm(), code: 0, lockfile }).status, 'pass');
  assert.match(decideTrivy({ stdout: pnpm(null, []), code: 0, lockfile }).summary, /did not list packages/);
  assert.match(decideTrivy({
    stdout: '{"Results":[{"Target":"pnpm-lock.yaml","Type":"pnpm","Vulnerabilities":null}]}',
    code: 0,
    lockfile,
  }).summary, /did not list packages/);
});

test('unusable trivy output fails closed', () => {
  assert.equal(decideTrivy({ stdout: '', code: 0, lockfile }).status, 'fail');
  assert.equal(decideTrivy({ stdout: 'warning: database', code: 0, lockfile }).status, 'fail');
  assert.equal(decideTrivy({ stdout: pnpm(), code: 2, lockfile }).status, 'fail');
});

test('OSV fails a fixed or high advisory and warns on the rest', () => {
  const fixed = classifyOsvVuln({
    id: 'GHSA-fixed',
    database_specific: { severity: 'LOW' },
    affected: [{ ranges: [{ events: [{ introduced: '0' }, { fixed: '1.2.0' }] }] }],
  });
  assert.equal(fixed.action, 'fail');
  assert.equal(fixed.fixed, '1.2.0');

  const high = classifyOsvVuln({
    id: 'GHSA-high',
    severity: [{ type: 'CVSS_V3', score: '9.8' }],
  });
  assert.equal(high.action, 'fail');
  assert.equal(high.severity, 'CRITICAL');

  const named = classifyOsvVuln({ id: 'GHSA-named', database_specific: { severity: 'HIGH' } });
  assert.equal(named.action, 'fail');

  const low = classifyOsvVuln({ id: 'GHSA-low', database_specific: { severity: 'LOW' } });
  assert.equal(low.action, 'warn');

  const unknown = classifyOsvVuln({ id: 'GHSA-unknown' });
  assert.equal(unknown.action, 'fail');
  assert.equal(unknown.severity, '');

  assert.deepEqual(parseOsv({}), []);
  assert.throws(() => parseOsv(null));
  assert.throws(() => parseOsv({ vulns: {} }));
  assert.throws(() => parseOsv({ vulns: [null] }));
  assert.throws(() => parseOsv({ vulns: ['nope'] }));

  const warned = decideOsv([{ name: 'electron', version: '35.7.5', vulns: [low] }]);
  assert.equal(warned.status, 'warn');
  assert.match(warned.summary, /GHSA-low \(LOW\) electron@35.7.5/);

  const failed = decideOsv([{ name: 'node-pty', version: '1.1.0', vulns: [low, fixed] }]);
  assert.equal(failed.status, 'fail');
});

test('the scan is one lockfile target plus one OSV query per shipped package', async () => {
  const missing = new Error('spawn trivy ENOENT');
  missing.code = 'ENOENT';
  const absent = await checkVulns({
    lockfile,
    packages: [{ name: 'electron', version: '35.7.5' }],
    capture: async () => {
      throw missing;
    },
  });
  assert.equal(absent.status, 'fail');
  assert.match(absent.summary, /trivy/);

  const queries = [];
  let args;
  const clean = await checkVulns({
    lockfile,
    packages: [
      { name: 'electron', version: '35.7.5' },
      { name: 'node-pty', version: '1.1.0' },
    ],
    capture: async (cmd, commandArgs) => {
      assert.equal(cmd, 'trivy');
      args = commandArgs;
      return { code: 0, stdout: `${pnpm()}\n`, stderr: '' };
    },
    postJson: async (url, body) => {
      queries.push({ url, body });
      return {};
    },
  });
  assert.equal(clean.status, 'pass');
  assert.deepEqual(args, [
    'fs', '--quiet', '--scanners', 'vuln', '--severity', 'HIGH,CRITICAL', '--format', 'json', '--list-all-pkgs', lockfile,
  ]);
  assert.deepEqual(queries.map((query) => query.body.package.name), ['electron', 'node-pty']);
  assert.equal(queries[0].body.version, '35.7.5');
  assert.equal(queries[0].url, 'https://api.osv.dev/v1/query');

  const noElectron = await checkVulns({ lockfile, packages: [], capture: async () => ({ code: 0, stdout: pnpm(), stderr: '' }) });
  assert.equal(noElectron.status, 'fail');
  assert.match(noElectron.summary, /Electron version was not available/);

  const offline = await checkVulns({
    lockfile,
    packages: [{ name: 'electron', version: '35.7.5' }],
    capture: async () => ({ code: 0, stdout: pnpm(), stderr: '' }),
    postJson: async () => {
      throw new Error('network down');
    },
  });
  assert.equal(offline.status, 'fail');
  assert.match(offline.summary, /could not query OSV/);

  const advisory = await checkVulns({
    lockfile,
    packages: [{ name: 'electron', version: '35.7.5' }],
    capture: async () => ({ code: 0, stdout: pnpm(), stderr: '' }),
    postJson: async () => ({ vulns: [{ id: 'GHSA-low', database_specific: { severity: 'MODERATE' } }] }),
  });
  assert.equal(advisory.status, 'warn');
  assert.match(advisory.summary, /GHSA-low/);

  const unnamed = await checkVulns({
    lockfile,
    packages: [{ name: 'electron', version: '35.7.5' }],
    capture: async () => ({ code: 0, stdout: pnpm(), stderr: '' }),
    postJson: async () => ({ vulns: [{ id: 'GHSA-unknown' }] }),
  });
  assert.equal(unnamed.status, 'fail');
  assert.match(unnamed.summary, /GHSA-unknown/);

  const malformed = await checkVulns({
    lockfile,
    packages: [{ name: 'electron', version: '35.7.5' }],
    capture: async () => ({ code: 0, stdout: pnpm(), stderr: '' }),
    postJson: async () => ({ vulns: [null] }),
  });
  assert.equal(malformed.status, 'fail');
  assert.match(malformed.summary, /could not query OSV/);
});
