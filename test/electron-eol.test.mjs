import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BuildError } from '../scripts/lib/util.mjs';
import { checkElectronEol, decideElectronEol, electronReleaseUrl, parseElectronRelease } from '../scripts/lib/gate/electron-eol.mjs';

const payload = {
  result: {
    name: '35',
    isEol: false,
    eolFrom: null,
    latest: { name: '35.7.5', date: '2025-08-19' },
  },
};

test('parses an endoflife.date Electron release', () => {
  assert.deepEqual(parseElectronRelease(payload), { name: '35', isEol: false, eolFrom: null, latest: '35.7.5' });
  assert.equal(electronReleaseUrl('35'), 'https://endoflife.date/api/v1/products/electron/releases/35');
  assert.throws(() => parseElectronRelease({ result: {} }), BuildError);
});

test('an end-of-life major fails, a newer release warns, latest is opt-in', () => {
  const current = decideElectronEol({
    linearVersion: '35.7.4',
    release: parseElectronRelease(payload),
    patch: 'exact',
  });
  assert.equal(current.status, 'warn');
  assert.equal(current.details.electronVersion, '35.7.4');

  const patched = decideElectronEol({
    linearVersion: '35.7.4',
    release: parseElectronRelease(payload),
    patch: 'latest',
  });
  assert.equal(patched.status, 'warn');
  assert.equal(patched.details.electronVersion, '35.7.5');
  assert.match(patched.summary, /building 35\.7\.5/);

  const same = decideElectronEol({
    linearVersion: '35.7.5',
    release: parseElectronRelease(payload),
    patch: 'latest',
  });
  assert.equal(same.status, 'pass');
  assert.equal(same.details.electronVersion, '35.7.5');

  const eol = decideElectronEol({
    linearVersion: '35.7.5',
    release: parseElectronRelease({ result: { ...payload.result, isEol: true, eolFrom: '2025-09-02' } }),
    patch: 'latest',
  });
  assert.equal(eol.status, 'fail');
  assert.match(eol.summary, /end of life/);
  assert.equal(eol.details.electronVersion, '35.7.5');
});

test('endoflife.date is fail-closed when it cannot be read', async () => {
  const down = await checkElectronEol({
    version: '35.7.4',
    patch: 'exact',
    fetchText: async () => {
      throw new BuildError('GET failed: HTTP 503');
    },
  });
  assert.equal(down.status, 'fail');
  assert.match(down.summary, /could not fetch/);

  const garbled = await checkElectronEol({
    version: '35.7.4',
    patch: 'latest',
    fetchText: async () => 'not-json',
  });
  assert.equal(garbled.status, 'fail');
  assert.match(garbled.summary, /could not read/);
});
