import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createGate, formatScanLine, isBlocking, reportFileName } from '../scripts/lib/gate/index.mjs';
import { baselinePath } from '../scripts/lib/gate/inventory.mjs';

const exec = promisify(execFile);
const ossl = readFileSync(new URL('./fixtures/osslsigncode-linear-1.32.10.txt', import.meta.url), 'utf8');
const root = join(dirname(fileURLToPath(import.meta.url)), '..');

async function rejectsCli(args, pattern) {
  await assert.rejects(
    () => exec(process.execPath, ['scripts/build.mjs', ...args], { cwd: root }),
    (error) => {
      assert.match(String(error.stderr), pattern);
      return true;
    },
  );
}

test('a review blocks unless it was accepted; other statuses do not', () => {
  assert.equal(isBlocking({ status: 'fail' }, { acceptReview: true }), true);
  assert.equal(isBlocking({ status: 'review' }, { acceptReview: false }), true);
  assert.equal(isBlocking({ status: 'review' }, { acceptReview: true }), false);
  assert.equal(isBlocking({ status: 'warn' }, {}), false);
  assert.equal(isBlocking({ status: 'pass' }, {}), false);
  assert.equal(isBlocking({ status: 'skipped' }, {}), false);
});

test('report names are safe as filenames', () => {
  const name = reportFileName('1.32.10', 'x64', new Date('2026-12-15T07:50:12.123Z'));
  assert.equal(name, 'linear-1.32.10-x64-2026-12-15T07-50-12-123Z.json');
  assert.equal(formatScanLine({ authenticode: 'pass', clamav: 'warn' }), 'authenticode=pass clamav=warn');
});

function writeTree(dir, host = 'https://api.linear.app/x') {
  mkdirSync(join(dir, 'out', 'main'), { recursive: true });
  mkdirSync(join(dir, 'out', 'preload'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ dependencies: { left: '1.0.0' }, optionalDependencies: {} }));
  writeFileSync(join(dir, 'out', 'main', 'index.js'), `fetch("${host}")\n`);
  writeFileSync(join(dir, 'out', 'preload', 'index.js'), 'fetch("https://linear.app/")\n');
  writeFileSync(join(dir, 'pty.node'), 'native');
}

function fakeTools({ clamscan } = {}) {
  const calls = [];
  let scans = 0;
  const capture = async (cmd) => {
    calls.push(cmd);
    if (cmd === 'osslsigncode') return { code: 0, stdout: ossl, stderr: '' };
    if (cmd === 'freshclam') return { code: 0, stdout: '', stderr: '' };
    if (cmd === 'clamscan') {
      scans += 1;
      return clamscan ? clamscan(scans) : { code: 0, stdout: 'Scanned files: 3\nInfected files: 0\n', stderr: '' };
    }
    if (cmd === 'trivy') {
      return {
        code: 0,
        stdout: '{"Results":[{"Target":"pnpm-lock.yaml","Type":"pnpm","Packages":[{"Name":"left-pad"}],"Vulnerabilities":null}]}',
        stderr: '',
      };
    }
    throw new Error(cmd);
  };
  return { calls, capture };
}

