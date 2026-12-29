/** Commands for the file API: sign in, upload, list, download, delete, and upload links. */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface Tools {
  base: string;
  version: string;
  json: boolean;
  say: (msg: string) => void;
  emit: (obj: Record<string, unknown>) => void;
  open: (url: string) => void;
  formatBytes: (n: number) => string;
  flag: (...names: string[]) => string | undefined;
  has: (name: string) => boolean;
}

interface StoredFile {
  id: string;
  name: string;
  size_bytes: number;
  visibility: string;
  url: string | null;
  expires_at: string | null;
}
interface Inbox {
  id: string;
  title: string;
  url: string;
  status: string;
  received: number;
  max_files: number;
  files?: StoredFile[];
}

/** Bigger files go straight to storage instead of through the API. */
const DIRECT_OVER_BYTES = 100_000_000;
const CREDENTIALS = path.join(process.env.GBFILES_CONFIG_DIR || path.join(os.homedir(), '.gbfiles'), 'credentials.json');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Keys are saved per address, so one for a test server is never sent to gbfiles.com. */
async function readCredentials(): Promise<Record<string, { api_key: string }>> {
  try {
    return JSON.parse(await fsp.readFile(CREDENTIALS, 'utf8')) as Record<string, { api_key: string }>;
  } catch {
    return {};
  }
}

async function writeCredentials(all: Record<string, { api_key: string }>) {
  await fsp.mkdir(path.dirname(CREDENTIALS), { recursive: true, mode: 0o700 });
  await fsp.writeFile(CREDENTIALS, JSON.stringify(all, null, 2), { mode: 0o600 });
  await fsp.chmod(CREDENTIALS, 0o600);
}

async function apiKey(t: Tools): Promise<string> {
  const key = process.env.GBFILES_API_KEY || (await readCredentials())[t.base]?.api_key;
  if (!key) throw new Error(`Not signed in. Run \`gbfiles login\`, or set GBFILES_API_KEY to a key from ${t.base}/dashboard.`);
  return key;
}

async function request(t: Tools, url: string, init: RequestInit = {}, attempts = 4): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    let failure: string;
    try {
      const res = await fetch(url, {
        ...init,
        headers: { 'User-Agent': `gbfiles-cli/${t.version}`, ...(init.headers as Record<string, string>) },
        signal: AbortSignal.timeout(15 * 60_000),
      });
      if (res.ok) return res;
      const body = (await res.json().catch(() => ({}))) as { message?: string };
      failure = body.message ?? `The server answered HTTP ${res.status}.`;
      if (res.status < 500 && res.status !== 429) throw Object.assign(new Error(failure), { final: true });
    } catch (err) {
      if ((err as { final?: boolean }).final) throw err;
      failure = err instanceof Error ? err.message : String(err);
    }
    if (attempt >= attempts) throw new Error(failure);
    await sleep(1000 * 2 ** attempt);
  }
}

async function call<T>(t: Tools, pathname: string, init: RequestInit = {}): Promise<T> {
  const headers = { Authorization: `Bearer ${await apiKey(t)}`, ...(init.headers as Record<string, string>) };
  return (await (await request(t, `${t.base}${pathname}`, { ...init, headers })).json()) as T;
}

