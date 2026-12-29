/**
 * GB Files from JavaScript: https://gbfiles.com/docs/files
 *
 *   const gbfiles = new GBFiles(process.env.GBFILES_API_KEY);
 *   const { data, error } = await gbfiles.files.upload({ filename: 'report.csv', content: csv });
 *
 * Calls don't throw when the API refuses them. They return `error`, whose message says how to fix it.
 * Names match the REST API. Uses only fetch, so it runs in Node.js, Bun, Deno and Cloudflare Workers.
 */

/** Bigger files go straight to storage instead of through the API. */
const DIRECT_OVER_BYTES = 100_000_000;
const ATTEMPTS = 3;
const JSON_TIMEOUT_MS = 60_000;
/** At least 5 minutes, or as long as the bytes take at 256 KB/s. */
const sendTimeoutMs = (bytes: number) => Math.max(300_000, Math.ceil(bytes / 262_144) * 1000);

export type Visibility = 'public' | 'private';

export interface GBFile {
  object: 'file';
  id: string;
  name: string;
  size_bytes: number;
  content_type: string;
  visibility: Visibility;
  /** A page for people, with a preview and a download button. Null for private files. */
  url: string | null;
  /** The file itself, for code. For a private file it works for an hour. */
  download_url: string;
  inbox_id: string | null;
  public_key_id: string | null;
  expires_at: string | null;
  created_at: string;
}

export interface Upload {
  object: 'upload';
  id: string;
  name: string;
  size_bytes: number;
  /** Takes the file's bytes with PUT, from anywhere, with no key. Works for an hour. */
  upload_url: string;
  upload_url_expires_at: string;
}

export interface Inbox {
  object: 'inbox';
  id: string;
  title: string;
  /** Give this to whoever has the files. */
  url: string;
  status: 'open' | 'full' | 'expired' | 'closed';
  visibility: Visibility;
  received: number;
  max_files: number;
  expires_at: string;
  created_at: string;
}

export interface PublicKey {
  object: 'public_key';
  id: string;
  name: string;
  /** Safe to put in a web page. */
  key: string;
  sites: string[];
  accept: string;
  max_file_bytes: number;
  visibility: Visibility;
  last_used_at: string | null;
  created_at: string;
}

export interface List<T> {
  object: 'list';
  /** When true, pass the last item's ID as `after` to get the next page. */
  has_more: boolean;
  data: T[];
}

export interface Deleted<T extends string> {
  object: T;
  id: string;
  deleted: true;
}

export interface GBFilesError {
  /** Null when no answer came back. */
  statusCode: number | null;
  /** One of the names at https://gbfiles.com/docs/files#errors, `connection_error` or `invalid_response`. */
  name: string;
  /** Says how to fix it. */
  message: string;
}

export type Result<T> = { data: T; error: null } | { data: null; error: GBFilesError };

/** `"30m"`, `"24h"`, `"7d"` or a number of seconds, from 1 minute to 365 days. */
export type Duration = string | number;

export interface FileOptions {
  /** `public` (the default): anyone with the link can open it. `private`: only your account can. */
  visibility?: Visibility | undefined;
  /** Deletes the file by itself. Without it, the file is kept until you delete it. */
  expires_in?: Duration | undefined;
  /** Worked out from the filename when you leave it out. */
  content_type?: string | undefined;
}

export interface UploadFileOptions extends FileOptions {
  /** Up to 5 GB. For a big file on disk, use `await openAsBlob(path)` from `node:fs`. */
  content: string | ArrayBuffer | Uint8Array | Blob;
  /** Needed unless `content` is a `File`, which has a name. */
  filename?: string | undefined;
  /** Any unique text. Repeating a call with the same key returns the first file. */
  idempotency_key?: string | undefined;
}

export interface CreateUploadOptions extends FileOptions {
  filename: string;
  size_bytes: number;
}

export interface CreateInboxOptions {
  /** What the person sees at the top of the page. */
  title?: string | undefined;
  expires_in?: Duration | undefined;
  max_files?: number | undefined;
  visibility?: Visibility | undefined;
}

export interface PublicKeyOptions {
  name?: string | undefined;
  /** Where uploads can come from. `localhost` always works. */
  sites?: string[] | undefined;
  /** Written like the HTML attribute: `image/*,.pdf` */
  accept?: string | undefined;
  max_file_bytes?: number | undefined;
  visibility?: Visibility | undefined;
}

