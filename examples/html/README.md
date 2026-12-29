# Photo uploads on a plain web page

One HTML file. No server, no build step.

1. Make a public key with your secret key. `localhost` always works, so you can leave `sites` out while you try it.

   ```sh
   curl https://gbfiles.com/v1/public_keys \
     -H "Authorization: Bearer $GBFILES_API_KEY" \
     -d '{"accept": "image/*", "visibility": "public"}'
   ```

2. Paste its `key` into `data-gbfiles` in [`index.html`](index.html).
3. Run `npx serve` in this folder and open the address it shows. The page has to come from `localhost` or one of the key's sites, so opening the file directly won't work.

`public` means anyone with a photo's address can see it, so the page can show it. For anything personal, use a private key and look the file up from your server.

Full guide: https://gbfiles.com/docs/uploads
