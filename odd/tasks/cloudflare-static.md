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
- [ ] T1 Worker + routing tests (delegated)
- [ ] T2 Renderer/crawler with manifest + tests (delegated)
- [ ] T3 Local rehearsal with one small country in `wrangler dev`, browser check (inline)
- [ ] T4 Bucket `emisoras-web`, workers.dev preview, CPU check (inline)
- [ ] T5 Full render, upload, verification, cut-over, maintenance Worker removal (inline)
- [ ] T6 Backend republish flow after admin edits

## Acceptance
- Home, country, station, legal, sitemap, robots, llms: 200 with the right content-type. Unknown: 404. Apex: 301.
- Client navigation works and audio keeps playing. No 1102 errors on preview.