export interface GBFilesOptions {
  baseUrl?: string | undefined;
  fetch?: typeof globalThis.fetch | undefined;
}

interface Call {
  method?: string;
  /** Sent as JSON. */
  json?: object;
  /** Sent as it is. */
  bytes?: Blob;
  headers?: Record<string, string>;
  /** Safe to send twice. */
  repeatable?: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fail = (name: string, message: string, statusCode: number | null = null) => ({ data: null, error: { statusCode, name, message } });
const id = (value: string) => encodeURIComponent(value);

export class GBFiles {
  readonly #key: string;
  readonly #base: string;
  readonly #fetch: typeof globalThis.fetch;

  /** Reads `GBFILES_API_KEY` when you don't pass a key. */
  constructor(key?: string, options: GBFilesOptions = {}) {
    if ('window' in globalThis && 'document' in globalThis) {
      throw new Error('Your secret key must stay on your server. In a web page, use a public key: https://gbfiles.com/docs/uploads');
    }
    const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
    const secret = key || env.GBFILES_API_KEY;
    if (!secret) throw new Error('Pass your API key, new GBFiles(key), or set GBFILES_API_KEY. Create one at https://gbfiles.com/dashboard/keys');
    this.#key = secret;
    this.#base = (options.baseUrl || env.GBFILES_API_URL || 'https://gbfiles.com').replace(/\/+$/, '');
    // Looked up on each call, because Workers refuse a fetch that was taken off globalThis.
    this.#fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  readonly files = {
    /** Stores a file and returns its links. Files over 100 MB go straight to storage by themselves. */
    upload: async ({ content, filename, idempotency_key = crypto.randomUUID(), content_type, ...options }: UploadFileOptions): Promise<Result<GBFile>> => {
      const name = filename ?? (content instanceof Blob ? (content as Blob & { name?: string }).name : undefined);
      if (!name) return fail('missing_required_field', 'Give the file a name: upload({ filename: "report.pdf", content }).');
      const type = content_type ?? (content instanceof Blob ? content.type : '');
      const bytes = content instanceof Blob ? content : new Blob([content as string]);
      const headers = { 'Idempotency-Key': idempotency_key };

      if (bytes.size <= DIRECT_OVER_BYTES) {
        const query = new URLSearchParams({ filename: name });
        for (const [key, value] of Object.entries(options)) if (value !== undefined) query.set(key, String(value));
        return this.#call(`/v1/files?${query}`, { method: 'POST', bytes, headers: { ...headers, 'Content-Type': type || 'application/octet-stream' }, repeatable: true });
      }

      const json = { ...options, filename: name, size_bytes: bytes.size, ...(type ? { content_type: type } : {}) };
      const started = await this.#call<Upload | GBFile>('/v1/uploads', { method: 'POST', json, headers, repeatable: true });
      // The same idempotency key, after the file is finished, gets the file itself.
      if (started.error || started.data.object === 'file') return started as Result<GBFile>;
      const sent = await this.#send(started.data.upload_url, bytes);
      return sent ?? this.uploads.complete(started.data.id);
    },
    get: (fileId: string): Promise<Result<GBFile>> => this.#call(`/v1/files/${id(fileId)}`),
    /** Newest first, 20 at a time unless you ask for up to 100. */
    list: ({ limit, after }: { limit?: number | undefined; after?: string | undefined } = {}): Promise<Result<List<GBFile>>> => {
      const query = new URLSearchParams();
      if (limit !== undefined) query.set('limit', String(limit));
      if (after !== undefined) query.set('after', after);
      return this.#call(`/v1/files?${query}`);
    },
    /** `data` is a `Response`, so read it with `.text()`, `.arrayBuffer()` or stream `.body`. */
    download: (fileId: string): Promise<Result<Response>> => this.#request(`${this.#base}/v1/files/${id(fileId)}/content`, { headers: this.#auth(), timeoutMs: null, repeatable: true }),
    /** Its link stops working right away. */
    delete: (fileId: string): Promise<Result<Deleted<'file'>>> => this.#call(`/v1/files/${id(fileId)}`, { method: 'DELETE' }),
  };

