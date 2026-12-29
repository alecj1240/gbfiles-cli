#!/usr/bin/env node
/**
 * gbfiles: store files and get links with an account, or send up to 5 TB without one.
 * Paid transfers are resumable both ways and SHA-256 verified, at one fixed price each.
 */
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { downloadFile, inbox, isFileRef, listFiles, login, logout, removeFile, upload, type Tools } from './files.js';

const VERSION = '1.2.0';
const DEFAULT_API = process.env.GBFILES_API_URL || 'https://gbfiles.com';
const STATE_DIR = process.env.GBFILES_STATE_DIR || path.join(os.homedir(), '.gbfiles', 'transfers');
/** A connection can stall without erroring. These limits turn a stall into a retry instead of a hang. */
const API_TIMEOUT_MS = 60_000;
/** Abort a download that has received no bytes for this long, then resume it with a Range request. */
const DOWNLOAD_IDLE_MS = 60_000;
/** A chunk upload gets at least 5 minutes, or as long as it takes at 256 KB/s, whichever is longer. */
const chunkUploadTimeoutMs = (bytes: number) => Math.max(300_000, Math.ceil(bytes / 262_144) * 1000);

/* ------------------------------------------------------------------------- */
/* Args & output                                                             */
/* ------------------------------------------------------------------------- */

type Flags = Record<string, string | boolean>;

function parseArgs(argv: string[]) {
  const positional: string[] = [];
  const flags: Flags = {};
  const booleans = new Set(['json', 'help', 'h', 'open', 'no-open', 'verify', 'version', 'v', 'private', 'public', 'wait']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--') || (arg.startsWith('-') && arg.length === 2)) {
      const raw = arg.replace(/^--?/, '');
      const eq = raw.indexOf('=');
      if (eq >= 0) {
        flags[raw.slice(0, eq)] = raw.slice(eq + 1);
        continue;
      }
      const next = argv[i + 1];
      if (booleans.has(raw) || next === undefined || next.startsWith('-')) {
        flags[raw] = true;
      } else {
        flags[raw] = next;
        i++;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

const str = (flags: Flags, ...names: string[]) => {
  for (const n of names) if (typeof flags[n] === 'string') return flags[n] as string;
  return undefined;
};

let JSON_MODE = false;
/** Human output goes to stderr in --json mode so stdout stays machine-readable. */
function say(msg: string) {
  (JSON_MODE ? process.stderr : process.stdout).write(`${msg}\n`);
}
function emit(obj: Record<string, unknown>) {
  if (JSON_MODE) process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1000)), units.length - 1);
  const v = bytes / Math.pow(1000, i);
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${units[i]}`;
}

function formatDuration(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '—';
  if (sec < 60) return `${Math.round(sec)}s`;
  if (sec < 3600) return `${Math.round(sec / 60)}m`;
  return `${Math.floor(sec / 3600)}h ${Math.round((sec % 3600) / 60)}m`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function api<T>(
  base: string,
  pathname: string,
  init: RequestInit & { token?: string } = {}
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
  if (init.token) headers['X-Upload-Token'] = init.token;
  if (init.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  headers['User-Agent'] = `gbfiles-cli/${VERSION}`;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const res = await fetch(`${base}${pathname}`, { ...init, headers, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
      if (res.status >= 500 || res.status === 429) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json().catch(() => ({}))) as T;
      return { status: res.status, data };
    } catch (err) {
      lastErr = err;
      await sleep(Math.min(1000 * 2 ** attempt, 15_000));
    }
  }
  throw new Error(`Request to ${pathname} failed: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

function openInBrowser(url: string) {
  const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Printing the URL is enough.
  }
}

/* ------------------------------------------------------------------------- */
/* Local state (so any crash can resume)                                     */
/* ------------------------------------------------------------------------- */

interface LocalFile {
  absPath: string;
  relativePath: string;
  sizeBytes: number;
}

