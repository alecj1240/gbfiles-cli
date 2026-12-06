#!/usr/bin/env node
/**
 * End-to-end GB Files benchmark, driven through the gbfiles CLI.
 *
 * It creates a file of random bytes, uploads it, kills the upload partway (SIGKILL, like a
 * crash or a closed laptop), resumes it, downloads the result, kills the download partway,
 * resumes and verifies every chunk's SHA-256, compares the whole file's SHA-256 with the
 * original, deletes the transfer, and checks it's gone. Results are written as JSON.
 *
 *   node scripts/benchmark.mjs --size 10GB
 *   node scripts/benchmark.mjs --size 1TB --api https://gbfiles.com --out results.json
 *
 * Against https://gbfiles.com the CLI prints a Stripe Checkout link and waits for payment, like
 * any transfer. Against a local development server (npm run dev) payment is skipped.
 *
 * Options:
 *   --size <n>            File size: 500MB, 10GB, 1TB (decimal units). Default 1GB.
 *   --api <url>           Service URL. Default $GBFILES_API_URL or https://gbfiles.com.
 *   --interrupt-at <0-1>  Kill the upload and the download at this fraction. Default 0.4.
 *   --label <text>        Free-text note saved in the results (for example the connection).
 *   --out <file>          Where to write the results JSON. Default ./gbfiles-benchmark-<date>.json.
 *   --dir <dir>           Working directory for the test file. Default a new temp directory.
 *   --keep                Keep the test files afterwards.
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.resolve(here, '../dist/index.js');

function parseArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) flags[key] = true;
    else flags[key] = argv[++i];
  }
  return flags;
}

function parseSize(text) {
  const m = String(text).trim().match(/^(\d+(?:\.\d+)?)\s*(B|KB|MB|GB|TB)?$/i);
  if (!m) throw new Error(`Can't read size "${text}". Use something like 500MB, 10GB or 1TB.`);
  const unit = { B: 1, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 }[(m[2] ?? 'B').toUpperCase()];
  return Math.round(Number(m[1]) * unit);
}

const fmt = (bytes) => {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = bytes;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${units[i]}`;
};
const secs = (ms) => Math.round(ms / 100) / 10;
const mbps = (bytes, ms) => (ms > 0 ? Math.round(((bytes * 8) / (ms / 1000) / 1e6) * 10) / 10 : null);
const log = (msg) => process.stderr.write(`${msg}\n`);

async function writeRandomFile(file, size) {
  const hash = crypto.createHash('sha256');
  const block = Buffer.allocUnsafe(64 * 1024 * 1024);
  const fh = await fsp.open(file, 'w');
  try {
    let written = 0;
    while (written < size) {
      const n = Math.min(block.length, size - written);
      const view = block.subarray(0, n);
      crypto.randomFillSync(view);
      hash.update(view);
      await fh.write(view, 0, n);
      written += n;
    }
  } finally {
    await fh.close();
  }
  return hash.digest('hex');
}

async function sha256File(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 16 * 1024 * 1024 })) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * Runs the CLI with --json and calls onEvent for each JSON line. onEvent may return 'kill' to
 * SIGKILL the process. Resolves with the exit code and whether we killed it.
 */
function runCli(args, env, { onEvent, poll } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args, '--json'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let killed = false;
    let buffer = '';
    let stderr = '';
    const kill = () => {
      if (!killed) {
        killed = true;
        child.kill('SIGKILL');
      }
    };
    child.stdout.on('data', (d) => {
      buffer += d;
      let nl;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event.event === 'checkout') log(`  Pay to start the upload: ${event.checkoutUrl}`);
        if (onEvent?.(event) === 'kill') kill();
      }
    });
    child.stderr.on('data', (d) => (stderr += d));
    const timer = poll ? setInterval(() => poll() === 'kill' && kill(), 200) : null;
    child.on('error', reject);
    child.on('close', (code) => {
      if (timer) clearInterval(timer);
      if (!killed && code !== 0) reject(new Error(`gbfiles ${args[0]} failed (exit ${code}): ${stderr.trim().slice(-500)}`));
      else resolve({ code, killed });
    });
  });
}

