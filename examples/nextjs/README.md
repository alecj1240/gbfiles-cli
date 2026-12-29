# File uploads in Next.js

People add files, see what's stored, open them and delete them. Files stay private.

```sh
npm install
cp .env.example .env.local   # then add your two keys
npm run dev
```

Open http://localhost:3000.

| File | What it does |
| --- | --- |
| [`app/page.tsx`](app/page.tsx) | The form and the list. The file goes from the browser straight to your storage |
| [`app/actions.ts`](app/actions.ts) | Checks the file that arrived, and deletes files |
| [`app/files/[id]/route.ts`](app/files/%5Bid%5D/route.ts) | Opens a private file with a link that works for an hour |

Your server only receives the file's ID, so Next.js's 1 MB limit on Server Actions doesn't apply. The biggest file is set on your public key, 25 MB to begin with and up to 5 GB.

Before you put this online, check who's signed in at the three places marked in the code. Without that, anyone who opens the app can see every file in your account.

Full guide: https://gbfiles.com/docs/nextjs