interface TransferState {
  api: string;
  idempotencyKey: string;
  transferId?: string;
  uploadToken?: string;
  checkoutUrl?: string | null;
  priceLabel?: string;
  title?: string;
  files: Array<LocalFile & { id?: string }>;
  createdAt: string;
  shareUrl?: string;
}

async function saveState(state: TransferState) {
  await fsp.mkdir(STATE_DIR, { recursive: true, mode: 0o700 });
  const name = state.transferId ?? `pending-${state.idempotencyKey}`;
  await fsp.writeFile(path.join(STATE_DIR, `${name}.json`), JSON.stringify(state, null, 2), { mode: 0o600 });
  if (state.transferId) await fsp.rm(path.join(STATE_DIR, `pending-${state.idempotencyKey}.json`), { force: true });
}

async function loadStates(): Promise<TransferState[]> {
  try {
    const names = await fsp.readdir(STATE_DIR);
    const states = await Promise.all(
      names
        .filter((n) => n.endsWith('.json'))
        .map(async (n) => JSON.parse(await fsp.readFile(path.join(STATE_DIR, n), 'utf8')) as TransferState)
    );
    return states.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  } catch {
    return [];
  }
}

async function removeState(state: TransferState) {
  if (state.transferId) await fsp.rm(path.join(STATE_DIR, `${state.transferId}.json`), { force: true });
  await fsp.rm(path.join(STATE_DIR, `pending-${state.idempotencyKey}.json`), { force: true });
}

/* ------------------------------------------------------------------------- */
/* Collecting files                                                          */
/* ------------------------------------------------------------------------- */

const SKIP = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

async function collectFiles(inputs: string[]): Promise<LocalFile[]> {
  const out: LocalFile[] = [];
  for (const input of inputs) {
    const abs = path.resolve(input);
    const stat = await fsp.stat(abs).catch(() => null);
    if (!stat) throw new Error(`Not found: ${input}`);
    if (stat.isFile()) {
      if (stat.size === 0) throw new Error(`Empty files can't be sent: ${input}`);
      out.push({ absPath: abs, relativePath: path.basename(abs), sizeBytes: stat.size });
    } else if (stat.isDirectory()) {
      const root = path.basename(abs);
      const walk = async (dir: string) => {
        const entries = await fsp.readdir(dir, { withFileTypes: true });
        for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
          if (SKIP.has(e.name)) continue;
          const p = path.join(dir, e.name);
          if (e.isDirectory()) await walk(p);
          else if (e.isFile()) {
            const s = await fsp.stat(p);
            // Empty files can't be uploaded as chunks; skip them inside folders.
            if (s.size > 0) {
              out.push({
                absPath: p,
                relativePath: path.posix.join(root, path.relative(abs, p).split(path.sep).join('/')),
                sizeBytes: s.size,
              });
            }
          }
        }
      };
      await walk(abs);
    }
  }
  if (!out.length) throw new Error('No files to send.');
  if (out.length > 5000) throw new Error(`${out.length} files is over the 5,000-file limit per transfer. Zip some of them first.`);
  const seen = new Set<string>();
  for (const f of out) {
    if (seen.has(f.relativePath)) throw new Error(`Two files would both be named "${f.relativePath}". Rename one or send them separately.`);
    seen.add(f.relativePath);
  }
  return out;
}

/* ------------------------------------------------------------------------- */
/* Upload                                                                    */
/* ------------------------------------------------------------------------- */

interface StatusFile {
  id: string;
  relativePath: string;
  filename: string;
  sizeBytes: number;
  chunkSizeBytes: number;
  chunkCount: number;
  missingChunkIndices: number[];
}
interface StatusResponse {
  transfer: { id: string; status: string; totalBytes: number; uploadedBytes: number; expiresAt: string };
  shareUrl: string | null;
  files: StatusFile[];
  error?: string;
}