export async function login(t: Tools) {
  const start = (await (
    await request(t, `${t.base}/v1/device`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_name: `gbfiles on ${os.hostname()}` }),
    })
  ).json()) as { device_code: string; user_code: string; verification_url: string; interval: number; expires_in: number };
  t.say(`Your code is ${start.user_code}\n\nOpen this page, check the code matches, and choose Connect:\n  ${start.verification_url}\n`);
  t.emit({ event: 'login', url: start.verification_url, code: start.user_code });
  if (!t.json && !t.has('no-open') && process.stdout.isTTY) t.open(start.verification_url);
  const deadline = Date.now() + start.expires_in * 1000;
  while (Date.now() < deadline) {
    await sleep(start.interval * 1000);
    const res = await request(t, `${t.base}/v1/device/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ device_code: start.device_code }),
    });
    if (res.status === 202) continue;
    const { api_key } = (await res.json()) as { api_key: string };
    await writeCredentials({ ...(await readCredentials()), [t.base]: { api_key } });
    t.say('Signed in. Try: gbfiles upload report.pdf');
    t.emit({ event: 'signed_in' });
    return;
  }
  throw new Error('Nobody approved the sign-in within 10 minutes. Run `gbfiles login` again.');
}

export async function logout(t: Tools) {
  const { [t.base]: removed, ...rest } = await readCredentials();
  await writeCredentials(rest);
  t.say(removed ? `Signed out on this computer. To turn the key off for good, delete it at ${t.base}/dashboard.` : 'You were not signed in.');
}

export async function upload(t: Tools, inputs: string[]) {
  if (t.flag('name') && inputs.length > 1) throw new Error('--name works with one file at a time.');
  for (const input of inputs) {
    const stat = await fsp.stat(input).catch(() => null);
    if (!stat) throw new Error(`Not found: ${input}`);
    if (!stat.isFile()) throw new Error(`${input} is a folder. Zip it first.`);
    const options: Record<string, string> = { filename: t.flag('name') ?? path.basename(input), visibility: t.has('private') ? 'private' : 'public' };
    const expires = t.flag('expires');
    if (expires) options.expires_in = expires;
    const query = new URLSearchParams(options);
    const file = stat.size > DIRECT_OVER_BYTES ? await uploadDirect(t, input, stat.size, options) : await call<StoredFile>(t, `/v1/files?${query}`, {
      method: 'POST',
      // The same key on every retry, so a dropped connection can't store the file twice.
      headers: { 'Content-Type': 'application/octet-stream', 'Idempotency-Key': crypto.randomUUID() },
      body: await fsp.readFile(input),
    });
    t.say(file.url ?? `${file.id}  ${file.name} (private)`);
    t.emit({ event: 'uploaded', ...file });
  }
}

/** Asks for an upload URL, sends the bytes to it, then finishes. A dropped connection starts the file again. */
async function uploadDirect(t: Tools, input: string, size: number, options: Record<string, string>): Promise<StoredFile> {
  const headers = { 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() };
  t.say(`Uploading ${path.basename(input)} (${t.formatBytes(size)})…`);
  for (let attempt = 1; ; attempt++) {
    // The same key gives the same upload with a new URL.
    const { id, upload_url } = await call<{ id: string; upload_url: string }>(t, '/v1/uploads', { method: 'POST', headers, body: JSON.stringify({ ...options, size_bytes: size }) });
    try {
      await putFile(upload_url, input, size);
    } catch (err) {
      if (attempt >= 4) throw err;
      t.say(`The connection dropped (${(err as Error).message}). Trying again…`);
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    return call<StoredFile>(t, `/v1/uploads/${id}/complete`, { method: 'POST' });
  }
}

/** Streams a file from disk, so its size doesn't matter to memory. Gives up after a minute without progress. */
function putFile(url: string, input: string, size: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = (url.startsWith('https:') ? https : http).request(url, { method: 'PUT', headers: { 'Content-Length': size } }, (res) => {
      res.resume();
      res.on('end', () => (res.statusCode && res.statusCode < 300 ? resolve() : reject(new Error(`storage answered HTTP ${res.statusCode}`))));
      res.on('error', reject);
    });
    req.setTimeout(60_000, () => req.destroy(new Error('no progress for a minute')));
    req.on('error', reject);
    pipeline(fs.createReadStream(input), req).catch(reject);
  });
}

export async function listFiles(t: Tools) {
  const limit = t.flag('limit') ?? '20';
  const page = await call<{ has_more: boolean; data: StoredFile[] }>(t, `/v1/files?limit=${encodeURIComponent(limit)}`);
  if (!page.data.length) t.say('No files yet. Upload one with: gbfiles upload report.pdf');
  for (const f of page.data) {
    t.say(`${f.id}  ${t.formatBytes(f.size_bytes).padStart(8)}  ${f.name}${f.visibility === 'private' ? ' (private)' : ''}`);
    t.emit({ ...f });
  }
  if (page.has_more) t.say(`Showing the newest ${page.data.length}. Use --limit for up to 100.`);
}

export async function removeFile(t: Tools, id: string) {
  await call(t, `/v1/files/${encodeURIComponent(id)}`, { method: 'DELETE' });
  t.say('Deleted.');
  t.emit({ event: 'deleted', id });
}

/** Writes to a temporary name first, so an interrupted download never looks finished. */
async function save(res: Response, dest: string) {
  if (!res.body) throw new Error('The server sent an empty answer. Try again.');
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const partial = `${dest}.${crypto.randomBytes(4).toString('hex')}.part`;
  try {
    await pipeline(Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]), fs.createWriteStream(partial, { flags: 'wx' }));
    await fsp.rename(partial, dest);
  } catch (err) {
    await fsp.rm(partial, { force: true });
    throw err;
  }
}

/** The name comes from whoever uploaded the file, so it must not be able to leave the folder. */
function safeName(name: string): string {
  const base = path.basename(name.replace(/\\/g, '/')).replace(process.platform === 'win32' ? /[<>:"|?*]/g : /\0/g, '_');
  return base === '' || base === '.' || base === '..' ? 'file' : base;
}

function addSuffix(name: string, suffix: string): string {
  const { name: stem, ext } = path.parse(name);
  return `${stem} (${suffix})${ext}`;
}

/** Saves a file, leaving anything already there alone. Returns null when it's already downloaded. */
async function saveNew(t: Tools, dir: string, name: string, file: StoredFile, open: () => Promise<Response>): Promise<string | null> {
  const wanted = path.join(dir, name);
  const existing = await fsp.stat(wanted).catch(() => null);
  if (existing?.isFile() && existing.size === file.size_bytes) return null;
  const dest = existing ? path.join(dir, addSuffix(name, file.id.slice(-6))) : wanted;
  if (existing && (await fsp.stat(dest).catch(() => null))?.size === file.size_bytes) return null;
  await save(await open(), dest);
  t.emit({ event: 'downloaded', id: file.id, path: dest, sizeBytes: file.size_bytes });
  return dest;
}

const contentOf = async (t: Tools, id: string) =>
  request(t, `${t.base}/v1/files/${encodeURIComponent(id)}/content`, { headers: { Authorization: `Bearer ${await apiKey(t)}` } });

/** True for a file ID or a /f/ link, which `download` handles here instead of as a transfer. */
export const isFileRef = (ref: string) => /(^|\/f\/)file_[A-Za-z0-9]+/.test(ref);

export async function downloadFile(t: Tools, ref: string) {
  const id = ref.match(/file_[A-Za-z0-9]+/)![0];
  const dir = path.resolve(t.flag('out', 'o') ?? '.');
  let file: StoredFile;
  let open: () => Promise<Response>;
  if (ref.includes('/f/')) {
    // A link someone shared: no key needed, and none is sent.
    const shared = (await (await request(t, `${t.base}/f/${id}`, { headers: { Accept: 'application/json' } })).json()) as StoredFile & { download_url: string };
    file = shared;
    open = () => request(t, shared.download_url);
  } else {
    file = await call<StoredFile>(t, `/v1/files/${id}`);
    open = () => contentOf(t, id);
  }
  const name = safeName(file.name);
  const dest = await saveNew(t, dir, name, file, open);
  t.say(dest ? `Saved ${dest}` : `Already downloaded: ${path.join(dir, name)}`);
}

export async function inbox(t: Tools, [action, ...rest]: string[]) {
  switch (action) {
    case 'create': {
      const maxFiles = t.flag('max-files');
      const created = await call<Inbox>(t, '/v1/inboxes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(rest.length ? { title: rest.join(' ') } : {}),
          ...(t.flag('expires') ? { expires_in: t.flag('expires') } : {}),
          ...(maxFiles ? { max_files: Number(maxFiles) } : {}),
          ...(t.has('public') ? { visibility: 'public' } : {}),
        }),
      });
      t.say(`Send this link to whoever has the files:\n  ${created.url}\n\nThen collect them with: gbfiles inbox pull ${created.id}`);
      t.emit({ event: 'inbox', ...created });
      return;
    }
    case 'list': {
      const { data } = await call<{ data: Inbox[] }>(t, '/v1/inboxes');
      if (!data.length) t.say('No upload links yet. Make one with: gbfiles inbox create "What you need"');
      for (const i of data) {
        t.say(`${i.id}  ${i.status.padEnd(7)}  ${i.received} of ${i.max_files}  ${i.title}`);
        t.emit({ ...i });
      }
      return;
    }
    case 'pull': {
      if (!rest[0]) break;
      return pull(t, rest[0].match(/inbox_[A-Za-z0-9]+/)?.[0] ?? rest[0]);
    }
    case 'close': {
      if (!rest[0]) break;
      const closed = await call<Inbox>(t, `/v1/inboxes/${encodeURIComponent(rest[0])}`, { method: 'DELETE' });
      t.say('Closed. The files already sent are kept.');
      t.emit({ event: 'closed', id: closed.id });
      return;
    }
  }
  throw new Error('Usage: gbfiles inbox create [title] | list | pull <id> [--wait] [--out <dir>] | close <id>');
}

async function pull(t: Tools, id: string) {
  const dir = path.resolve(t.flag('out', 'o') ?? '.');
  let said = false;
  for (;;) {
    const box = await call<Inbox>(t, `/v1/inboxes/${encodeURIComponent(id)}`);
    const files = box.files ?? [];
    if (files.length) {
      const used = new Map<string, number>();
      for (const file of files) {
        // Two people can send the same name. The order is fixed, so each keeps its name next time.
        const base = safeName(file.name);
        const n = (used.get(base.toLowerCase()) ?? 0) + 1;
        used.set(base.toLowerCase(), n);
        const name = n === 1 ? base : addSuffix(base, String(n));
        const dest = await saveNew(t, dir, name, file, () => contentOf(t, file.id));
        t.say(dest ? `Saved ${dest}` : `Already downloaded: ${path.join(dir, name)}`);
      }
      return;
    }
    if (!t.has('wait') || box.status !== 'open') {
      t.say(box.status === 'open' ? 'Nothing has arrived yet. Add --wait to wait for the first file.' : `Nothing arrived, and the link is ${box.status}.`);
      t.emit({ event: 'empty', status: box.status });
      return;
    }
    if (!said) t.say(`Waiting for files at ${box.url}`);
    said = true;
    await sleep(5000);
  }
}
