// Linear's Windows installer is Authenticode-signed. osslsigncode checks the
// signature against a CA bundle; the build then requires the signer to be
// Linear Orbit, Inc., not merely "some chain that verifies".

import { existsSync } from 'node:fs';
import { basename } from 'node:path';
import { BuildError, capture as captureCommand, log } from '../util.mjs';
import { isEnoent, missingTool } from './tool.mjs';

// Exact distinguished-name values for Linear's primary signer. Extra text on
// O, or a certificate that only copies the CN, must not pass.
export const EXPECTED_SIGNER = {
  CN: 'Linear Orbit, Inc.',
  O: 'Linear Orbit, Inc.',
  serialNumber: '7241468',
  jurisdictionC: 'US',
};

// osslsigncode writes commas inside a value as `\,`. Split only on the
// unescaped separators, then put the commas back.
export function parseDn(subject) {
  const attrs = {};
  const duplicates = [];
  for (const part of String(subject).split(/(?<!\\),/)) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).replace(/\\,/g, ',').trim();
    if (Object.hasOwn(attrs, key)) duplicates.push(key);
    else attrs[key] = value;
  }
  return { attrs, duplicates };
}

export const CA_BUNDLE_CANDIDATES = [
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/cert.pem',
];

export function resolveCaBundle(explicit, exists = existsSync) {
  if (explicit) {
    if (!exists(explicit)) return { ok: false, error: `--ca-bundle not found: ${explicit}` };
    return { ok: true, path: explicit };
  }
  for (const path of CA_BUNDLE_CANDIDATES) {
    if (exists(path)) return { ok: true, path };
  }
  return {
    ok: false,
    error: `No CA bundle found. Pass --ca-bundle. Looked in: ${CA_BUNDLE_CANDIDATES.join(', ')}`,
  };
}

// The primary signer is the first Signer #0 under "Signer's certificate:".
// Later Signer #0 blocks are the timestamp authority and the chain, and they
// are a different subject.
export function parsePrimarySigner(output) {
  const marker = "Signer's certificate:";
  const start = output.indexOf(marker);
  if (start === -1) return null;
  const after = output.slice(start + marker.length);
  const header = /Signer #0:[ \t]*\n/.exec(after);
  if (!header) return null;
  const lines = [];
  for (const line of after.slice(header.index + header[0].length).split('\n')) {
    if (line === '') {
      if (lines.length) break;
      continue;
    }
    if (!/^\s/.test(line)) break;
    lines.push(line);
  }
  const block = lines.join('\n');
  const field = (name) => new RegExp(`^\\s*${name}\\s*:\\s*(.*)$`, 'm').exec(block)?.[1]?.trim() ?? '';
  return {
    subject: field('Subject'),
    issuer: field('Issuer'),
    serial: field('Serial'),
    notAfter: field('notAfter'),
  };
}

// Each "Signature Index:" starts a signature. The timestamp authority's
// "Timestamp Server Signature verification" line is not the primary status.
export function signatureSections(text) {
  const marks = [...text.matchAll(/^Signature Index:\s*(\d+)\b.*$/gm)];
  return marks.map((mark, index) => ({
    index: Number(mark[1]),
    body: text.slice(mark.index + mark[0].length, marks[index + 1]?.index ?? text.length),
  }));
}

export function parseOsslSigncode(output) {
  const text = output.replace(/\r\n/g, '\n');
  const primary = signatureSections(text).find((section) => section.index === 0) ?? null;
  const body = primary?.body ?? '';
  const signer = primary ? parsePrimarySigner(body) : null;
  const count = /^Number of verified signatures:\s*(\d+)\s*$/m.exec(text)?.[1];
  const signatureVerifications = [...body.matchAll(/^\s*Signature verification:\s*(\S+)\s*$/gm)].map((match) => match[1]);
  return {
    primary: Boolean(primary),
    signatureVerifications,
    signatureVerification: signatureVerifications.find((status) => status !== 'ok') ?? signatureVerifications[0] ?? '',
    signatureCount: count == null ? 0 : Number(count),
    subject: signer?.subject ?? '',
    issuer: signer?.issuer ?? '',
    serial: signer?.serial ?? '',
    notAfter: signer?.notAfter ?? '',
    timestampTime: /^\s*Timestamp time:\s*(.+)\s*$/m.exec(body)?.[1]?.trim() ?? '',
    timestampVerified: /Timestamp verified using:/.test(body),
  };
}

export function decideAuthenticode(parsed, { exitCode = 0, previousSerial } = {}) {
  const problems = [];
  if (exitCode !== 0) problems.push(`osslsigncode exited ${exitCode}`);
  if (!parsed.primary) {
    problems.push('primary signature missing');
  } else {
    const verifications = parsed.signatureVerifications ?? [];
    if (verifications.length < 1) problems.push('signature verification: missing');
    else if (verifications.some((status) => status !== 'ok')) {
      problems.push(`signature verification: ${verifications.find((status) => status !== 'ok')}`);
    }
    if (parsed.signatureCount < 1) problems.push(`verified signatures: ${parsed.signatureCount}`);
    if (!parsed.timestampTime) problems.push('timestamp time missing');
    if (!parsed.timestampVerified) problems.push('timestamp was not verified');
    const { attrs, duplicates } = parseDn(parsed.subject);
    for (const key of Object.keys(EXPECTED_SIGNER)) {
      if (duplicates.includes(key)) problems.push(`duplicate ${key}`);
    }
    for (const [key, value] of Object.entries(EXPECTED_SIGNER)) {
      if (duplicates.includes(key)) continue;
      if (attrs[key] !== value) problems.push(`unexpected ${key}: ${attrs[key] ?? 'missing'}`);
    }
  }

  const details = {
    subject: parsed.subject,
    issuer: parsed.issuer,
    serial: parsed.serial,
    notAfter: parsed.notAfter,
    timestampTime: parsed.timestampTime,
    signatureCount: parsed.signatureCount,
    signatureVerification: parsed.signatureVerification,
  };
  if (problems.length) return { id: 'authenticode', status: 'fail', summary: problems.join('; '), details };

  // A new serial is a renewal, which is expected every few years. It should
  // be visible in the report and still let the build continue.
  if (previousSerial && previousSerial !== parsed.serial) {
    return {
      id: 'authenticode',
      status: 'warn',
      summary: `certificate serial changed (${previousSerial} -> ${parsed.serial}); signature ok`,
      details: { ...details, previousSerial },
    };
  }
  return {
    id: 'authenticode',
    status: 'pass',
    summary: `signature ok, serial ${parsed.serial}, expires ${parsed.notAfter}, timestamp ${parsed.timestampTime}`,
    details,
  };
}

export async function checkAuthenticode({ installer, caBundle, previousSerial, capture = captureCommand, exists = existsSync }) {
  const bundle = resolveCaBundle(caBundle, exists);
  if (!bundle.ok) return { id: 'authenticode', status: 'fail', summary: bundle.error, details: {} };
  log(`verifying Authenticode of ${basename(installer)}`);
  let result;
  try {
    result = await capture('osslsigncode', [
      'verify',
      '-in',
      installer,
      '-CAfile',
      bundle.path,
      '-TSA-CAfile',
      bundle.path,
    ]);
  } catch (error) {
    if (isEnoent(error)) return missingTool('authenticode', 'osslsigncode');
    throw error;
  }
  if (result == null) throw new BuildError('osslsigncode produced no result');
  return decideAuthenticode(parseOsslSigncode(`${result.stdout}\n${result.stderr}`), {
    exitCode: result.code,
    previousSerial,
  });
}