  /** For when something else sends the bytes, such as a signed-in person's browser. */
  readonly uploads = {
    create: (options: CreateUploadOptions): Promise<Result<Upload>> =>
      this.#call('/v1/uploads', { method: 'POST', json: options, headers: { 'Idempotency-Key': crypto.randomUUID() }, repeatable: true }),
    /** Call this once the bytes are at `upload_url`. Returns the file. */
    complete: (uploadId: string): Promise<Result<GBFile>> => this.#call(`/v1/uploads/${id(uploadId)}/complete`, { method: 'POST', repeatable: true }),
  };

  /** A link where someone sends you files, with no account. */
  readonly inboxes = {
    create: (options: CreateInboxOptions = {}): Promise<Result<Inbox & { files: GBFile[] }>> => this.#call('/v1/inboxes', { method: 'POST', json: options }),
    /** Includes the files that have arrived. */
    get: (inboxId: string): Promise<Result<Inbox & { files: GBFile[] }>> => this.#call(`/v1/inboxes/${id(inboxId)}`),
    list: (): Promise<Result<List<Inbox>>> => this.#call('/v1/inboxes'),
    /** Stops the link. Files already sent are kept. */
    close: (inboxId: string): Promise<Result<Inbox>> => this.#call(`/v1/inboxes/${id(inboxId)}`, { method: 'DELETE' }),
  };

  /** Keys that are safe in a web page. They can only add files. */
  readonly publicKeys = {
    create: (options: PublicKeyOptions = {}): Promise<Result<PublicKey>> => this.#call('/v1/public_keys', { method: 'POST', json: options }),
    list: (): Promise<Result<List<PublicKey>>> => this.#call('/v1/public_keys'),
    update: (keyId: string, options: PublicKeyOptions): Promise<Result<PublicKey>> => this.#call(`/v1/public_keys/${id(keyId)}`, { method: 'PATCH', json: options }),
    delete: (keyId: string): Promise<Result<Deleted<'public_key'>>> => this.#call(`/v1/public_keys/${id(keyId)}`, { method: 'DELETE' }),
  };

  #auth(): Record<string, string> {
    return { Authorization: `Bearer ${this.#key}`, 'User-Agent': 'gbfiles-js' };
  }

  async #call<T>(path: string, { method = 'GET', json, bytes, headers, repeatable = method === 'GET' }: Call = {}): Promise<Result<T>> {
    const res = await this.#request(`${this.#base}${path}`, {
      method,
      headers: { ...this.#auth(), ...(json ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: json ? JSON.stringify(json) : (bytes ?? null),
      timeoutMs: bytes ? sendTimeoutMs(bytes.size) : JSON_TIMEOUT_MS,
      repeatable,
    });
    if (res.error) return res;
    try {
      return { data: (await res.data.json()) as T, error: null };
    } catch {
      return fail('invalid_response', 'The answer could not be read. Try again in a moment.', res.data.status);
    }
  }

  /** Puts the bytes in storage. Null means they arrived. No key is sent, because the URL is its own permission. */
  async #send(url: string, bytes: Blob): Promise<{ data: null; error: GBFilesError } | null> {
    const res = await this.#request(url, { method: 'PUT', body: bytes, timeoutMs: sendTimeoutMs(bytes.size), repeatable: true });
    if (res.error) return res;
    await res.data.body?.cancel();
    return null;
  }

  async #request(url: string, { timeoutMs, repeatable, ...init }: RequestInit & { timeoutMs: number | null; repeatable: boolean }): Promise<Result<Response>> {
    for (let attempt = 1; ; attempt++) {
      let failed: { data: null; error: GBFilesError };
      try {
        const res = await this.#fetch(url, timeoutMs === null ? init : { ...init, signal: AbortSignal.timeout(timeoutMs) });
        if (res.ok) return { data: res, error: null };
        const body = (await res.json().catch(() => null)) as Partial<GBFilesError> | null;
        failed = fail(body?.name ?? 'application_error', body?.message ?? `The server answered HTTP ${res.status}. Try again in a moment.`, res.status);
        if (res.status < 500) return failed;
      } catch (err) {
        failed = fail('connection_error', `Could not reach ${new URL(url).host}: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!repeatable || attempt >= ATTEMPTS) return failed;
      await sleep(500 * 2 ** (attempt - 1));
    }
  }
}
