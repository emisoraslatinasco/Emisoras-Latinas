# Restore hosting (Vercel Hobby pause)

## Objective
Bring www.emisoraslatinas.online back online without paid plans, then cut usage so it stays within free tiers.

## Problem
Since 2026-11-05 Vercel paused the Hobby team (402 `DEPLOYMENT_DISABLED`) for exceeding Fast Origin Transfer.
30-day usage: ISR Writes 1.4M/200K, Fast Origin Transfer 26.38GB/10GB, CDN Requests 2.1M/1M, ISR Reads 1.7M/1M.
Hobby pauses do not lift automatically.

## Why
- ISR for ~22k station pages since 2026-10-13 (`77cb63a4`), plus genre/region pages added 2026-11-02/03
  (`2d0af1bc`, `606891f8`, `cc79eaca`) and several deploys that each start an empty ISR cache.
- Owner only accepts free plans (see memory `free-tier-only`).

## Scope / constraints
- Free tiers only: Cloudflare Free, Oracle Cloud Always Free, Vercel Hobby (fallback).
- Remote operations (Cloudflare, Vercel, Oracle) need explicit owner authorization per destination and credential.
- Do not commit unrelated pending work (seo-phase2, layout/ads edits) on this branch.

## TDD
Strict TDD configured globally, but the repo has no test runner (no test script or framework).
Tasks here are infra/config; checks are build + HTTP probes. Disclosed, not invented.

## Delivery
Strategy: ask-on-risk. Forecast: < 400 authored lines.

## Tasks
- [x] T1 Maintenance Worker: 503 + Retry-After on www (inline). Deployed 2026-11-10 to account Emisoraslatinasco (worker emisoras-maintenance, version c09fd108). Verified: www / and /radio/colombia -> 503 retry-after 3600; apex 301; api 200. Commit 2ecca483.
- [x] T2 Vercel one-time courtesy unblock granted 2026-11-10: limits x3 for 30 days; a second overage means Pro only. Origin verified via --resolve 76.76.21.21: / 200 HIT, /radio/co 200 STALE, station 200 HIT, no set-cookie.
- [ ] T3 Oracle Always Free VM provisioning scripts: Node, build, systemd, cloudflared tunnel (`ops/oracle/`). Owner creates the account.
- [x] T4 Cut-over 2026-11-10: origin stays on Vercel (unblocked); worker emisoras-maintenance deleted (code kept for rollback). Verified www 200, apex 301.
- [x] T5 Cloudflare Cache Rule for HTML (`/radio/*`, long edge TTL) + Tiered Cache. Runbook only (route: delegated); `ops/cloudflare/README.md`, commit e7d41947. Applied 2026-11-10 by owner: bypass + /radio/ rules (edge 7d; browser TTL 2h, Free minimum) and Smart Tiered Cache. Verified: station and /radio/co MISS then HIT; /, /admin-emisoras, /sitemap.xml DYNAMIC.
- [x] T6 Bot Fight Mode / block abusive crawlers (keep search + GEO crawlers). Runbook sections 3-4 in the same README (e7d41947); Bot Fight vs AI-crawler behavior is flagged as unverified.
- [x] T7 `vercel.json` ignoreCommand to skip builds for docs/odd-only changes (Vercel fallback). Route: delegated. Commit 4f032b8c. Local check: docs-only HEAD (67c4ad81) -> exit 0 (skip); cc79eaca vs parent -> exit 1 (build).
- [x] T8 Reduce per-page data-cache entries on station page (measure first). Route: delegated. Investigation only, NO code change (see Findings T8).
- [x] T9 Gate genre/region URLs in sitemap, re-add gradually. Route: delegated. Commit 0b07fc75; `SITEMAP_INCLUDE_GENRE_REGION=true` re-enables (default off). tsc and eslint on the file clean.

## Acceptance criteria
- www returns 503 + Retry-After while down (T1), then 200 from the new origin (T4).
- Cloudflare serves cached HTML (`cf-cache-status: HIT`) for station pages on repeat GETs (T5).

## Findings T8 (ISR / data-cache writes)
- generateStaticParams: station page `[]`, genre `[]`, region `[]` (all with dynamicParams=true, generated on first
  visit, not at build). Country page and `/todas` return the 33 country codes, so 66 pages are prebuilt each deploy;
  that is small (not 22k).
- Fetch cache entries per render: station page = 1 data-cache entry (`/stations/<slug>/full`, revalidate 30d, tag
  `station-<slug>`). `generateMetadata` and the page issue the identical GET with identical options, so they share
  one entry (Next memoizes identical GETs within a render and the data-cache key is URL+options). Not measured
  empirically; based on code and Next behavior. So each first station visit = ~2 writes (page ISR + 1 fetch entry).
- Country, genre, region and `/todas` pages call `loadStationsByCountry`: paginated 100 per request, each page is its
  own data-cache entry (revalidate 6h), e.g. a 4.2k-station country = ~43 entries. An in-process Map cache dedupes
  within one server instance only, so a cold instance or a deploy re-reads them. Country pages regenerate every 6h:
  est. 22k/100 = ~220 chunk entries x 4/day x 30 = ~26k writes/month plus pages; about 2-3% of the 1.4M observed.
- Conclusion: the 1.4M writes are dominated by station pages being first-rendered by crawlers (22k pages x ~2 writes
  per full crawl, repeated because each deploy starts an empty cache), plus genre/region pages (thousands of new
  URLs, each with the country's paginated entries). Not a per-page-entries problem, so no code change made.
- Code left unchanged on purpose: raising the 6h revalidate of `getStationsByCountry` would cut ~20k writes/month
  but delays freshness of country listings (the admin webhook only revalidates the country path, not the chunk
  entries). Decision for the owner if still near the 200K limit after T7/T9 and Cloudflare.
- Expected impact of what shipped: T9 removes the genre/region discovery surge; T7 removes docs-only deploys (each
  one resets the ISR cache); Cloudflare HIT ratio (T5) prevents most repeat origin reads. Unverified until live.

## Progress
- 2026-11-10: T5-T9 done by a delegated writer (commits e7d41947, 0b07fc75, 4f032b8c); verification: tsc clean,
  eslint clean for the changed route (pre-existing unrelated errors in `radio/[country]/nosotros`).
- 2026-11-10: T1 deployed and verified.
- 2026-11-10: branch `ops/restore-hosting` created; feature document created.

## Next step
T2 (owner sends unblock request) and T3 (owner creates Oracle Cloud Always Free account).
