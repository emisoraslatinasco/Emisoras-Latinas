# Static site: renderer and Worker

Pre-renders the Next.js site into files, stores them in the R2 bucket `emisoras-web` and serves
them with the Worker `emisoras-web`. Run everything from the repository root.

## Layout

| Path | Purpose |
| --- | --- |
| `worker.mjs`, `wrangler.toml` | Worker (R2 binding `PAGES`, static assets from `dist/assets`, route `www.emisoraslatinas.online/*`, workers.dev off) |
| `render.mjs` | Crawler: `next start` -> `dist/pages` + manifest + upload lists |
| `lib/` | Small modules shared by both (`paths.mjs` defines the R2 key layout; `changes.mjs`, `bust-preload.mjs`, `s3.mjs`, `state.mjs`, `publish.mjs` serve the daily publish) |
| `publish.mjs`, `pack-state.mjs` | Daily publisher CLI (`check`, `run`, `summary`) and the state packer |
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

## Change detection and partial renders (building blocks of the daily publish)

- `lib/changes.mjs`: pure diff of the API slug feed (`/stations/slugs/all`: slug, country code, updatedAt) against
  the published manifest. A published station is a manifest entry `html/radio/<cc>/<slug>` with a non-null
  `updatedAt`. Instants are compared with `Date.parse`, so `...Z` and `...000+00:00` are equal. It returns
  added, changed and removed stations and the affected countries (removed stations affect their country).
  It throws for a feed that is not an array, has a malformed or duplicated item, or has fewer than 90% of the
  published stations.
- `lib/api.mjs`: `fetchSlugFeed` downloads the feed with `_pub=<token>` (an unknown query parameter bypasses the
  24 h edge cache), and `createFeedApi(feed)` exposes the same `countryPage/countryStations/totalStations`
  interface as the live client, so a render does not walk the heavy country listings.
- `lib/run.mjs` options for remote publishing (defaults unchanged): `remoteBaseline` (a Map of the published
  manifest) lets `incremental` carry unchanged stations although no page files exist locally; carried entries
  come out `unchanged` and are not listed for upload. With it, a link known from the baseline that now answers
  404 is reported in `result.gone` and is not a failure; a 404 on a newly discovered link still fails.
  `rerenderCountries` forces the stations of those countries to be rendered instead of carried.
  The result also carries `links` (link entries to keep) and `failures` (every failed path).
- `lib/bust-preload.mjs`: `NODE_OPTIONS=--import=<file URL>` preload for `next start`. With `PUBLISH_API_BASE` and
  `PUBLISH_TOKEN` set it appends `_pub=<token>` to GET requests under that base (other hosts and methods are never
  touched). It wraps `fetch` before Next patches it, so Next's data cache keys keep the original URL.

## Publisher: `publish.mjs` and the R2 state

The daily publish talks to R2 through its S3 API (`lib/s3.mjs`: SigV4, region `auto`, path style, hashed bodies,
retries on 429/5xx/network errors, timeouts; errors never include credentials). Private objects live under `state/`
in the bucket; the Worker does not serve that prefix:

| Key | Content | Written by |
| --- | --- | --- |
| `state/build.tgz` | trimmed `.next` plus `publish-meta.json` (build id, Next version, API base) | seeding only (code release) |
| `state/manifest.jsonl.gz` | the published manifest, link entries included | every successful publish, LAST |

`node ops/static-site/pack-state.mjs --manifest=dist/manifest.jsonl` builds both files in `dist/state/` from `.next`
and the manifest of the render that produced the published pages (`--manifest` is required). The `.next` copy drops
`cache`, `diagnostics`, `turbopack`, `trace*` and the prerendered output under `server/app/radio` and
`server/app/sitemap*` (`*.html|rsc|meta|body`, `*.segments`), which would make `next start` serve stale pages.
It needs a `tar` executable (Windows 11 and Ubuntu have one). Extraction refuses absolute paths, drive letters,
backslashes, `..` segments and link entries before writing anything.

`publish.mjs` has subcommands so a workflow can stop before `npm ci`:

