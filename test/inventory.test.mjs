import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectInventory,
  decideInventory,
  defaultStateDir,
  diffInventory,
  hostsInSource,
  isNativeBinary,
} from '../scripts/lib/gate/inventory.mjs';

const elf = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]);
const macho = Buffer.from([0xfe, 0xed, 0xfa, 0xcf]);
const pe = Buffer.from([0x4d, 0x5a, 0x90, 0x00]);

test('native binaries are ELF, PE, Mach-O, or a native extension', () => {
  assert.equal(isNativeBinary('payload', elf), true);
  assert.equal(isNativeBinary('app.exe', pe), true);
  assert.equal(isNativeBinary('lib', macho), true);
  assert.equal(isNativeBinary('build/pty.node', Buffer.from('text')), true);
  assert.equal(isNativeBinary('lib/mod.so', Buffer.alloc(0)), true);
  assert.equal(isNativeBinary('addon.DLL', Buffer.alloc(0)), true);
  assert.equal(isNativeBinary('readme.txt', Buffer.from('hello')), false);
  assert.equal(isNativeBinary('notes.md', Buffer.from([0x50, 0x4b, 0x03, 0x04])), false);
});

test('hosts are parsed as URLs and include ws, queries and fragments', () => {
  const text = [
    'fetch("https://api.linear.app/graphql?x=1")',
    'fetch("https://API.linear.app/other")',
    'open("http://user:secret@cdn.example:443/a")',
    'location("https://linear.app#top")',
    'new WebSocket("wss://sync.linear.app/socket")',
    'open("ws://legacy.example/x")',
    String.raw`const u = "https:\/\/static.linear.app\/file"`,
    'see https://not a url',
    'ftp://files.example/a',
  ].join('\n');
  assert.deepEqual(hostsInSource(text), [
    'api.linear.app',
    'cdn.example',
    'legacy.example',
    'linear.app',
    'static.linear.app',
    'sync.linear.app',
  ]);
});

function sample(current, previous) {
  return decideInventory(diffInventory(current, previous));
}

test('new natives, dependencies and hosts need review; removals do not', () => {
  const previous = {
    nativeBinaries: ['old.node'],
    dependencies: { left: '1.0.0' },
    optionalDependencies: { 'node-pty': '1.0.0' },
    hosts: ['api.linear.app', 'gone.example'],
  };
  const current = {
    nativeBinaries: ['new.node'],
    dependencies: { left: '1.0.1', extra: '2.0.0' },
    optionalDependencies: {},
    hosts: ['api.linear.app', 'evil.example'],
    files: [{ path: 'a', size: 1, sha256: 'aa' }],
  };
  const diff = diffInventory(current, previous);
  assert.equal(sample(current, null).status, 'warn');
  const review = sample(current, previous);
  assert.equal(review.status, 'review');
  assert.match(review.summary, /new native binary new.node/);
  assert.match(review.summary, /changed dependency left 1.0.0 -> 1.0.1/);
  assert.match(review.summary, /new dependency extra@2.0.0/);
  assert.match(review.summary, /new host evil.example/);
  assert.match(review.summary, /removed native binary old.node/);
  assert.match(review.summary, /removed optional dependency node-pty@1.0.0/);
  assert.match(review.summary, /removed host gone.example/);
  assert.equal(diff.review.some((item) => item.change === 'removed'), false);

  const onlyRemoved = decideInventory(
    diffInventory(
      { nativeBinaries: [], dependencies: {}, optionalDependencies: {}, hosts: [] },
      { nativeBinaries: ['old.node'], dependencies: { left: '1.0.0' }, optionalDependencies: {}, hosts: ['gone.example'] },
    ),
  );
  assert.equal(onlyRemoved.status, 'pass');

  const accepted = decideInventory(diff, { acceptReview: true });
  assert.equal(accepted.status, 'review');
  assert.match(accepted.summary, /accepted with --accept-review/);

  const sameShape = {
    nativeBinaries: ['old.node'],
    dependencies: { left: '1.0.0' },
    optionalDependencies: { 'node-pty': '1.0.0' },
    hosts: ['api.linear.app', 'gone.example'],
    files: [{ path: 'a', size: 9, sha256: 'different' }],
  };
  assert.equal(decideInventory(diffInventory(sameShape, previous)).status, 'pass');
});

test('inventory lists files, natives, dependencies and hosts from the tree', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linear-inv-'));
  try {
    mkdirSync(join(dir, 'out', 'main'), { recursive: true });
    mkdirSync(join(dir, 'out', 'preload'), { recursive: true });
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ dependencies: { zed: '2' }, optionalDependencies: { aye: '1' } }),
    );
    writeFileSync(join(dir, 'out', 'main', 'index.js'), 'fetch("https://api.linear.app/x")\n');
    writeFileSync(join(dir, 'out', 'preload', 'index.js'), 'fetch("https://static.linear.app/y")\n');
    writeFileSync(join(dir, 'out', 'preload', 'bridge.mjs'), 'new WebSocket("wss://sync.linear.app/socket")\n');
    writeFileSync(join(dir, 'out', 'main', 'worker.cjs'), 'fetch("https://cdn.example/z#top")\n');
    writeFileSync(join(dir, 'out', 'main', 'notes.txt'), 'fetch("https://ignored-txt.example/")\n');
    writeFileSync(join(dir, 'payload'), elf);
    writeFileSync(join(dir, 'pty.node'), 'not elf');
    writeFileSync(join(dir, 'readme.txt'), 'hello');
    symlinkSync(join(dir, 'readme.txt'), join(dir, 'link.txt'));

    const inventory = await collectInventory(dir);
    const readme = inventory.files.find((file) => file.path === 'readme.txt');
    assert.equal(readme.size, 5);
    assert.equal(readme.sha256, createHash('sha256').update('hello').digest('hex'));
    assert.deepEqual(inventory.nativeBinaries, ['payload', 'pty.node']);
    assert.deepEqual(inventory.dependencies, { zed: '2' });
    assert.deepEqual(inventory.optionalDependencies, { aye: '1' });
    assert.deepEqual(inventory.hosts, ['api.linear.app', 'cdn.example', 'static.linear.app', 'sync.linear.app']);
    assert.equal(inventory.files.some((file) => file.path === 'link.txt'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing baseline names where it will be recorded', () => {
  const diff = diffInventory({ nativeBinaries: [], dependencies: {}, optionalDependencies: {}, hosts: [] }, null);
  const result = decideInventory(diff, { baselineFile: '/state/baselines/linear-x64.json' });
  assert.equal(result.status, 'warn');
  assert.match(result.summary, /\/state\/baselines\/linear-x64\.json/);
  assert.equal(defaultStateDir({ XDG_STATE_HOME: '/xdg' }, '/home/me'), '/xdg/linear-desktop-linux');
  assert.equal(defaultStateDir({}, '/home/me'), '/home/me/.local/state/linear-desktop-linux');
});