async function api(base, pathname, { method = 'GET', token } = {}) {
  const res = await fetch(new URL(pathname, base), {
    method,
    headers: { ...(token ? { 'X-Upload-Token': token } : {}), 'User-Agent': 'gbfiles-benchmark' },
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {}
  return { status: res.status, data };
}

async function main() {
  const flags = parseArgs(process.argv.slice(2));
  const size = parseSize(flags.size ?? '1GB');
  const base = String(flags.api ?? process.env.GBFILES_API_URL ?? 'https://gbfiles.com').replace(/\/$/, '');
  const cut = Number(flags['interrupt-at'] ?? 0.4);
  if (!(cut > 0 && cut < 1)) throw new Error('--interrupt-at must be between 0 and 1.');
  if (!fs.existsSync(CLI)) throw new Error(`Build the CLI first (npm run build). Missing ${CLI}`);

  const dir = flags.dir ? path.resolve(String(flags.dir)) : await fsp.mkdtemp(path.join(os.tmpdir(), 'gbfiles-bench-'));
  await fsp.mkdir(dir, { recursive: true });
  const env = { GBFILES_API_URL: base, GBFILES_STATE_DIR: path.join(dir, 'state') };
  const source = path.join(dir, 'benchmark.bin');
  const downloads = path.join(dir, 'download');
  const startedAt = new Date();
  const results = {
    tool: 'gbfiles benchmark',
    startedAt: startedAt.toISOString(),
    api: base,
    label: flags.label ? String(flags.label) : null,
    machine: {
      platform: `${os.platform()} ${os.release()}`,
      arch: os.arch(),
      cpu: os.cpus()[0]?.model ?? 'unknown',
      cores: os.cpus().length,
      node: process.version,
    },
    cli: { version: null, concurrency: 4 },
    file: { sizeBytes: size, sha256: null },
    upload: {},
    download: {},
    checks: {},
  };
  let transferId = null;
  let uploadToken = null;

  try {
    log(`Creating a ${fmt(size)} file of random bytes in ${dir}`);
    results.file.sha256 = await writeRandomFile(source, size);

    // Upload, then kill it partway.
    log(`Uploading to ${base}, will kill the CLI at ${Math.round(cut * 100)}%`);
    let paidAt = null;
    let lastProgress = 0;
    let killedAt = null;
    let finishedEarly = false;
    await runCli(['send', source, '--no-open', '--title', 'GB Files benchmark'], env, {
      onEvent: (e) => {
        if (e.event === 'created') transferId = e.transferId;
        if (e.event === 'paid' || (e.event === 'progress' && !paidAt)) paidAt ??= Date.now();
        if (e.event === 'progress') {
          lastProgress = e.uploadedBytes;
          if (e.uploadedBytes >= size * cut) {
            killedAt = Date.now();
            return 'kill';
          }
        }
        if (e.event === 'ready') finishedEarly = true;
      },
    });
    if (finishedEarly) throw new Error('The upload finished before it could be interrupted. Use a bigger --size.');
    if (!transferId || !killedAt) throw new Error('The upload never reached the interruption point.');
    const state = JSON.parse(await fsp.readFile(path.join(env.GBFILES_STATE_DIR, `${transferId}.json`), 'utf8'));
    uploadToken = state.uploadToken;
    results.cli.version = (await fsp.readFile(CLI, 'utf8')).match(/const VERSION = '([^']+)'/)?.[1] ?? null;

    const before = await api(base, `/v1/transfers/${transferId}/status`, { token: uploadToken });
    const kept = before.data?.transfer?.uploadedBytes ?? 0;
    const chunkSize = before.data?.files?.[0]?.chunkSizeBytes ?? null;
    results.file.chunkSizeBytes = chunkSize;
    results.file.chunkCount = before.data?.files?.[0]?.chunkCount ?? null;
    results.upload.killedAtReportedBytes = lastProgress;
    results.upload.bytesKeptOnServerAfterKill = kept;
    results.upload.firstRun = { bytes: kept, seconds: secs(killedAt - paidAt), mbps: mbps(kept, killedAt - paidAt) };
    log(`  Killed at ${fmt(lastProgress)}. The server kept ${fmt(kept)}.`);

    // Resume.
    log('Resuming with `gbfiles resume`');
    const resumeStart = Date.now();
    let lastByteAt = null;
    let shareUrl = null;
    await runCli(['resume', transferId], env, {
      onEvent: (e) => {
        if (e.event === 'progress') lastByteAt = Date.now();
        if (e.event === 'ready') shareUrl = e.shareUrl;
      },
    });
    const readyAt = Date.now();
    if (!shareUrl) throw new Error('Resume finished without a share link.');
    const resent = size - kept;
    lastByteAt ??= readyAt;
    results.upload.resumedRun = { bytes: resent, seconds: secs(lastByteAt - resumeStart), mbps: mbps(resent, lastByteAt - resumeStart) };
    results.upload.finalizeSeconds = secs(readyAt - lastByteAt);
    results.upload.resumedFromByte = kept;
    const activeMs = killedAt - paidAt + (lastByteAt - resumeStart);
    results.upload.overall = { seconds: secs(activeMs), mbps: mbps(size, activeMs) };
    log(`  Ready: ${shareUrl}`);

    // Download, then kill it partway by watching the file grow.
    log(`Downloading, will kill the CLI at ${Math.round(cut * 100)}%`);
    const dest = path.join(downloads, path.basename(source));
    const dlStart = Date.now();
    let dlKilledAt = null;
    await runCli(['download', shareUrl, '--out', downloads], env, {
      poll: () => {
        const have = fs.existsSync(dest) ? fs.statSync(dest).size : 0;
        if (have >= size * cut) {
          dlKilledAt = Date.now();
          return 'kill';
        }
      },
    });
    if (!dlKilledAt) throw new Error('The download finished before it could be interrupted. Use a bigger --size.');
    const partial = fs.statSync(dest).size;
    results.download.firstRun = { bytes: partial, seconds: secs(dlKilledAt - dlStart), mbps: mbps(partial, dlKilledAt - dlStart) };
    log(`  Killed at ${fmt(partial)} on disk.`);

    log('Resuming with `gbfiles download --verify`');
    const dl2Start = Date.now();
    let verified = null;
    await runCli(['download', shareUrl, '--out', downloads, '--verify'], env, {
      onEvent: (e) => {
        if (e.event === 'downloaded') verified = e.verified;
      },
    });
    const dl2End = Date.now();
    results.download.resumedFromByte = partial;
    results.download.resumedRun = { bytes: size - partial, seconds: secs(dl2End - dl2Start), mbps: mbps(size - partial, dl2End - dl2Start) };
    results.checks.everyChunkSha256Verified = verified === true;

    log('Comparing the SHA-256 of the whole file');
    const downloadedSha = await sha256File(dest);
    results.checks.downloadedSha256 = downloadedSha;
    results.checks.wholeFileSha256Matches = downloadedSha === results.file.sha256;
    results.checks.downloadedSizeMatches = fs.statSync(dest).size === size;
  } finally {
    if (transferId && uploadToken) {
      const del = await api(base, `/v1/transfers/${transferId}`, { method: 'DELETE', token: uploadToken });
      const after = await api(base, `/v1/transfers/${transferId}/manifest.json`);
      results.checks.deletedAfterTest = del.status === 200 && after.status !== 200;
      results.checks.manifestStatusAfterDelete = after.status;
    }
    if (!flags.keep) await fsp.rm(dir, { recursive: true, force: true });
  }

  results.finishedAt = new Date().toISOString();
  results.passed =
    results.checks.everyChunkSha256Verified === true &&
    results.checks.wholeFileSha256Matches === true &&
    results.checks.downloadedSizeMatches === true &&
    results.checks.deletedAfterTest === true &&
    results.upload.bytesKeptOnServerAfterKill > 0;

  const out = path.resolve(String(flags.out ?? `gbfiles-benchmark-${startedAt.toISOString().slice(0, 10)}.json`));
  await fsp.writeFile(out, `${JSON.stringify(results, null, 2)}\n`);
  log(`\n${results.passed ? 'PASSED' : 'FAILED'}. Results: ${out}`);
  log(`  Upload ${fmt(size)}: ${results.upload.overall.mbps} Mbps overall, ${fmt(results.upload.bytesKeptOnServerAfterKill)} kept after the kill`);
  log(`  Download resumed at ${fmt(results.download.resumedFromByte)}; chunk hashes ${results.checks.everyChunkSha256Verified ? 'verified' : 'NOT verified'}; whole-file SHA-256 ${results.checks.wholeFileSha256Matches ? 'matches' : 'DOES NOT match'}`);
  process.exitCode = results.passed ? 0 : 1;
}

main().catch((err) => {
  log(`Benchmark failed: ${err instanceof Error ? err.message : err}`);
  process.exitCode = 1;
});
