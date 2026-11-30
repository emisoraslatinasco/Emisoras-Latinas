# Cloudflare static hosting

## Objective
Serve www.emisoraslatinas.online from pre-rendered pages in R2 through a minimal Worker, replacing Vercel.

## Why
Vercel Hobby paused the site a second time (2026-11-29); the one-time unblock is spent. Free tiers only.

## Constraints
- Worker Free: 100k req/day, 10 ms CPU, 50 subrequests. R2 Free: 10 GB, 1M class A, 10M class B per month.
- Do not touch the `emisoras-logos` bucket. New bucket: `emisoras-web`. Account: Emisoraslatinasco.
- Render politely: backend is Render Free + Supabase Free (about 4 KB per station detail response).
- Maintenance Worker stays until the new origin is verified.
- Owner's uncommitted work in the main checkout is out of scope.

## Design
- `next build` + local `next start`; a crawler saves HTML and full RSC payload per URL.
- `/_next/static` and `public/` deploy as Workers static assets (no Worker invocation).
- Worker maps URL + RSC header to an R2 key and streams it. Non-200 pages are never published;
  404 and redirects are explicit. Segment-prefetch requests are answered without reading R2.
- Incremental runs reuse a manifest keyed by station `updatedAt`.
- Publishing is fail-safe: upload is skipped when too many pages fail or the page count collapses.

## TDD
On (global config). Runner: `node --test` (built in; the repo has no other runner).

## Delivery
Strategy: ask-on-risk. Forecast: about 600 authored lines. Nothing is pushed without the owner's decision.

## Tasks
- [x] T1 Worker + routing tests (delegated) - commit 01da7b54. Evidence: 29 Worker/path tests green; `wrangler dev --local` with seeded local R2 answered home, country, station, RSC, `_rsc`, 204 prefetch, 404, 308 trailing slash, sitemap `?page`, llms, chunk (assets), encoded traversal, `/api/revalidate` 405/404, stored 308 redirect, ETag 304; `wrangler deploy --dry-run` OK. `wrangler dev` caught one defect (named exports break workerd), fixed with a regression test.
- [x] T2 Renderer/crawler with manifest + tests (delegated) - commit a14e81a7. Evidence: 83 tests green (`npm run static:test`); `render.mjs --country=gt --limit=40` -> 116 pages, 0 failures, 226 objects in 6 lists, 4 API calls, `next start` stopped. Verification still pending for T3-T5: a full render has not been run.
- [x] T3 Local rehearsal (inline). Evidence: local routes correct; client navigation stayed in the same document, no JS errors, a real stream played 16 s. Audio stops when leaving a station by existing design (`IntegratedPlayer.tsx:42-47`).
- [x] T4 Bucket, preview, CPU check (inline). Evidence: CPU p50 0 / p95 1 / max 2 ms over 51 captured of 180 requests (partial sample), 180/180 expected codes. Hardening found in review: commit 81bfc7c9.
- [x] T5 Upload and cut-over (inline) - commit 9f0c67e2. Full render: 24,500 pages, 22,296 stations, 0 failures, 33 countries.
  - 2026-11-30 00:08 local: all 24,500 non-RSC objects uploaded; 399 objects covering 33 countries byte-identical on preview and again on www; `www.emisoraslatinas.online/*` moved to `emisoras-web`; workers.dev disabled (404).
  - Regression found after cut-over: `http://www` answered 200 (no HTTPS redirect). RED 1 failing, GREEN 88/88, redeployed, 301 verified.
  - `emisoras-maintenance` was NOT deleted: parked on `/__maintenance` (`wrangler.parked.toml`) as rollback. Deleting it is the owner's decision.
  - Rollback: move the www route off `emisoras-web`, then deploy `ops/maintenance-worker/wrangler.toml` (wrangler refuses a route owned by another Worker).
  - Upload finished 2026-11-30 02:06 local: 48,962/48,962 keys, 3 retries recovered. Final check on www: 207 RSC payloads and 267 other objects byte-identical, browser navigation and playback OK. Not verified: admin login on the new site. Engram mirror pending (ambiguous project).
- [ ] T6 Backend republish flow after admin edits

## Acceptance
- Home, country, station, legal, sitemap, robots, llms: 200 with the right content-type. Unknown: 404. Apex: 301.
- Client navigation works and audio keeps playing. No 1102 errors on preview.

## Findings from T1/T2 (for T3-T6)
- Node 22.23: `node --test ops/static-site` fails (directory is treated as a module). Use `npm run static:test` (glob).
- Route declaration: T1 and T2 were written by one delegated writer (trigger: 2+ non-trivial files, mapping 4+ files).
- Next 16 client: RSC miss must be a non-flight/non-ok response (`fetch-server-response.js` -> full navigation); prefetches
  (`Next-Router-Prefetch`/`Next-Router-Segment-Prefetch`) answered 204 are cache misses (`segment-cache/cache.js`).
  Each prefetch still invokes the Worker (Free plan: 100k/day). Consider `prefetch={false}` on station-card links later.
- `/stations/slugs/all` (1.9 MB) was observed to be refetched on every sitemap render (probably Next 2 MB data-cache item limit; cause not
  verified), so each sitemap render hits the backend. Sitemaps render one at a time; `<cc>-index` sitemaps are opt-in (`--sitemap-indexes`).
- Genre/region pages are discovered from links in rendered HTML (GT sample: 37 genre + 17 region pages after 40 stations).
- API usage so far: the real `next build` needs about 320 requests (it loads every country); full render estimate is in the README.
