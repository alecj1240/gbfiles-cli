# gbfiles

Send and download files and folders up to **5 TB** from the terminal with [GB Files](https://gbfiles.com).

- **Resumable uploads.** Files go up in SHA-256-verified chunks, four at a time. If anything stops the upload (network drop, closed laptop, killed process), run `gbfiles resume` and only the missing chunks are sent.
- **Resumable downloads.** `gbfiles download` picks up partial files where they stopped, and `--verify` checks every chunk against its SHA-256.
- **One price, paid once.** $1.99 for up to 250 GB, $4.99 for 500 GB, $9.99 for 2 TB, $19.99 for 5 TB. No subscription, no account, nothing renews.
- **No account for anyone.** Recipients just open the link.

## Send

```sh
npx gbfiles send ./footage
```

It shows the price, opens Stripe Checkout in your browser, waits for payment, uploads, and prints the share link.

```sh
npx gbfiles send ./final-cut.mov ./stills --title "Final delivery" --to client@example.com --from me@example.com --password hunter22
```

| Option | |
| --- | --- |
| `--title <text>` | Title the recipient sees |
| `--to <email>` | Email the link to the recipient when it's ready |
| `--from <email>` | Email you when it's first downloaded |
| `--password <pwd>` | Require a password to download |
| `--concurrency <n>` | Parallel chunk uploads (default 4, max 8) |
| `--no-open` | Print the checkout link instead of opening it |

## Resume

```sh
npx gbfiles list            # unfinished uploads on this machine
npx gbfiles resume          # continue the most recent one
npx gbfiles resume <id>     # or a specific one
```

Progress is saved in `~/.gbfiles/transfers`. Resuming never charges again.

## Download

```sh
npx gbfiles download https://gbfiles.com/t/<id> --out ./incoming --verify
```

Run it again after an interruption and it continues from the last byte. If the connection stalls (no data for 60 seconds), it reconnects and resumes by itself. Add `--password` for protected transfers.

## For scripts and AI agents

Add `--json` to get one JSON event per line on stdout (`created`, `checkout`, `paid`, `progress`, `ready`, `error`), with human messages on stderr:

```sh
npx gbfiles send ./dataset --json --no-open
{"event":"created","transferId":"…","price":"$4.99","totalBytes":312000000000,"fileCount":48}
{"event":"checkout","transferId":"…","checkoutUrl":"https://checkout.stripe.com/…","price":"$4.99"}
{"event":"paid","transferId":"…"}
{"event":"ready","transferId":"…","shareUrl":"https://gbfiles.com/t/…"}
```

A person pays once at `checkoutUrl`; everything else runs unattended. Transfer creation uses an idempotency key, so network retries can't create a second charge.

## Benchmark

`scripts/benchmark.mjs` runs an end-to-end test through this CLI: it creates a file of random bytes, uploads it, kills the upload partway with SIGKILL, resumes it, downloads it, kills and resumes the download, verifies every chunk's SHA-256 and the whole file's SHA-256, deletes the transfer and checks it's gone. It writes the results as JSON.

```sh
npm run build
node scripts/benchmark.mjs --size 100GB --api https://gbfiles.com --out results.json
```

Against gbfiles.com it waits for you to pay at the printed checkout link, like any transfer. Published results: https://gbfiles.com/benchmarks

## Source and license

MIT licensed. Built and maintained by [Alec Jones](https://alecjones.com), who runs [GB Files](https://gbfiles.com/about). Issues and pull requests are welcome.

## Links

- Website: https://gbfiles.com
- API guide: https://gbfiles.com/docs/api
- Guide for AI agents: https://gbfiles.com/docs/agents
- Support: support@gbfiles.com
