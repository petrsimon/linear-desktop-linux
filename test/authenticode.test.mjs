import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CA_BUNDLE_CANDIDATES,
  EXPECTED_SIGNER,
  checkAuthenticode,
  decideAuthenticode,
  parseDn,
  parseOsslSigncode,
  resolveCaBundle,
} from '../scripts/lib/gate/authenticode.mjs';

const fixture = readFileSync(new URL('./fixtures/osslsigncode-linear-1.32.10.txt', import.meta.url), 'utf8');

function parsed(text = fixture) {
  return parseOsslSigncode(text);
}

test('parses Linear as the primary signer, not the timestamp chain', () => {
  const result = parsed();
  assert.equal(result.primary, true);
  assert.deepEqual(result.signatureVerifications, ['ok']);
  assert.equal(result.signatureVerification, 'ok');
  assert.equal(result.signatureCount, 1);
  assert.equal(result.timestampVerified, true);
  const { attrs, duplicates } = parseDn(result.subject);
  assert.deepEqual(duplicates, []);
  for (const [key, value] of Object.entries(EXPECTED_SIGNER)) assert.equal(attrs[key], value);
  assert.equal(result.serial, '4A89DD54872F3E835FD75D25');
  assert.equal(result.issuer, 'CN=GlobalSign GCC R45 EV CodeSigning CA 2020,O=GlobalSign nv-sa,C=BE');
  assert.equal(result.notAfter, 'Aug 12 18:51:42 2028 GMT');
  assert.equal(result.timestampTime, 'Dec 14 09:06:32 2026 GMT');
  assert.equal(decideAuthenticode(result, { exitCode: 0 }).status, 'pass');
});

test('a different certificate serial warns and does not fail', () => {
  const result = decideAuthenticode(parsed(), { exitCode: 0, previousSerial: 'ABCDEF' });
  assert.equal(result.status, 'warn');
  assert.equal(result.details.previousSerial, 'ABCDEF');
  assert.equal(result.details.serial, '4A89DD54872F3E835FD75D25');
  assert.equal(decideAuthenticode(parsed(), { exitCode: 0, previousSerial: '4A89DD54872F3E835FD75D25' }).status, 'pass');
});

test('wrong subject, a failed signature, or no signatures fail', () => {
  const wrongSubject = fixture.replaceAll(String.raw`CN=Linear Orbit\, Inc.`, String.raw`CN=Other Co\, Inc.`);
  const failed = fixture.replace(/^Signature verification: ok$/m, 'Signature verification: failed');
  const none = fixture.replace('Number of verified signatures: 1', 'Number of verified signatures: 0');
  assert.match(decideAuthenticode(parsed(wrongSubject), { exitCode: 0 }).summary, /unexpected CN/);
  assert.match(decideAuthenticode(parsed(failed), { exitCode: 0 }).summary, /signature verification: failed/);
  assert.match(decideAuthenticode(parsed(none), { exitCode: 0 }).summary, /verified signatures: 0/);
  assert.equal(decideAuthenticode(parsed(), { exitCode: 1 }).status, 'fail');
});

test('an inexact organization, a CN-only subject, a missing timestamp, or a second failed signature fail', () => {
  const extraO = fixture.replace(String.raw`O=Linear Orbit\, Inc.`, String.raw`O=Linear Orbit\, Inc. Extra`);
  assert.match(decideAuthenticode(parsed(extraO), { exitCode: 0 }).summary, /unexpected O: Linear Orbit, Inc\. Extra/);

  const cnOnly = fixture.replace(
    /^(\s*Subject: )CN=Linear Orbit\\, Inc\.,.*$/m,
    '$1CN=Linear Orbit\\, Inc.',
  );
  const spoof = decideAuthenticode(parsed(cnOnly), { exitCode: 0 });
  assert.match(spoof.summary, /unexpected O: missing/);
  assert.match(spoof.summary, /unexpected serialNumber: missing/);
  assert.match(spoof.summary, /unexpected jurisdictionC: missing/);

  const noTime = fixture.replace(/^\s*Timestamp time:.*\n/m, '');
  assert.match(decideAuthenticode(parsed(noTime), { exitCode: 0 }).summary, /timestamp time missing/);

  const noVerified = fixture.replace('Timestamp verified using:', 'Timestamp ignored:');
  assert.match(decideAuthenticode(parsed(noVerified), { exitCode: 0 }).summary, /timestamp was not verified/);

  const secondFailed = `${fixture}\nSignature verification: failed\n`;
  assert.match(decideAuthenticode(parsed(secondFailed), { exitCode: 0 }).summary, /signature verification: failed/);

  const noLines = fixture.replaceAll('Signature verification:', 'Signature ignored:');
  assert.match(decideAuthenticode(parsed(noLines), { exitCode: 0 }).summary, /signature verification: missing/);
});

test('the timestamp status does not satisfy the primary signature, and a repeated O fails', () => {
  const noPrimaryStatus = fixture.replace(/^Signature verification: ok\n/m, '');
  const missing = decideAuthenticode(parsed(noPrimaryStatus), { exitCode: 0 });
  assert.equal(parsed(noPrimaryStatus).timestampVerified, true);
  assert.match(missing.summary, /signature verification: missing/);

  const duplicated = fixture.replace(
    String.raw`O=Linear Orbit\, Inc.`,
    String.raw`O=Linear Orbit\, Inc.,O=Linear Orbit\, Inc.`,
  );
  assert.match(decideAuthenticode(parsed(duplicated), { exitCode: 0 }).summary, /duplicate O/);

  const notPrimary = fixture.replace('Signature Index: 0', 'Signature Index: 1');
  assert.match(decideAuthenticode(parsed(notPrimary), { exitCode: 0 }).summary, /primary signature missing/);
});

test('CA bundle: explicit file, then the usual system paths', () => {
  assert.deepEqual(resolveCaBundle('/missing.crt', () => false), { ok: false, error: '--ca-bundle not found: /missing.crt' });
  assert.deepEqual(resolveCaBundle('/given.crt', () => true), { ok: true, path: '/given.crt' });
  const tried = [];
  const found = resolveCaBundle(undefined, (path) => {
    tried.push(path);
    return path.endsWith('cert.pem');
  });
  assert.deepEqual(tried, CA_BUNDLE_CANDIDATES);
  assert.equal(found.path, '/etc/ssl/cert.pem');
  assert.match(resolveCaBundle(undefined, () => false).error, /--ca-bundle/);
});

test('a missing osslsigncode fails the check instead of passing', async () => {
  const missing = new Error('spawn osslsigncode ENOENT');
  missing.code = 'ENOENT';
  const result = await checkAuthenticode({
    installer: '/setup.exe',
    caBundle: '/bundle.crt',
    exists: () => true,
    capture: async () => {
      throw missing;
    },
  });
  assert.equal(result.status, 'fail');
  assert.match(result.summary, /osslsigncode/);
  assert.match(result.summary, /Install/);
});

test('verify is invoked with the bundle as both CA files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'linear-ca-'));
  const bundle = join(dir, 'ca.crt');
  writeFileSync(bundle, 'bundle');
  try {
    let args;
    const result = await checkAuthenticode({
      installer: '/setup.exe',
      caBundle: bundle,
      capture: async (cmd, commandArgs) => {
        assert.equal(cmd, 'osslsigncode');
        args = commandArgs;
        return { code: 0, stdout: fixture, stderr: '' };
      },
    });
    assert.equal(result.status, 'pass');
    assert.deepEqual(args, ['verify', '-in', '/setup.exe', '-CAfile', bundle, '-TSA-CAfile', bundle]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
