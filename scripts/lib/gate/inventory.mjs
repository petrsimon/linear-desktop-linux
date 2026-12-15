// What changed inside Linear's app.asar since the last build this checkout
// accepted. New native code, a new or changed dependency, or a new network
// host has to be looked at. Removals are recorded and do not block: an
// update that drops a host is not the interesting case.

import { open, readdir, readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { BuildError, hashFile } from '../util.mjs';

const NATIVE_NAME = /\.(node|so|dll|exe)$/i;
// Fat Mach-O uses 0xCAFEBABE, which is also a Java class file. Flagging a
// .class is the cautious side: it shows up as a review finding.
const MACHO = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca]);

export function isNativeBinary(filePath, header = Buffer.alloc(0)) {
  if (NATIVE_NAME.test(filePath)) return true;
  if (header.length >= 4 && header[0] === 0x7f && header.toString('latin1', 1, 4) === 'ELF') return true;
  if (header.length >= 2 && header[0] === 0x4d && header[1] === 0x5a) return true;
  if (header.length < 4) return false;
  return MACHO.has(header.readUInt32BE(0));
}

const URL_SCHEMES = new Set(['http:', 'https:', 'ws:', 'wss:']);
const SCRIPT = /\.(?:js|mjs|cjs)$/;

// JSON source writes `https:\/\/host`. Turn those into URLs, then keep only
// hosts `new URL()` accepts. A query or fragment stays with the URL, so it
// does not cut the host off.
export function hostsInSource(text) {
  const hosts = new Set();
  const normalized = text.replace(/\\\//g, '/');
  for (const match of normalized.matchAll(/\b(?:https?|wss?):\/\/[^\s"'`<>]+/gi)) {
    let url;
    try {
      url = new URL(match[0].replace(/[),.;]+$/, ''));
    } catch {
      continue;
    }
    if (!URL_SCHEMES.has(url.protocol)) continue;
    const host = url.hostname.replace(/\.$/, '').toLowerCase();
    if (!host.includes('.') || host.includes('..')) continue;
    hosts.add(host);
  }
  return [...hosts].sort();
}

function posix(root, file) {
  return relative(root, file).split(sep).join('/');
}

function sortedMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const entries = Object.entries(value).filter(([, version]) => typeof version === 'string');
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(entries);
}

async function headerOf(file) {
  const handle = await open(file, 'r');
  try {
    const header = Buffer.alloc(4);
    const { bytesRead } = await handle.read(header, 0, 4, 0);
    return header.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function walkFiles(root, dir, files, nativeBinaries) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    // asar extraction writes regular files. Don't follow a link out of the tree.
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      await walkFiles(root, abs, files, nativeBinaries);
      continue;
    }
    if (!entry.isFile()) continue;
    const path = posix(root, abs);
    const info = await stat(abs);
    const sha256 = await hashFile(abs, 'sha256', 'hex');
    files.push({ path, size: info.size, sha256 });
    if (isNativeBinary(path, await headerOf(abs))) nativeBinaries.push(path);
  }
}

async function hostsUnder(root, subdir) {
  const dir = join(root, subdir);
  const found = [];
  const entries = await walkJs(dir).catch((error) => (error.code === 'ENOENT' ? [] : Promise.reject(error)));
  for (const file of entries) found.push(...hostsInSource(await readFile(file, 'utf8')));
  return found;
}

async function walkJs(dir, out = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const abs = join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) await walkJs(abs, out);
    else if (entry.isFile() && SCRIPT.test(entry.name)) out.push(abs);
  }
  return out;
}

export async function collectInventory(root) {
  const files = [];
  const nativeBinaries = [];
  await walkFiles(root, root, files, nativeBinaries);
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  nativeBinaries.sort();
  let pkg;
  try {
    pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  } catch (error) {
    throw new BuildError(`Could not read ${join(root, 'package.json')}: ${error.message}`);
  }
  const hosts = [...new Set([...(await hostsUnder(root, 'out/main')), ...(await hostsUnder(root, 'out/preload'))])].sort();
  return {
    files,
    nativeBinaries,
    dependencies: sortedMap(pkg.dependencies),
    optionalDependencies: sortedMap(pkg.optionalDependencies),
    hosts,
  };
}

