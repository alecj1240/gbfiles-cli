# gbfiles

Store a file and get a link, from your code or the command line. Part of [GB Files](https://gbfiles.com), file storage for developers and AI agents. Free to start, with no buckets, access policies or signed URLs to set up.

```sh
npm install gbfiles
```

Create an API key in your [dashboard](https://gbfiles.com/dashboard/keys) and save it as `GBFILES_API_KEY`.

```js
import { GBFiles } from 'gbfiles';

const gbfiles = new GBFiles();

const { data, error } = await gbfiles.files.upload({
  filename: 'report.csv',
  content: 'name,total\nPriya,42\n',
});

if (error) throw new Error(error.message);
console.log(data.url);
```

`url` is a page anyone can open, with a preview and a download button. In code, use `download_url`.

`content` can be a string, a `Buffer`, a `Blob` or a `File`. For a private file that deletes itself after a week, add `visibility: 'private', expires_in: '7d'`.

## In your code

| Call | |
| --- | --- |
| `files.upload({ filename, content })` | Store a file up to 5 GB. Also takes `visibility`, `expires_in`, `content_type` |
| `files.get(id)` | Its details, with a new `download_url` |
| `files.list({ limit, after })` | Your files, newest first |
| `files.download(id)` | The file itself, as a `Response` |
| `files.delete(id)` | Delete a file and its link |
| `uploads.create({ filename, size_bytes })` | A URL that takes one file, for a signed-in person's browser |
| `uploads.complete(id)` | Finish that upload and get the file |
| `inboxes.create({ title })` | A link where someone sends you files, with no account |
| `inboxes.get(id)` | What has arrived. Also `inboxes.list()` and `inboxes.close(id)` |
| `publicKeys.create({ sites, accept })` | A key that's safe in a web page. Also `list`, `update` and `delete` |

Every call returns `{ data, error }`. It doesn't throw when a request is refused, so check `error`. Its `message` says how to fix the problem. Uploads that hit a dropped connection are tried again, and never stored twice.

To store a big file from disk without filling your memory:

```js
import { openAsBlob } from 'node:fs';

await gbfiles.files.upload({ filename: 'demo.mp4', content: await openAsBlob('demo.mp4') });
```

It has no dependencies and is written in TypeScript. It runs anywhere with `fetch`: Node.js 20 or later, Bun, Deno and Cloudflare Workers. Keep it on your server. For uploads from a web page, use a [public key](https://gbfiles.com/docs/uploads).

## Examples

Small apps to copy from, in [`examples`](https://github.com/alecj1240/gbfiles-cli/tree/main/examples): [Next.js](https://github.com/alecj1240/gbfiles-cli/tree/main/examples/nextjs), [Python](https://github.com/alecj1240/gbfiles-cli/tree/main/examples/python) and a [plain web page](https://github.com/alecj1240/gbfiles-cli/tree/main/examples/html).

## On the command line

```sh
npx gbfiles login
npx gbfiles upload report.pdf
```

| Command | |
| --- | --- |
| `gbfiles upload <file>...` | Upload files up to 5 GB each. `--private`, `--expires 7d`, `--name <name>` |
| `gbfiles files` | List your files |
| `gbfiles download <link-or-id>` | Download a file. `--out <dir>` |
| `gbfiles delete <file-id>` | Delete a file and its link |
| `gbfiles inbox create "Your signed contract"` | Make a link where someone sends you files, with no account |
| `gbfiles inbox pull <id> --wait` | Wait for the first file, then download what they sent |
| `gbfiles logout` | Sign out on this computer |

In scripts, set `GBFILES_API_KEY` to a key from the [dashboard](https://gbfiles.com/dashboard) instead of signing in, and add `--json` for one JSON object per line. Full guide: https://gbfiles.com/docs/files

Files over 100 MB go straight to storage, so you don't need to do anything different.

## Source and license

MIT licensed. Built and maintained by [Alec Jones](https://alecjones.com), who runs [GB Files](https://gbfiles.com/about). Issues and pull requests are welcome.

## Links

- Website: https://gbfiles.com
- Docs: https://gbfiles.com/docs/files
- One-time transfers up to 5 TB, without an account: run `npx gbfiles help transfer`, or see https://gbfiles.com/transfer
- Support: support@gbfiles.com
