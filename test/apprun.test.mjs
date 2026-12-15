import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const APPRUN = resolve('packaging/appimage/AppRun');
// The commands AppRun needs. PATH is limited to these so no test can open a
// real dialog (zenity, kdialog, notify-send) on the desktop.
const TOOLS = ['sh', 'cat', 'dirname', 'readlink', 'sed', 'mkdir', 'cp', 'find', 'rm', 'tr', 'grep', 'sleep', 'ls'];

let dir;
let appDir;
let sysctl;
let apparmor;
let env;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'linear-apprun-'));
  appDir = join(dir, 'AppDir');
  mkdirSync(join(appDir, 'usr/lib/linear'), { recursive: true });
  mkdirSync(join(appDir, 'usr/share/applications'), { recursive: true });
  mkdirSync(join(appDir, 'usr/share/icons/hicolor/256x256/apps'), { recursive: true });
  cpSync(APPRUN, join(appDir, 'AppRun'));
  // Stand-in for Electron: records its arguments.
  writeFileSync(join(appDir, 'usr/lib/linear/linear'), `#!/bin/sh\necho "launched $*"\n`, { mode: 0o755 });
  cpSync('packaging/linear-links', join(appDir, 'usr/lib/linear/linear-links'));
  cpSync('packaging/linear.desktop', join(appDir, 'usr/share/applications/linear.desktop'));
  writeFileSync(join(appDir, 'usr/share/icons/hicolor/256x256/apps/linear.png'), 'png');

  const bin = join(dir, 'bin');
  mkdirSync(bin);
  for (const tool of TOOLS) symlinkSync(execFileSync('sh', ['-c', `command -v ${tool}`]).toString().trim(), join(bin, tool));
  sysctl = join(dir, 'sysctl');
  apparmor = join(dir, 'apparmor.d');
  mkdirSync(join(sysctl, 'kernel'), { recursive: true });
  mkdirSync(apparmor);
  env = {
    PATH: bin,
    HOME: join(dir, 'home'),
    LINEAR_APPRUN_SYSCTL_DIR: sysctl,
    LINEAR_APPRUN_APPARMOR_DIR: apparmor,
  };
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const sysctlSet = (name, value) => writeFileSync(join(sysctl, name), `${value}\n`);
const appRun = (args = [], extraEnv = {}) =>
  spawnSync(join(appDir, 'AppRun'), args, { env: { ...env, ...extraEnv }, encoding: 'utf8' });

test('starts Linear with the arguments when the sandbox can work', () => {
  const r = appRun(['linear://issue/ABC-1']);
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), 'launched linear://issue/ABC-1');
});

// A copied binary, not a symlink: /proc/pid/exe is the inode's path, so a
// symlink would point at the real sleep outside the mount and the wait
// would not see it. Stdout goes to /dev/null so the helper cannot hold
// AppRun's pipe open; spawnSync would otherwise wait for that EOF and the
// test would pass even when the mount check matches nothing.
function copiedSleep(dest) {
  cpSync(execFileSync('sh', ['-c', 'command -v sleep']).toString().trim(), dest);
  const helper = spawn(dest, ['30'], { stdio: 'ignore' });
  try {
    assert.equal(readlinkSync(`/proc/${helper.pid}/exe`), dest);
  } finally {
    helper.kill('SIGKILL');
  }
}

test('returns the app status and waits for a helper still running from the mount', () => {
  const linear = join(appDir, 'usr/lib/linear/linear');
  writeFileSync(linear, '#!/bin/sh\nexit 4\n', { mode: 0o755 });
  assert.equal(appRun().status, 4);

  const linger = join(appDir, 'usr/lib/linear/linger');
  copiedSleep(linger);
  const pidFile = join(dir, 'helper.pid');
  writeFileSync(
    linear,
    `#!/bin/sh\n"${linger}" 0.4 >/dev/null 2>&1 &\necho $! > '${pidFile}'\necho launched\nexit 3\n`,
    { mode: 0o755 },
  );
  const started = Date.now();
  const r = appRun();
  const elapsed = Date.now() - started;
  assert.equal(r.status, 3, r.stderr);
  assert.equal(r.stdout.trim(), 'launched');
  assert.ok(elapsed >= 300, `left while the helper was still running (${elapsed}ms)`);
  assert.ok(elapsed < 8000, `waited out the whole cap (${elapsed}ms)`);
});

test('stops waiting at the drain cap when a helper outlives it', () => {
  const linger = join(appDir, 'usr/lib/linear/linger');
  copiedSleep(linger);
  const pidFile = join(dir, 'helper.pid');
  const linear = join(appDir, 'usr/lib/linear/linear');
  writeFileSync(
    linear,
    `#!/bin/sh\n"${linger}" 30 >/dev/null 2>&1 &\necho $! > '${pidFile}'\necho launched\nexit 0\n`,
    { mode: 0o755 },
  );
  const started = Date.now();
  let r;
  try {
    // Two ticks is about 200ms, far short of the helper and of the 10s default.
    r = appRun([], { LINEAR_APPRUN_DRAIN_TICKS: '2' });
    const elapsed = Date.now() - started;
    assert.equal(r.status, 0, r.stderr);
    const pid = Number(readFileSync(pidFile, 'utf8').trim());
    assert.equal(readlinkSync(`/proc/${pid}/exe`), linger);
    assert.ok(elapsed >= 150, `did not wait for the helper (${elapsed}ms)`);
    assert.ok(elapsed < 2000, `ignored the shortened cap (${elapsed}ms)`);
  } finally {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8').trim());
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }
});