async function readChunk(fh: fsp.FileHandle, start: number, length: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await fh.read(buf, offset, length - offset, start + offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  if (offset !== length) throw new Error('A file changed size while uploading. Re-run with the original file.');
  return buf;
}

async function getStatus(state: TransferState): Promise<StatusResponse> {
  const { status, data } = await api<StatusResponse>(state.api, `/v1/transfers/${state.transferId}/status`, {
    token: state.uploadToken!,
  });
  if (status === 401) throw new Error('This transfer no longer accepts uploads (unknown ID or token).');
  if (status !== 200) throw new Error(`Could not load transfer status (HTTP ${status}).`);
  return data;
}

/** Stripe checkout links expire after 24 hours, so waiting longer can't succeed. */
const PAYMENT_WAIT_MS = 24 * 60 * 60_000;
/** Check every 3 seconds for this long, then every 15. */
const PAYMENT_FAST_POLL_MS = 5 * 60_000;

async function waitForPayment(state: TransferState, flags: Flags) {
  let st = await getStatus(state);
  if (st.transfer.status !== 'awaiting_payment') return st;
  if (!state.checkoutUrl) throw new Error('This transfer is unpaid and its checkout link is gone. Start a new transfer.');
  say(`\nPay ${state.priceLabel ?? ''} to start the upload:\n  ${state.checkoutUrl}\n`);
  emit({ event: 'checkout', transferId: state.transferId, checkoutUrl: state.checkoutUrl, price: state.priceLabel });
  if (flags.open || (!flags['no-open'] && !JSON_MODE && process.stdout.isTTY)) openInBrowser(state.checkoutUrl);
  say('Waiting for payment… (safe to Ctrl-C; run `gbfiles resume` later)');
  const started = Date.now();
  while (st.transfer.status === 'awaiting_payment') {
    const waited = Date.now() - started;
    if (waited > PAYMENT_WAIT_MS) {
      throw new Error('No payment arrived within 24 hours, so the checkout link has expired. Start a new transfer.');
    }
    await sleep(waited < PAYMENT_FAST_POLL_MS ? 3000 : 15_000);
    st = await getStatus(state);
  }
  say('Payment confirmed.');
  emit({ event: 'paid', transferId: state.transferId });
  return st;
}

async function uploadMissing(state: TransferState, st: StatusResponse, concurrency: number) {
  const byRel = new Map(state.files.map((f) => [f.relativePath, f]));
  const jobs: Array<{ file: StatusFile; local: LocalFile; index: number }> = [];
  for (const f of st.files) {
    const local = byRel.get(f.relativePath);
    if (!local) throw new Error(`Missing local file for ${f.relativePath}.`);
    const stat = await fsp.stat(local.absPath).catch(() => null);
    if (!stat || stat.size !== f.sizeBytes) {
      throw new Error(`${local.absPath} is missing or changed size (expected ${f.sizeBytes} bytes).`);
    }
    for (const index of f.missingChunkIndices) jobs.push({ file: f, local, index });
  }
  if (!jobs.length) return;

  const total = st.transfer.totalBytes;
  let done = st.transfer.uploadedBytes;
  let sessionBytes = 0;
  const started = Date.now();
  const handles = new Map<string, Promise<fsp.FileHandle>>();
  const handleFor = (p: string) => {
    let h = handles.get(p);
    if (!h) {
      h = fsp.open(p, 'r');
      handles.set(p, h);
    }
    return h;
  };
  const tty = !JSON_MODE && process.stdout.isTTY;
  let lastEmit = 0;
  const progress = () => {
    const elapsed = (Date.now() - started) / 1000;
    const rate = sessionBytes / Math.max(elapsed, 0.5);
    if (tty) {
      const pct = ((done / total) * 100).toFixed(1);
      process.stdout.write(
        `\rUploading ${pct}%  ${formatBytes(done)} / ${formatBytes(total)}  ${formatBytes(rate)}/s  ${formatDuration((total - done) / rate)} left`.padEnd(90)
      );
    }
    if (JSON_MODE && Date.now() - lastEmit > 2000) {
      lastEmit = Date.now();
      emit({ event: 'progress', uploadedBytes: done, totalBytes: total });
    }
  };

  let cursor = 0;
  const worker = async () => {
    while (cursor < jobs.length) {
      const job = jobs[cursor++]!;
      const start = job.index * job.file.chunkSizeBytes;
      const length = Math.min(job.file.chunkSizeBytes, job.file.sizeBytes - start);
      for (let attempt = 0; ; attempt++) {
        try {
          const buf = await readChunk(await handleFor(job.local.absPath), start, length);
          const digest = crypto.createHash('sha256').update(buf).digest();
          const pre = await api<{ presignedUrl?: string; error?: string }>(
            state.api,
            `/v1/transfers/${state.transferId}/files/${job.file.id}/chunks/${job.index}/presign`,
            { method: 'POST', token: state.uploadToken! }
          );
          if (!pre.data.presignedUrl) throw new Error(`presign failed: ${pre.data.error ?? pre.status}`);
          const put = await fetch(pre.data.presignedUrl, {
            method: 'PUT',
            signal: AbortSignal.timeout(chunkUploadTimeoutMs(length)),
            body: new Uint8Array(buf),
            headers: {
              'Content-Type': 'application/octet-stream',
              // Storage recomputes SHA-256 and rejects mismatched bytes (400 BadDigest).
              'x-amz-checksum-sha256': digest.toString('base64'),
            },
          });
          if (!put.ok) throw new Error(`chunk upload failed (HTTP ${put.status})`);
          const complete = await api<{ ok?: boolean; error?: string }>(
            state.api,
            `/v1/transfers/${state.transferId}/files/${job.file.id}/chunks/${job.index}/complete`,
            {
              method: 'POST',
              token: state.uploadToken!,
              body: JSON.stringify({
                etag: put.headers.get('etag') ?? `"chunk-${job.index}"`,
                sha256: digest.toString('hex'),
                sizeBytes: length,
              }),
            }
          );
          if (!complete.data.ok) throw new Error(`checkpoint failed: ${complete.data.error ?? complete.status}`);
          done += length;
          sessionBytes += length;
          progress();
          break;
        } catch (err) {
          if (attempt >= 7) throw err;
          await sleep(Math.min(1000 * 2 ** attempt, 30_000) + Math.random() * 500);
        }
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, worker));
  } finally {
    for (const h of handles.values()) await (await h).close().catch(() => {});
    if (tty) process.stdout.write('\n');
  }
}

async function finalize(state: TransferState): Promise<string> {
  say('Finishing up…');
  const fin = await api<{ status?: string; shareUrl?: string; error?: string; message?: string }>(
    state.api,
    `/v1/transfers/${state.transferId}/finalize`,
    { method: 'POST', token: state.uploadToken!, body: '{}' }
  );
  if (fin.data.status === 'ready' && fin.data.shareUrl) return fin.data.shareUrl;
  if (fin.data.status !== 'assembling') {
    throw new Error(fin.data.message ?? fin.data.error ?? `Finalize failed (HTTP ${fin.status}).`);
  }
  for (;;) {
    await sleep(2000);
    const st = await getStatus(state);
    if (st.transfer.status === 'ready' && st.shareUrl) return st.shareUrl;
    if (st.transfer.status === 'failed') {
      throw new Error('Server-side assembly failed. Email support@gbfiles.com with the transfer ID.');
    }
  }
}

async function finish(state: TransferState, shareUrl: string) {
  state.shareUrl = shareUrl;
  await removeState(state);
  say(`\nReady: ${shareUrl}\nThe link works for 7 days, and downloads resume if they're interrupted.`);
  emit({ event: 'ready', transferId: state.transferId, shareUrl });
}

async function runTransfer(state: TransferState, flags: Flags) {
  const concurrency = Math.max(1, Math.min(8, Number(str(flags, 'concurrency') || '4')));
  let st = await waitForPayment(state, flags);
  if (st.transfer.status === 'ready' && st.shareUrl) return finish(state, st.shareUrl);
  if (st.transfer.status !== 'uploading' && st.transfer.status !== 'assembling') {
    throw new Error(`This transfer is ${st.transfer.status} and can't be resumed.`);
  }
  if (st.transfer.status === 'uploading') {
    await uploadMissing(state, st, concurrency);
    st = await getStatus(state);
    const missing = st.files.reduce((n, f) => n + f.missingChunkIndices.length, 0);
    if (missing) throw new Error(`${missing} chunk(s) still missing. Run \`gbfiles resume ${state.transferId}\`.`);
  }
  return finish(state, await finalize(state));
}

/* ------------------------------------------------------------------------- */
/* Commands                                                                  */
/* ------------------------------------------------------------------------- */

async function cmdSend(inputs: string[], flags: Flags, base: string) {
  const files = await collectFiles(inputs);
  const total = files.reduce((n, f) => n + f.sizeBytes, 0);
  const title = str(flags, 'title') ?? (inputs.length === 1 ? path.basename(path.resolve(inputs[0]!)) : undefined);
  say(`${files.length} file${files.length === 1 ? '' : 's'}, ${formatBytes(total)}`);

  const state: TransferState = {
    api: base,
    idempotencyKey: crypto.randomUUID(),
    files,
    createdAt: new Date().toISOString(),
    ...(title ? { title } : {}),
  };
  await saveState(state);

  const created = await api<{
    error?: string;
    message?: string;
    transfer?: { id: string };
    uploadToken?: string;
    checkoutUrl?: string | null;
    devPaymentAvailable?: boolean;
    tier?: { priceLabel: string };
    files?: Array<{ id: string; relativePath: string }>;
  }>(base, '/v1/transfers', {
    method: 'POST',
    // Retries inside api() reuse this key, so a flaky network can't create (or charge) twice.
    headers: { 'Idempotency-Key': state.idempotencyKey },
    body: JSON.stringify({
      title,
      password: str(flags, 'password'),
      recipientEmail: str(flags, 'to'),
      senderEmail: str(flags, 'from', 'notify'),
      files: files.map((f) => ({
        relativePath: f.relativePath,
        filename: path.basename(f.relativePath),
        sizeBytes: f.sizeBytes,
        contentType: 'application/octet-stream',
      })),
    }),
  });
  if (!created.data.transfer || !created.data.uploadToken) {
    await removeState(state);
    throw new Error(created.data.message ?? created.data.error ?? `Could not create the transfer (HTTP ${created.status}).`);
  }
  state.transferId = created.data.transfer.id;
  state.uploadToken = created.data.uploadToken;
  state.checkoutUrl = created.data.checkoutUrl ?? null;
  if (created.data.tier?.priceLabel) state.priceLabel = created.data.tier.priceLabel;
  for (const f of created.data.files ?? []) {
    const local = state.files.find((l) => l.relativePath === f.relativePath);
    if (local) local.id = f.id;
  }
  await saveState(state);
  if (created.data.devPaymentAvailable) {
    // Local development servers only; production rejects this.
    await api(base, `/v1/transfers/${state.transferId}/dev-pay`, { method: 'POST', token: state.uploadToken });
  }
  say(`Transfer ${state.transferId} created. Price: ${state.priceLabel ?? 'shown at checkout'}.`);
  emit({ event: 'created', transferId: state.transferId, price: state.priceLabel, totalBytes: total, fileCount: files.length });
  await runTransfer(state, flags);
}

async function cmdResume(id: string | undefined, flags: Flags) {
  const states = (await loadStates()).filter((s) => s.transferId);
  const state = id ? states.find((s) => s.transferId === id) : states[0];
  if (!state) throw new Error(id ? `No saved transfer ${id} in ${STATE_DIR}.` : 'No unfinished transfers to resume.');
  say(`Resuming ${state.transferId}${state.title ? ` (${state.title})` : ''}`);
  await runTransfer(state, flags);
}

async function cmdList() {
  const states = await loadStates();
  if (JSON_MODE) {
    for (const s of states) {
      emit({ transferId: s.transferId ?? null, title: s.title ?? null, files: s.files.length, createdAt: s.createdAt });
    }
    return;
  }
  if (!states.length) return say('No unfinished transfers.');
  for (const s of states) {
    const total = s.files.reduce((n, f) => n + f.sizeBytes, 0);
    say(`${s.transferId ?? '(not created)'}  ${s.title ?? s.files[0]?.relativePath ?? ''}  ${formatBytes(total)}  ${s.createdAt.slice(0, 16).replace('T', ' ')}`);
  }
}

interface ManifestFile {
  id: string;
  relativePath: string;
  sizeBytes: number;
  chunks: Array<{ index: number; sizeBytes: number; sha256: string | null }>;
}

async function cmdDownload(idOrUrl: string, flags: Flags, base: string) {
  const transferId = idOrUrl.match(/\/t\/([^/?#]+)/)?.[1] ?? idOrUrl;
  const outDir = path.resolve(str(flags, 'out', 'o') ?? '.');
  const password = str(flags, 'password');
  const manifest = await api<{ error?: string; locked?: boolean; files?: ManifestFile[] }>(
    base,
    `/v1/transfers/${transferId}/manifest.json`,
    { headers: password ? { 'X-Transfer-Password': password } : {} }
  );
  if (manifest.status === 403) throw new Error('Wrong password.');
  if (manifest.status === 404) throw new Error('This transfer does not exist or was deleted.');
  if (manifest.status === 410) throw new Error('This transfer has expired.');
  if (manifest.data.locked) throw new Error('This transfer is password-protected. Pass --password.');
  if (!manifest.data.files) throw new Error(manifest.data.error ?? `Could not load the transfer (HTTP ${manifest.status}).`);

  const tty = !JSON_MODE && process.stdout.isTTY;
  for (const file of manifest.data.files) {
    const dest = path.resolve(outDir, file.relativePath);
    if (!dest.startsWith(outDir + path.sep)) throw new Error(`Refusing unsafe path: ${file.relativePath}`);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const sizeOnDisk = async () => (fs.existsSync(dest) ? (await fsp.stat(dest)).size : 0);
    let have = await sizeOnDisk();
    if (have > file.sizeBytes) {
      await fsp.rm(dest);
      have = 0;
    }

    if (have < file.sizeBytes) {
      say(have ? `Resuming ${file.relativePath} at ${formatBytes(have)}` : `Downloading ${file.relativePath} (${formatBytes(file.sizeBytes)})`);
      const link = await api<{ downloadUrl?: string; error?: string }>(
        base,
        `/v1/transfers/${transferId}/files/${file.id}/download-url`,
        { method: 'POST', body: JSON.stringify(password ? { password } : {}) }
      );
      if (!link.data.downloadUrl) throw new Error(link.data.error ?? 'Could not get the download link.');
      for (let attempt = 0; have < file.sizeBytes; ) {
        const startedAt = have;
        const idle = new AbortController();
        let idleTimer: ReturnType<typeof setTimeout> | undefined;
        const resetIdle = () => {
          clearTimeout(idleTimer);
          idleTimer = setTimeout(() => idle.abort(new Error(`no data for ${DOWNLOAD_IDLE_MS / 1000}s`)), DOWNLOAD_IDLE_MS);
        };
        try {
          resetIdle();
          const res = await fetch(link.data.downloadUrl, {
            signal: idle.signal,
            headers: { 'User-Agent': `gbfiles-cli/${VERSION}`, ...(have ? { Range: `bytes=${have}-` } : {}) },
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          if (have && res.status !== 206) have = 0; // Range ignored: start the file over cleanly
          if (!res.body) throw new Error('empty response');
          const ws = fs.createWriteStream(dest, { flags: have ? 'a' : 'w' });
          try {
            for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
              resetIdle();
              if (!ws.write(chunk)) await new Promise<void>((r) => ws.once('drain', () => r()));
              have += chunk.length;
              if (tty) {
                process.stdout.write(`\r  ${((have / file.sizeBytes) * 100).toFixed(1)}%  ${formatBytes(have)} / ${formatBytes(file.sizeBytes)}`.padEnd(60));
              }
            }
          } finally {
            await new Promise<void>((resolve, reject) => ws.end((err?: Error | null) => (err ? reject(err) : resolve())));
          }
          attempt = 0;
        } catch (err) {
          have = await sizeOnDisk();
          // A stall or drop after real progress starts the retry count over: only give up
          // when attempts keep failing without receiving anything.
          if (have > startedAt) attempt = 0;
          if (++attempt > 7) throw err;
          say(`\n  Connection interrupted (${err instanceof Error ? err.message : err}). Resuming at ${formatBytes(have)}…`);
          await sleep(Math.min(1000 * 2 ** attempt, 30_000));
        } finally {
          clearTimeout(idleTimer);
        }
      }
      if (tty) process.stdout.write('\n');
    } else {
      say(`Already downloaded: ${file.relativePath}`);
    }

    let verified: boolean | null = null;
    if (flags.verify) {
      const bad = await verifyFile(dest, file.chunks);
      if (bad === null) say('  No SHA-256 hashes recorded for this file.');
      else if (bad.length) {
        throw new Error(`${file.relativePath} failed SHA-256 verification at chunk(s) ${bad.join(', ')}. Delete it and download again.`);
      } else {
        verified = true;
        say('  SHA-256 verified.');
      }
    }
    emit({ event: 'downloaded', path: dest, sizeBytes: file.sizeBytes, verified });
  }
  say(`\nSaved to ${outDir}`);
}

async function verifyFile(file: string, chunks: ManifestFile['chunks']): Promise<number[] | null> {
  if (!chunks.length || chunks.some((c) => !c.sha256)) return null;
  const fh = await fsp.open(file, 'r');
  const bad: number[] = [];
  try {
    let offset = 0;
    for (const c of [...chunks].sort((a, b) => a.index - b.index)) {
      const buf = await readChunk(fh, offset, c.sizeBytes);
      if (crypto.createHash('sha256').update(buf).digest('hex') !== c.sha256) bad.push(c.index);
      offset += c.sizeBytes;
    }
  } finally {
    await fh.close();
  }
  return bad;
}

async function cmdPricing(base: string) {
  const { data } = await api<{ tiers: Array<{ maxLabel: string; priceLabel: string; retentionDays: number }> }>(base, '/v1/pricing');
  if (JSON_MODE) return emit(data as unknown as Record<string, unknown>);
  say('GB Files large transfers: one payment per transfer, no subscription.\n');
  for (const t of data.tiers) say(`  Up to ${t.maxLabel.padEnd(7)} ${t.priceLabel.padStart(7)}   ${t.retentionDays}-day link`);
}

const HELP = `gbfiles ${VERSION}: store a file, get a link.

  gbfiles login                                Sign in through your browser
  gbfiles upload <file>...                     Upload files up to 5 GB each and get a link
  gbfiles files                                List your files
  gbfiles download <link-or-id>                Download a file
  gbfiles delete <file-id>                     Delete a file and its link
  gbfiles inbox create [title]                 Make a link where someone can send you files
  gbfiles inbox pull <id> [--wait]             Download what they sent
  gbfiles inbox list                           Show your upload links
  gbfiles inbox close <id>                     Stop a link taking files
  gbfiles logout                               Sign out on this computer

Upload options
  --private             Only your account can open the file
  --expires <time>      Delete it after this long, such as 30m, 24h or 7d
  --name <name>         Store it under another name

Inbox options
  --expires <time>      How long the link works (default 7d)
  --max-files <n>       How many files it takes (default 20, max 100)
  --public              Give each file a link anyone can open
  --wait                Wait until the first file arrives

Download options
  --out, -o <dir>       Where to save (default: current directory)

Global
  --json                Machine-readable events on stdout, one JSON object per line
  --version             Print the version

Set GBFILES_API_KEY to use an API key instead of signing in.
Docs: https://gbfiles.com/docs/files

To send one very large file without an account, run \`gbfiles help transfer\`.`;

const TRANSFER_HELP = `gbfiles ${VERSION}: one-time large transfers, up to 5 TB. Paid once, no account.

  gbfiles send <file-or-folder>...             Create a transfer, pay once, upload, get a link
  gbfiles resume [transfer-id]                 Continue an interrupted upload
  gbfiles list                                 Show unfinished uploads saved on this machine
  gbfiles download <link-or-id>                Download every file, resuming partial files
  gbfiles pricing                              Show prices

Send options
  --title <text>        Title shown to the recipient
  --to <email>          Email the link to the recipient when it's ready
  --from <email>        Email you when the transfer is first downloaded
  --password <pwd>      Require a password to download
  --concurrency <n>     Parallel chunk uploads (default 4, max 8)
  --no-open             Don't open the checkout page in a browser

Download options
  --out, -o <dir>       Where to save (default: current directory)
  --password <pwd>      Password for protected transfers
  --verify              Check every chunk against its SHA-256 after downloading

Progress is saved in ${STATE_DIR}; if anything stops it, run \`gbfiles resume\`.
Docs: https://gbfiles.com/docs/agents`;

async function main() {
  const { positional, flags } = parseArgs(process.argv.slice(2));
  JSON_MODE = Boolean(flags.json);
  const base = (str(flags, 'api') ?? DEFAULT_API).replace(/\/$/, '');
  const [cmd, ...rest] = positional;

  if (flags.version || flags.v) return say(VERSION);
  if (!cmd || cmd === 'help' || flags.help || flags.h) return say(rest[0] === 'transfer' || cmd === 'send' ? TRANSFER_HELP : HELP);

  const t: Tools = {
    base,
    version: VERSION,
    json: JSON_MODE,
    say,
    emit,
    open: openInBrowser,
    formatBytes,
    flag: (...names) => str(flags, ...names),
    has: (name) => Boolean(flags[name]),
  };

  switch (cmd) {
    case 'login':
      return login(t);
    case 'logout':
      return logout(t);
    case 'upload':
      if (!rest.length) throw new Error('Usage: gbfiles upload <file>...');
      return upload(t, rest);
    case 'files':
      return listFiles(t);
    case 'delete':
      if (!rest[0]) throw new Error('Usage: gbfiles delete <file-id>');
      return removeFile(t, rest[0]);
    case 'inbox':
      return inbox(t, rest);
    case 'send':
      if (!rest.length) throw new Error('Usage: gbfiles send <file-or-folder>...');
      return cmdSend(rest, flags, base);
    case 'resume':
      return cmdResume(rest[0], flags);
    case 'list':
      return cmdList();
    case 'download':
    case 'get':
      if (!rest[0]) throw new Error('Usage: gbfiles download <link-or-id>');
      return isFileRef(rest[0]) ? downloadFile(t, rest[0]) : cmdDownload(rest[0], flags, base);
    case 'pricing':
      return cmdPricing(base);
    default:
      throw new Error(`Unknown command "${cmd}". Run \`gbfiles help\`.`);
  }
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  emit({ event: 'error', message });
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
});
