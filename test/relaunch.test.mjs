import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { relaunchOptions, wrapAppImageRelaunch } = require('../src/app/relaunch.js');

const appImage = '/home/me/Applications/Linear.AppImage';
const argv = ['/tmp/.mount_LinearXXXX/usr/lib/linear/linear', '--foo', 'bar'];

test('a missing execPath relaunches the AppImage and keeps the caller\'s args', () => {
  assert.deepEqual(relaunchOptions({}, { appImage, argv }), {
    execPath: appImage,
    args: ['--foo', 'bar'],
  });
  assert.deepEqual(relaunchOptions(undefined, { appImage, argv }), {
    execPath: appImage,
    args: ['--foo', 'bar'],
  });
  assert.deepEqual(relaunchOptions({ execPath: '' }, { appImage, argv }), {
    execPath: appImage,
    args: ['--foo', 'bar'],
  });
  assert.deepEqual(relaunchOptions({ execPath: '/usr/bin/other' }, { appImage, argv }), {
    execPath: '/usr/bin/other',
    args: ['--foo', 'bar'],
  });
  assert.deepEqual(relaunchOptions({ args: ['--x'] }, { appImage, argv }), {
    execPath: appImage,
    args: ['--x'],
  });
  assert.deepEqual(relaunchOptions({ execPath: '/usr/bin/other', args: ['--x'] }, { appImage, argv }), {
    execPath: '/usr/bin/other',
    args: ['--x'],
  });
  assert.deepEqual(relaunchOptions({}, { appImage, argv: [argv[0]] }), {
    execPath: appImage,
    args: [],
  });
});

test('without APPIMAGE, relaunch is left as Electron defined it', () => {
  const calls = [];
  function relaunch(options) {
    calls.push(options);
  }
  const app = { relaunch };
  wrapAppImageRelaunch(app, {}, argv);
  assert.equal(app.relaunch, relaunch);
  app.relaunch({ execPath: '/keep' });
  assert.deepEqual(calls, [{ execPath: '/keep' }]);
});

test('APPIMAGE fills a relaunch that names no executable', () => {
  const calls = [];
  const app = {
    relaunch(options) {
      calls.push(options);
    },
  };
  wrapAppImageRelaunch(app, { APPIMAGE: appImage }, argv);
  app.relaunch();
  app.relaunch({ args: ['--x'] });
  app.relaunch({ execPath: '/usr/bin/other', args: ['--y'] });
  assert.deepEqual(calls, [
    { execPath: appImage, args: ['--foo', 'bar'] },
    { execPath: appImage, args: ['--x'] },
    { execPath: '/usr/bin/other', args: ['--y'] },
  ]);
});
