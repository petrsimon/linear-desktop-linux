import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const USER_AGENT = 'linear-desktop-linux';

// Expected failures with a message meant for the user (no stack trace).
export class BuildError extends Error {}

export function log(message) {
  process.stderr.write(`[linear-linux] ${message}\n`);
}

export async function hashFile(file, algorithm, encoding) {
  const hash = createHash(algorithm);
  await pipeline(createReadStream(file), hash);
  return hash.digest(encoding);
}

export async function fetchText(url) {
  const response = await fetch(url, { headers: { 'user-agent': USER_AGENT } });
  if (!response.ok) throw new BuildError(`GET ${url} failed: HTTP ${response.status}`);
  return response.text();
}

const DOWNLOAD_ATTEMPTS = 3;

function retryable(message) {
  const error = new BuildError(message);
  error.retryable = true;
  return error;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 1s, then 2s. A new connection each time: Node's fetch (undici) has aborted
// a long HTTP/2 body with `TypeError: terminated`, and retrying immediately
// can hit the same broken stream.
export function downloadBackoffMs(failedAttempt) {
  return 1000 * 2 ** (failedAttempt - 1);
}

// Writes through a .part file so an interrupted download never leaves a
// truncated file behind. `sleep` and `backoffMs` are test overrides.
export async function download(
  url,
  dest,
  { attempts = DOWNLOAD_ATTEMPTS, sleep: wait = sleep, backoffMs = downloadBackoffMs } = {},
) {
  log(`downloading ${url}`);
  await mkdir(dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      await receive(url, part);
      await rename(part, dest);
      return;
    } catch (error) {
      lastError = error;
      if (!error.retryable || attempt === attempts) break;
      const pause = backoffMs(attempt);
      log(`download failed (${error.message}); retrying in ${pause}ms (${attempt + 1}/${attempts})`);
      await wait(pause);
    } finally {
      await rm(part, { force: true });
    }
  }
  throw lastError;
}

async function receive(url, part) {
  let response;
  try {
    response = await fetch(url, { headers: { 'user-agent': USER_AGENT } });
  } catch (error) {
    throw retryable(`GET ${url} failed: ${error.message}`);
  }
  if (response.status >= 500) {
    await response.body?.cancel().catch(() => {});
    throw retryable(`GET ${url} failed: HTTP ${response.status}`);
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new BuildError(`GET ${url} failed: HTTP ${response.status}`);
  }

  // Missing Content-Length is normal (chunked responses). Number(null) is 0,
  // which would look like a truncated body.
  const declared = response.headers.get('content-length');
  const expected = declared == null ? null : Number(declared);
  let received = 0;
  const short = () => expected != null && Number.isInteger(expected) && expected >= 0 && received !== expected;
  const count = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      callback(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body), count, createWriteStream(part));
  } catch (error) {
    if (short()) throw retryable(`GET ${url} failed: truncated body (${received} of ${expected} bytes)`);
    throw retryable(`GET ${url} failed: ${error.message}`);
  }
  if (short()) throw retryable(`GET ${url} failed: truncated body (${received} of ${expected} bytes)`);
}

const execOptions = (env, cwd) => ({ maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...env }, cwd });

// Runs a command, failing with its stderr. Throws a BuildError when the
// command isn't installed.
export async function run(cmd, args, { env, cwd } = {}) {
  try {
    await execFileAsync(cmd, args, execOptions(env, cwd));
  } catch (error) {
    if (error.code === 'ENOENT') throw new BuildError(`"${cmd}" is required but not installed`);
    throw new BuildError(`${cmd} ${args.join(' ')} failed:\n${error.stderr?.toString().trim() || error.message}`);
  }
}

// Like run(), but a non-zero status is returned instead of thrown. Scanners
// report findings that way, and the caller decides what they mean. A missing
// command is still a BuildError, with code ENOENT so the gate can name it.
export async function capture(cmd, args, { env, cwd } = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, execOptions(env, cwd));
    return { code: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
  } catch (error) {
    if (error.code === 'ENOENT') {
      const missing = new BuildError(`"${cmd}" is required but not installed`);
      missing.code = 'ENOENT';
      throw missing;
    }
    if (typeof error.code === 'number') {
      return { code: error.code, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') };
    }
    throw new BuildError(`${cmd} ${args.join(' ')} failed: ${error.message}`);
  }
}