test('a clean gate keeps the signer serial and writes the baseline only after commit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linear-gate-'));
  const tree = join(dir, 'tree');
  writeTree(tree);
  writeFileSync(join(dir, 'ca.crt'), 'ca');
  const { calls, capture } = fakeTools();
  try {
    const gate = createGate({
      cache: dir, stateDir: dir,
      arch: 'x64',
      caBundle: join(dir, 'ca.crt'),
      clamavDb: join(dir, 'clam'),
      electronPatch: 'latest',
      root: dir,
      capture,
      fetchText: async () => JSON.stringify({ result: { name: '35', isEol: false, eolFrom: null, latest: { name: '35.0.1' } } }),
      postJson: async () => ({}),
    });
    await gate.authenticode(join(dir, 'setup.exe'));
    await gate.clamav([join(dir, 'setup.exe')]);
    await gate.clamav([tree]);
    assert.equal(await gate.electronEol('35.0.0'), '35.0.1');
    await gate.inventory(tree, { linearVersion: '1.32.10' });
    await gate.vulns({ electronVersion: '35.0.1', nodePtyVersion: '1.1.0' });
    assert.deepEqual(gate.summary(), {
      authenticode: 'pass',
      clamav: 'pass',
      'electron-eol': 'warn',
      inventory: 'warn',
      vulns: 'pass',
    });
    assert.equal(calls.filter((cmd) => cmd === 'freshclam').length, 1);
    assert.equal(calls.filter((cmd) => cmd === 'clamscan').length, 2);
    assert.equal(gate.results.find((result) => result.id === 'clamav').details.scans.length, 2);

    const path = baselinePath(dir, 'x64');
    assert.equal(existsSync(path), false);
    assert.equal(await gate.commitBaseline(), path);
    const doc = JSON.parse(readFileSync(path, 'utf8'));
    assert.equal(doc.authenticodeSerial, '4A89DD54872F3E835FD75D25');
    assert.deepEqual(doc.hosts, ['api.linear.app', 'linear.app']);
    assert.deepEqual(doc.nativeBinaries, ['pty.node']);

    const appImageSha256 = 'ab'.repeat(32);
    const report = await gate.writeReport({
      linearVersion: '1.32.10',
      linearElectronVersion: '35.0.0',
      electronVersion: '35.0.1',
      appImageSha256,
    });
    assert.match(report, /linear-1\.32\.10-x64-/);
    const written = JSON.parse(readFileSync(report, 'utf8'));
    assert.equal(written.checks.length, 5);
    assert.equal(written.appImageSha256, appImageSha256);
    assert.equal(written.tarballSha256, null);
    assert.equal(existsSync(`${path}.${process.pid}.tmp`), false);
    assert.equal(existsSync(`${report}.${process.pid}.tmp`), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a new host fails the gate and leaves the previous baseline in place', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linear-gate-'));
  const tree = join(dir, 'tree');
  writeTree(tree);
  try {
    const first = createGate({ cache: dir, stateDir: dir, arch: 'x64', root: dir });
    await first.inventory(tree, { linearVersion: '1.0.0' });
    await first.commitBaseline();

    writeTree(tree, 'https://evil.example/x');
    const second = createGate({ cache: dir, stateDir: dir, arch: 'x64', root: dir, skip: new Set(['authenticode', 'clamav', 'electron-eol', 'vulns']) });
    await assert.rejects(() => second.inventory(tree, { linearVersion: '1.0.1' }), /new host evil.example/);
    const doc = JSON.parse(readFileSync(baselinePath(dir, 'x64'), 'utf8'));
    assert.deepEqual(doc.hosts, ['api.linear.app', 'linear.app']);
    assert.equal(doc.linearVersion, '1.0.0');

    const accepted = createGate({
      cache: dir, stateDir: dir,
      arch: 'x64',
      root: dir,
      acceptReview: true,
      skip: new Set(['authenticode', 'clamav', 'electron-eol', 'vulns']),
    });
    await accepted.authenticode('setup.exe');
    await accepted.clamav(['setup.exe']);
    await accepted.electronEol('35.0.0');
    await accepted.vulns({});
    await accepted.inventory(tree, { linearVersion: '1.0.1' });
    assert.equal(accepted.summary().inventory, 'review');
    assert.equal(await accepted.commitBaseline(), null);
    assert.deepEqual(JSON.parse(readFileSync(baselinePath(dir, 'x64'), 'utf8')).hosts, ['api.linear.app', 'linear.app']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a skipped check is not recorded as the baseline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linear-gate-'));
  const tree = join(dir, 'tree');
  writeTree(tree);
  try {
    const gate = createGate({ cache: dir, stateDir: dir, arch: 'x64', root: dir, skip: new Set(['vulns']) });
    await gate.inventory(tree, { linearVersion: '1.0.0' });
    await gate.vulns({});
    assert.equal(gate.summary().vulns, 'skipped');
    assert.equal(await gate.commitBaseline(), null);
    assert.equal(existsSync(baselinePath(dir, 'x64')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a malformed baseline is not treated as a first run', async () => {
  for (const body of ['null', '{}', '{"files":null,"nativeBinaries":[],"hosts":[],"dependencies":{},"optionalDependencies":{}}', '[]']) {
    const dir = mkdtempSync(join(tmpdir(), 'linear-gate-'));
    const tree = join(dir, 'tree');
    writeTree(tree);
    mkdirSync(join(dir, 'baselines'), { recursive: true });
    writeFileSync(baselinePath(dir, 'x64'), body);
    try {
      const gate = createGate({ cache: dir, stateDir: dir, arch: 'x64', root: dir });
      await assert.rejects(() => gate.inventory(tree, { linearVersion: '1.0.0' }), /not a baseline this build can trust/);
      assert.equal(existsSync(baselinePath(dir, 'x64')), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('a stored certificate serial that no longer matches warns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linear-gate-'));
  mkdirSync(join(dir, 'baselines'));
  writeFileSync(join(dir, 'ca.crt'), 'ca');
  writeFileSync(baselinePath(dir, 'x64'), `${JSON.stringify({
    authenticodeSerial: 'OLDSERIAL',
    files: [],
    nativeBinaries: [],
    hosts: [],
    dependencies: {},
    optionalDependencies: {},
  })}\n`);
  const { capture } = fakeTools();
  try {
    const gate = createGate({
      cache: dir, stateDir: dir,
      arch: 'x64',
      root: dir,
      caBundle: join(dir, 'ca.crt'),
      capture,
      skip: new Set(['clamav', 'electron-eol', 'vulns', 'inventory']),
    });
    await gate.authenticode(join(dir, 'setup.exe'));
    assert.equal(gate.summary().authenticode, 'warn');
    assert.match(gate.results[0].summary, /OLDSERIAL -> 4A89DD54872F3E835FD75D25/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an infection on the second scan fails and keeps both scan records', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linear-gate-'));
  const { capture } = fakeTools({
    clamscan: (n) => (n === 1
      ? { code: 0, stdout: 'Scanned files: 1\nInfected files: 0\n', stderr: '' }
      : { code: 1, stdout: '/stage/evil.exe: Eicar-Test-Signature FOUND\nScanned files: 2\nInfected files: 1\n', stderr: '' }),
  });
  try {
    const gate = createGate({ cache: dir, stateDir: dir, arch: 'x64', root: dir, clamavDb: join(dir, 'clam'), capture, skip: new Set(['authenticode']) });
    await gate.clamav(['/installer']);
    await assert.rejects(() => gate.clamav(['/stage']), /evil.exe/);
    const result = gate.results.find((item) => item.id === 'clamav');
    assert.equal(result.status, 'fail');
    assert.equal(result.details.scans.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('build --help lists the gate flags and rejects a bad combination', async () => {
  const { stdout } = await exec(process.execPath, ['scripts/build.mjs', '--help'], { cwd: root });
  for (const flag of ['--scan', '--skip-check', '--accept-review', '--electron-patch', '--ca-bundle', '--clamav-db', '--state-dir']) {
    assert.ok(stdout.includes(flag), flag);
  }
  await rejectsCli(['--electron-patch', 'latest'], /requires --scan/);
  await rejectsCli(['--skip-check', 'nope'], /Unknown --skip-check nope/);
  await rejectsCli(['--electron-patch', 'nightly'], /Unsupported --electron-patch nightly/);
});