- `check [--force-countries=gt,co]`: reads `state/manifest.jsonl.gz`, fetches the slug feed (`_pub=<token>`), writes
  `<work>/plan.json` (the feed is stored there: detection and rendering use one snapshot) and appends
  `changed=true|false` to `$GITHUB_OUTPUT`. Forced codes must match `^[a-z]{2}# Static site: renderer and Worker

Pre-renders the Next.js site into files, stores them in the R2 bucket `emisoras-web` and serves
them with the Worker `emisoras-web`. Run everything from the repository root.

## Layout

| Path | Purpose |
| --- | --- |
| `worker.mjs`, `wrangler.toml` | Worker (R2 binding `PAGES`, static assets from `dist/assets`, route `www.emisoraslatinas.online/*`, workers.dev off) |
| `render.mjs` | Crawler: `next start` -> `dist/pages` + manifest + upload lists |
| `lib/` | Small modules shared by both (`paths.mjs` defines the R2 key layout; `changes.mjs`, `bust-preload.mjs` serve the daily publish) |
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

## Change detection and partial renders (building blocks of the daily publish)

- `lib/changes.mjs`: pure diff of the API slug feed (`/stations/slugs/all`: slug, country code, updatedAt) against
  the published manifest. A published station is a manifest entry `html/radio/<cc>/<slug>` with a non-null
  `updatedAt`. Instants are compared with `Date.parse`, so `...Z` and `...000+00:00` are equal. It returns
  added, changed and removed stations and the affected countries (removed stations affect their country).
  It throws for a feed that is not an array, has a malformed or duplicated item, or has fewer than 90% of the
  published stations.
- `lib/api.mjs`: `fetchSlugFeed` downloads the feed with `_pub=<token>` (an unknown query parameter bypasses the
  24 h edge cache), and `createFeedApi(feed)` exposes the same `countryPage/countryStations/totalStations`
  interface as the live client, so a render does not walk the heavy country listings.
- `lib/run.mjs` options for remote publishing (defaults unchanged): `remoteBaseline` (a Map of the published
  manifest) lets `incremental` carry unchanged stations although no page files exist locally; carried entries
  come out `unchanged` and are not listed for upload. With it, a link known from the baseline that now answers
  404 is reported in `result.gone` and is not a failure; a 404 on a newly discovered link still fails.
  `rerenderCountries` forces the stations of those countries to be rendered instead of carried.
  The result also carries `links` (link entries to keep) and `failures` (every failed path).
- `lib/bust-preload.mjs`: `NODE_OPTIONS=--import=<file URL>` preload for `next start`. With `PUBLISH_API_BASE` and
  `PUBLISH_TOKEN` set it appends `_pub=<token>` to GET requests under that base (other hosts and methods are never
  touched). It wraps `fetch` before Next patches it, so Next's data cache keys keep the original URL.

 and be published countries.
  A country present in the feed but absent from the manifest stops the run: it needs a code release.
  There is no force-all.
- `run [--dry-run]`: downloads the build, checks that the installed Next version equals the build's, extracts it into
  `<work>/site` (plus `package.json`, `next.config.*` and `public/` from the repository), starts `next start` with the
  cache-busting preload, renders the affected countries (forced ones re-render every station), applies the guards,
  uploads (8 at a time), deletes, and writes the manifest last. `--dry-run` does everything except the writes.
  The work dir (default `dist/publish`) must be inside the repository so `node_modules` is reachable.
- `summary`: counts-only Markdown for `$GITHUB_STEP_SUMMARY`.

Environment: `R2_ACCOUNT_ID` (or `R2_ENDPOINT`), `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, optional `R2_BUCKET`
(`emisoras-web`), `PUBLISH_API_BASE` (must equal the API base the build inlined), `PUBLISH_TOKEN`, `MAX_UPLOADS`
(10000), `MAX_DELETES` (40), `GITHUB_OUTPUT`. `next start` never receives `R2_*` or `AWS_*` variables.

Guards, all before the first write: the render must be `ok`; uploads <= `MAX_UPLOADS`; deletions <= `MAX_DELETES`;
only keys `html`, `rsc`, `html/**`, `rsc/**`, `raw/**`, `meta/**` are written or deleted, plus
`state/manifest.jsonl.gz`. Deletions happen only for stations removed from the feed and for `gone` pages (html and rsc).
A station that fails inside the tolerated 1% keeps its OLD manifest entry (retried next time); a new station that
fails is not recorded. Any failed upload or delete aborts before the manifest write.

## Automatic publishing (GitHub Actions)

`.github/workflows/publish-site.yml` republishes admin edits once a day without the owner's PC. It starts only from
the schedule (08:17 UTC) and from a manual dispatch, only on `master`, in the `static-site` environment, with
`contents: read` and a 60 minute limit. Runs queue (no cancel). A test (`test/workflow.test.mjs`) asserts these properties.

### How it works

1. **Detect** (`publish.mjs check`, no `npm ci`): download `state/manifest.jsonl.gz`, fetch `/stations/slugs/all?_pub=<token>`
   (about 2 MB, bypasses the 24 h edge cache), diff by `updatedAt`. No difference: the job ends here
   (`changed=false`) and the later steps are skipped.
2. **Render** (`publish.mjs run`, after `npm ci --ignore-scripts`): restore the build stored in `state/build.tgz` (the
   installed Next version must equal the build's), start `next start` with the cache-busting preload and render the
   affected countries plus the global pages. Unchanged stations are carried from the manifest, not re-rendered.
3. **Publish**: guards, then upload the delta, delete removed stations and gone pages, and write the manifest LAST.
   A failed run changes nothing that is published and is retried the next day.
4. The job summary shows counts only.

Dispatch inputs: `countries` (e.g. `gt,co`: re-render those countries completely even if nothing changed; there is no
force-all) and `dry_run` (default true: everything except the R2 writes; scheduled runs are never dry). Credentials are
passed to the `check` and `Publish` steps only, never to `npm ci`, and `next start` does not receive them.

### Owner setup (once)

1. Cloudflare dashboard, R2, Manage API tokens: create a token with permission **Object Read & Write** scoped to the
   bucket `emisoras-web` only. It cannot touch Workers or `emisoras-logos`. Keep the Access Key ID and Secret Access Key.
2. GitHub, Settings, Environments: create `static-site`; restrict deployment branches to `master`.
   Add the environment secrets `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`, and the variable `R2_ACCOUNT_ID`
   (optional variables: `R2_BUCKET`, `PUBLISH_API_BASE`, `MAX_UPLOADS`, `MAX_DELETES`).
   The repository is public: never print secrets, and do not add steps that upload `dist/publish` as an artifact.
3. Seed the state (below), merge to `master`, then run the workflow by hand with `dry_run` true and read the summary
   before the first real run.

### Code release procedure (and re-seeding the state)

A code release (any change that alters the rendered HTML, a Next or dependency upgrade, a new country) is manual,
because the stored build, the installed Next and the published pages must all come from the same build:

1. Disable the workflow (Actions, Disable workflow) so no daily run sees a half-seeded state.
2. `npm ci`, `NEXT_PUBLIC_API_URL=https://api.emisoraslatinas.online/api npx next build`, `npm run static:render`, upload
   the lists, deploy the Worker (sections above).
3. `npm run static:pack-state -- --manifest=dist/manifest.jsonl`, then upload the two files to the bucket, build first and
   manifest last:
   `npx wrangler r2 object put emisoras-web/state/build.tgz --file dist/state/build.tgz --content-type application/gzip --remote`
   `npx wrangler r2 object put emisoras-web/state/manifest.jsonl.gz --file dist/state/manifest.jsonl.gz --content-type application/gzip --remote`
   The manifest must be the one of the render whose pages are fully uploaded.
4. Re-enable the workflow and dispatch it once with `dry_run` true.

### Rollback

R2 has no object versioning and each publish overwrites the state manifest, so keep the `dist/` of the last full render.
- One bad station: fix it in the admin (this bumps `updatedAt`); the next run republishes it. To republish a whole
  country without waiting, dispatch with `countries=<cc>` and `dry_run` false.
- A bad publish or a bad code release: disable the workflow, then redo the code release procedure from the last good
  build (full render, upload, Worker deploy, re-seed). Worker rollbacks use `wrangler rollback`.
- Stop the automation at any time by disabling the workflow; the site keeps serving what is in R2.

### Limits

- GitHub disables scheduled workflows in a public repository after 60 days without repository activity. Re-enable it in the
  Actions tab (or push a commit). The schedule can also start late under load.
- Detection is by `updatedAt`. Edits that do not bump it (raw SQL, bulk scripts, country texts) are invisible: dispatch
  with `countries` for the affected countries.
- Related-station blocks of unchanged stations can lag until their own `updatedAt` changes (same as `--incremental`).
- Genre and region pages are refreshed only for affected countries; a link known from the manifest that now answers 404 is
  deleted (`gone`), any other failure stops the run.
- A new country, a Next upgrade or any code change needs the manual code release. A 1% render failure is tolerated; more
  fails the run. The guards (`MAX_UPLOADS`, `MAX_DELETES`, the feed at least 90% of the published stations) stop
  runaway runs; raise them only after reading the plan.
- The workflow actions are pinned to the commit SHAs their `v4` tags pointed to on 2026-11-30; update them deliberately.

## Known gaps

- `public/` files (`robots.txt`, `ads.txt`, flags, logos) are served by static assets, not R2.
- `<cc>-index` sitemaps are skipped unless `--sitemap-indexes` (nothing links to them and each reloads
  the 1.9 MB slug list from the backend).
- Admin pages are rendered as the app builds them; their data loads client side.
- `/api/revalidate` does not exist on the static site; republishing is task T6.
