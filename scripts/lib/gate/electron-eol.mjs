// endoflife.date says whether Linear's Electron major is still supported.
// Unreachable or unreadable data fails the build: an update we could not
// check is not treated as fine. --electron-patch latest still goes through
// Electron's published SHASUMS256.txt (fetchElectron).

import { createRequire } from 'node:module';
import { BuildError, fetchText as fetchTextDefault, log } from '../util.mjs';

const require = createRequire(import.meta.url);
const { compareVersions } = require('../../../src/app/release-feed.js');

export function electronReleaseUrl(major) {
  return `https://endoflife.date/api/v1/products/electron/releases/${encodeURIComponent(major)}`;
}

export function isStrictVersion(version) {
  return /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version);
}

function closed({ version, summary, url }) {
  return {
    id: 'electron-eol',
    status: 'fail',
    summary,
    details: { linearElectronVersion: version, electronVersion: version, ...(url ? { url } : {}) },
  };
}

export function parseElectronRelease(payload) {
  const result = payload?.result;
  if (!result || typeof result.isEol !== 'boolean' || typeof result.latest?.name !== 'string' || result.latest.name === '') {
    throw new BuildError('endoflife.date returned an unexpected Electron release document');
  }
  return {
    name: result.name == null ? '' : String(result.name),
    isEol: result.isEol,
    eolFrom: result.eolFrom ?? null,
    latest: result.latest.name,
  };
}

export function decideElectronEol({ linearVersion, release, patch }) {
  if (!isStrictVersion(linearVersion)) {
    return closed({ version: linearVersion, summary: `Electron version ${linearVersion} is not x.y.z` });
  }
  const major = linearVersion.split('.')[0];
  if (release.name !== major) {
    return closed({
      version: linearVersion,
      summary: `endoflife.date returned major ${release.name || 'missing'} for Electron ${major}`,
    });
  }
  const latestMajor = isStrictVersion(release.latest) ? release.latest.split('.')[0] : '';
  if (latestMajor !== major) {
    return closed({
      version: linearVersion,
      summary: `endoflife.date latest ${release.latest || 'missing'} is not an Electron ${major} x.y.z release`,
    });
  }
  const details = {
    linearElectronVersion: linearVersion,
    latest: release.latest,
    isEol: release.isEol,
    eolFrom: release.eolFrom,
    electronVersion: linearVersion,
  };
  if (release.isEol) {
    const since = release.eolFrom ? ` (since ${release.eolFrom})` : '';
    return {
      id: 'electron-eol',
      status: 'fail',
      summary: `Electron ${linearVersion} is end of life${since}`,
      details,
    };
  }
  const newer = compareVersions(release.latest, linearVersion) > 0;
  if (!newer) {
    return { id: 'electron-eol', status: 'pass', summary: `Electron ${linearVersion} is supported`, details };
  }
  const useLatest = patch === 'latest';
  details.electronVersion = useLatest ? release.latest : linearVersion;
  const summary = useLatest
    ? `Linear ships Electron ${linearVersion}; building ${release.latest} (--electron-patch latest)`
    : `Linear ships Electron ${linearVersion}; ${release.latest} is newer`;
  return { id: 'electron-eol', status: 'warn', summary, details };
}

export async function checkElectronEol({ version, patch, fetchText = fetchTextDefault }) {
  if (!isStrictVersion(version)) {
    return closed({ version, summary: `Electron version ${version} is not x.y.z` });
  }
  const major = version.split('.')[0];
  const url = electronReleaseUrl(major);
  log(`checking Electron ${version} against endoflife.date`);
  let text;
  try {
    text = await fetchText(url);
  } catch (error) {
    return {
      id: 'electron-eol',
      status: 'fail',
      summary: `could not fetch Electron end-of-life data for ${version}: ${error.message}`,
      details: { linearElectronVersion: version, electronVersion: version, url },
    };
  }
  let release;
  try {
    release = parseElectronRelease(JSON.parse(text));
  } catch (error) {
    return {
      id: 'electron-eol',
      status: 'fail',
      summary: `could not read Electron end-of-life data for ${version}: ${error.message}`,
      details: { linearElectronVersion: version, electronVersion: version, url },
    };
  }
  return decideElectronEol({ linearVersion: version, release, patch });
}