export function diffInventory(current, previous) {
  if (!previous) return { hasBaseline: false, review: [], info: [] };
  const review = [];
  const info = [];

  const previousNatives = new Set(previous.nativeBinaries ?? []);
  const currentNatives = new Set(current.nativeBinaries ?? []);
  for (const path of [...currentNatives].sort()) {
    if (!previousNatives.has(path)) review.push({ kind: 'native', change: 'added', path });
  }
  for (const path of [...previousNatives].sort()) {
    if (!currentNatives.has(path)) info.push({ kind: 'native', change: 'removed', path });
  }

  for (const field of ['dependencies', 'optionalDependencies']) {
    const before = previous[field] ?? {};
    const after = current[field] ?? {};
    for (const name of Object.keys(after).sort()) {
      if (!(name in before)) review.push({ kind: field, change: 'added', name, version: after[name] });
      else if (before[name] !== after[name]) review.push({ kind: field, change: 'changed', name, from: before[name], to: after[name] });
    }
    for (const name of Object.keys(before).sort()) {
      if (!(name in after)) info.push({ kind: field, change: 'removed', name, version: before[name] });
    }
  }

  const previousHosts = new Set(previous.hosts ?? []);
  const currentHosts = new Set(current.hosts ?? []);
  for (const host of [...currentHosts].sort()) {
    if (!previousHosts.has(host)) review.push({ kind: 'host', change: 'added', host });
  }
  for (const host of [...previousHosts].sort()) {
    if (!currentHosts.has(host)) info.push({ kind: 'host', change: 'removed', host });
  }
  return { hasBaseline: true, review, info };
}

function formatItem(item) {
  if (item.kind === 'native') {
    return item.change === 'added' ? `new native binary ${item.path}` : `removed native binary ${item.path}`;
  }
  if (item.kind === 'host') return item.change === 'added' ? `new host ${item.host}` : `removed host ${item.host}`;
  const label = item.kind === 'optionalDependencies' ? 'optional dependency' : 'dependency';
  if (item.change === 'added') return `new ${label} ${item.name}@${item.version}`;
  if (item.change === 'removed') return `removed ${label} ${item.name}@${item.version}`;
  return `changed ${label} ${item.name} ${item.from} -> ${item.to}`;
}

export function formatInventoryDiff(diff) {
  const lines = [];
  for (const item of diff.review) lines.push(formatItem(item));
  if (diff.info.length) {
    lines.push('info:');
    for (const item of diff.info) lines.push(formatItem(item));
  }
  return lines.join('\n');
}

export function decideInventory(diff, { acceptReview = false, baselineFile } = {}) {
  if (!diff.hasBaseline) {
    return {
      id: 'inventory',
      status: 'warn',
      summary: `no baseline yet${baselineFile ? ` (${baselineFile})` : ''}; this build is recorded if it succeeds`,
      details: diff,
    };
  }
  const text = formatInventoryDiff(diff);
  if (diff.review.length) {
    const lead = acceptReview ? 'accepted with --accept-review' : 'needs review (--accept-review to continue)';
    return { id: 'inventory', status: 'review', summary: `${lead}\n${text}`, details: diff };
  }
  return {
    id: 'inventory',
    status: 'pass',
    summary: text ? `matches the baseline\n${text}` : 'matches the baseline',
    details: diff,
  };
}

export function defaultStateDir(env = process.env, home = homedir()) {
  const base = env.XDG_STATE_HOME || join(home, '.local', 'state');
  return join(base, 'linear-desktop-linux');
}

// Kept out of the download cache: wiping .cache must not look like a first run.
export function baselinePath(stateDir, arch) {
  return join(stateDir, 'baselines', `linear-${arch}.json`);
}

export function baselineDocument({ arch, linearVersion, authenticodeSerial, inventory }) {
  return {
    arch,
    linearVersion,
    authenticodeSerial: authenticodeSerial ?? null,
    files: inventory.files,
    nativeBinaries: inventory.nativeBinaries,
    dependencies: inventory.dependencies,
    optionalDependencies: inventory.optionalDependencies,
    hosts: inventory.hosts,
  };
}
