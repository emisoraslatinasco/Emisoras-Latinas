# Static site: renderer and Worker

Pre-renders the Next.js site into files, stores them in the R2 bucket `emisoras-web` and serves
them with the Worker `emisoras-web`. Run everything from the repository root.

## Layout

| Path | Purpose |
| --- | --- |
| `worker.mjs`, `wrangler.toml` | Worker (R2 binding `PAGES`, static assets from `dist/assets`, route `www.emisoraslatinas.online/*`, workers.dev off) |
| `render.mjs` | Crawler: `next start` -> `dist/pages` + manifest + upload lists |
| `lib/` | Small modules shared by both (`paths.mjs` defines the R2 key layout) |
| `test/` | `node --test` suites (`npm run static:test`) |

## Render

1. `npm ci`
2. Build against the real API (the URL is inlined into the bundle, so it must not be localhost):
   `NEXT_PUBLIC_API_URL=https://api.emisoraslatinas.online/api npx next build`
3. Render. The script starts `next start` on a free local port by itself and always stops it:
   - Small rehearsal: `npm run static:render -- --country=gt --limit=40`
   - Full run: `npm run static:render`
4. On success the last lines say how many objects were listed. Output:
   - `dist/pages/<xx>/<sha256-of-key>`: page bodies (hashed names are safe on Windows)
   - `dist/manifest.jsonl`: one line per object (key, contentType, sha256, size, file, updatedAt, buildId)
   - `dist/upload/*.json` and `dist/upload/commands.txt`: one `wrangler r2 bulk put` per content type
   - `dist/assets`: `/_next/static` and `public/` merged for the Worker (old hashed chunks are kept)
   - `dist/report.json`, `dist/failures.jsonl`, `dist/next-start.log`

Flags: `--country=gt,co` (global pages are always rendered), `--limit=N` (stations only),
`--concurrency=4` (max 16), `--incremental`, `--fresh`, `--sitemap-indexes`, `--skip-assets`,
`--out`, `--api`, `--bucket`.

## What makes a run fail

No upload list is written (an old one is deleted) and the exit code is 1 when any of these hold:

- more than 1% of attempted pages failed (non-200, wrong content type, empty data);
- a full run (no `--limit`) produced fewer station pages than 90% of the API total;
- any output contains an absolute `localhost`/`127.0.0.1` URL, or the not-found page or the
  country list cannot be rendered (fatal, regardless of percentages).

Non-200 pages are never written. Pages that return 200 with empty data (the site swallows API errors
and renders 0 stations) are caught by comparing the country page `numberOfItems` and the sitemap URL
count with the API totals. Redirects are stored, not followed.

A failed run keeps its progress: run the same command again to resume (same build id), or add
`--fresh`. `--incremental` reuses station pages whose `updatedAt` and build id are unchanged and lists
only changed objects, so use it only after the previous list was fully uploaded.
Related-station blocks of unchanged stations can lag until their own `updatedAt` changes.

## Upload (needs your authorization, writes to R2)

`dist/upload/commands.txt` has one command per content type, for example:

`npx wrangler r2 bulk put emisoras-web --filename dist/upload/list-1-text-html-charset-utf-8-1.json --content-type "text/html; charset=utf-8" --remote`

`bulk put` accepts one content type per call, hence one list per type. Entries are
`{ "key": "...", "file": "dist/pages/.." }` with paths relative to the working directory.
Stored redirects use the content type `application/x-emisoras-redirect` (body = target path).

## Local rehearsal (no remote access)

```
npx wrangler r2 bulk put emisoras-web --filename <list> --content-type "<type>" --local --persist-to dist/local-state -c ops/static-site/wrangler.toml
npx wrangler dev --local --port 8799 --persist-to dist/local-state -c ops/static-site/wrangler.toml
npx wrangler deploy --config ops/static-site/wrangler.toml --dry-run
```

## R2 key layout

`html` and `html/<path>` pages, `rsc` and `rsc/<path>` full RSC payloads, `raw/<path>` for `llms.txt`,
`sitemap.xml`, `robots.txt`, `icon.jpg` and `sitemaps/<cc>` (`?page=N` -> `raw/sitemaps/<cc>.pN`),
`meta/not-found.html` for 404 bodies.

## Worker behaviour

- Only GET/HEAD. `/api/*` and `/_next/*` misses are plain 404 without reading R2. Trailing slash: 308.
- RSC when the header `RSC: 1` or `_rsc` is present. Navigations are served the full payload; Next
  accepts it (same format as `output: export`). An RSC miss is a plain-text 404, which makes the client
  do a full page load (`fetch-server-response.js`, `doMpaNavigation`).
- Link prefetches (`Next-Router-Prefetch`, `Next-Router-Segment-Prefetch`) get `204` with a one hour
  cache and never read R2. The client treats 204 as a miss (`segment-cache/cache.js`) and a later click
  performs a normal RSC fetch. Each prefetch is still a Worker invocation (100k/day on Free).
- Query strings are ignored for html (`?page`, `?q`, `?categories` are client side); `?page=N` on
  sitemaps maps to its own key; invalid values are 404.
- Cache-Control `public, max-age=300, must-revalidate` plus ETag/304. R2 errors: 503, `Retry-After`, `no-store`.

## Known gaps

- `public/` files (`robots.txt`, `ads.txt`, flags, logos) are served by static assets, not R2.
- `<cc>-index` sitemaps are skipped unless `--sitemap-indexes` (nothing links to them and each reloads
  the 1.9 MB slug list from the backend).
- Admin pages are rendered as the app builds them; their data loads client side.
- `/api/revalidate` does not exist on the static site; republishing is task T6.