test('SIGTERM to AppRun is forwarded and the exit status is the child\'s', async () => {
  const linear = join(appDir, 'usr/lib/linear/linear');
  writeFileSync(
    linear,
    '#!/bin/sh\ntrap \'exit 42\' TERM\necho launched\nwhile :; do sleep 0.1; done\n',
    { mode: 0o755 },
  );
  const child = spawn(join(appDir, 'AppRun'), [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (buf) => {
    out += buf;
  });
  child.stderr.on('data', (buf) => {
    err += buf;
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no launch\n${out}\n${err}`)), 4000);
    const onExit = (code) => {
      clearTimeout(timer);
      reject(new Error(`exited ${code} before launch\n${out}\n${err}`));
    };
    child.once('exit', onExit);
    child.stdout.on('data', function onData() {
      if (!out.includes('launched')) return;
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.off('exit', onExit);
      resolve();
    });
  });
  child.kill('SIGTERM');
  const status = await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(status, 42, err);
});

test('AppArmor-restricted user namespaces: explains the one-time fix instead of starting', () => {
  sysctlSet('kernel/apparmor_restrict_unprivileged_userns', 1);
  const r = appRun([], { APPIMAGE: '/home/me/Applications/Linear.AppImage' });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '', 'Linear must not start');
  assert.match(r.stderr, /AppArmor blocks/);
  assert.match(r.stderr, /"\/home\/me\/Applications\/Linear.AppImage" --install-apparmor-profile/);
});

test('an installed profile lets it start', () => {
  sysctlSet('kernel/apparmor_restrict_unprivileged_userns', 1);
  writeFileSync(join(apparmor, 'linear-appimage'), '');
  assert.equal(appRun().status, 0);
});

test('user namespaces disabled in the kernel: points to the regular installer', () => {
  sysctlSet('kernel/unprivileged_userns_clone', 0);
  const r = appRun();
  assert.equal(r.status, 1);
  assert.match(r.stderr, /disabled on this\nsystem.*regular installer/s);
});

test('the AppArmor profile covers both FUSE-mounted and self-extracted runs', () => {
  const profile = appRun(['--print-apparmor-profile']).stdout;
  assert.match(profile, /profile linear-appimage \/tmp\/\{\.mount_\*,appimage_extracted_\*\}\/usr\/lib\/linear\/linear flags=\(unconfined\)/);
  assert.match(profile, /^\s+userns,$/m);
});

test('--integrate adds a desktop entry for the AppImage path; --unintegrate removes it', () => {
  const r = appRun(['--integrate'], { APPIMAGE: '/home/me/Applications/Linear.AppImage' });
  assert.equal(r.status, 0, r.stderr);
  const desktop = readFileSync(join(env.HOME, '.local/share/applications/linear.desktop'), 'utf8');
  // Unquoted: xdg-utils (xdg-open on Sway and others) can't handle quotes.
  assert.match(desktop, /^Exec=\/home\/me\/Applications\/Linear.AppImage %U$/m);
  assert.ok(existsSync(join(env.HOME, '.local/share/icons/hicolor/256x256/apps/linear.png')));

  assert.equal(appRun(['--unintegrate']).status, 0);
  assert.equal(existsSync(join(env.HOME, '.local/share/applications/linear.desktop')), false);
  assert.equal(existsSync(join(env.HOME, '.local/share/icons/hicolor/256x256/apps/linear.png')), false);
});

test('--integrate quotes a path with spaces, as the desktop entry spec requires', () => {
  assert.equal(appRun(['--integrate'], { APPIMAGE: '/home/me/My Apps/Linear.AppImage' }).status, 0);
  const desktop = readFileSync(join(env.HOME, '.local/share/applications/linear.desktop'), 'utf8');
  assert.match(desktop, /^Exec="\/home\/me\/My Apps\/Linear.AppImage" %U$/m);
});

test('--integrate refuses paths that would need escaping in the desktop entry', () => {
  for (const path of ['/tmp/a"b.AppImage', '/tmp/$x.AppImage', '/tmp/a`b.AppImage', '/tmp/a\\b.AppImage', '/tmp/a&b.AppImage', '/tmp/a|b.AppImage']) {
    const r = appRun(['--integrate'], { APPIMAGE: path });
    assert.equal(r.status, 1, path);
    assert.match(r.stderr, /Move the AppImage/, path);
  }
  assert.equal(existsSync(join(env.HOME, '.local/share/applications/linear.desktop')), false);
});

test('--integrate outside an AppImage refuses', () => {
  const r = appRun(['--integrate']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /must be run from the AppImage/);
});
