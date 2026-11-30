# Automatic publishing of admin edits

## Objective
Republish admin edits to www once a day from GitHub Actions, without the owner's PC. Continues T6 of `cloudflare-static.md`.

## Evidence that shaped the design
- Repository is public: free runner minutes, but logs are public and `schedule` runs only from the default branch (`master`).
- A full republish is 48,962 R2 writes; daily that exceeds the 1M/month free limit.
- Re-rendering unchanged pages is not byte-stable (random request ids, chunk order), so HTML hashes cannot detect changes.
- Country listings are about 6.5 KB per station: a daily full walk could use about 4.4 GB/month of Supabase egress.
- `/stations/slugs/all` is 1.9 MB and carries slug, country and updatedAt. The edge caches API responses for 24 h; an
  unknown query parameter bypasses it (cf-cache-status MISS observed). Fresh diff against the published manifest: 0 changes.
- A trimmed `.next` (no cache, no ISR output; 15.5 MB) built on Windows renders correctly on Windows and in a Linux container.
  ISR output must be removed or `next start` serves stale country pages.

## Design
- Private objects in bucket `emisoras-web` under `state/` (not reachable: the Worker only maps html/, rsc/, raw/, meta/):
  trimmed build, published manifest.
- Daily: fetch the slug feed with a cache-busting parameter, diff with the manifest. No change: stop before `npm ci`.
- Otherwise render only affected countries plus global pages, reuse unchanged stations, upload the delta, delete removed
  stations, write the manifest LAST (a failed run is retried the next day).
- Guards: maximum uploads and deletions per run, feed collapse check, build/Next version match.
- One credential: R2 S3 token, Object Read & Write, only bucket `emisoras-web`. It cannot touch Workers or `emisoras-logos`.
- Code releases stay manual (full render, upload, Worker deploy, state seed).

## Constraints
Local only. Push, merge to master, token creation, state seeding and the first run need the owner's decision.

## TDD
On (global config). Runner: `npm run static:test`.

## Delivery
ask-on-risk. Forecast about 700 authored lines (over 400: ask for the chain strategy before any PR).

## Tasks
- [x] P1 Change detection and partial incremental render (delegated)
  - Evidence: RED 4 new suites failing (88 pass, 4 fail: modules missing), then GREEN 126/126 `npm run static:test`.
    Files: `lib/changes.mjs`, `lib/bust-preload.mjs`, `lib/api.mjs` (feed), `lib/run.mjs` (remoteBaseline, rerenderCountries, gone).
- [x] P2 S3 client, guarded publish, state pack (delegated)
  - Evidence: RED 3 new suites failing (module missing; 126 pass, 3 fail), then GREEN 168/168 `npm run static:test`; `npx tsc --noEmit` clean.
    SigV4 signer matches the AWS GET example vector (and the PUT one); the fake S3 server recomputes every signature itself.
- [x] P3 Workflow and docs (delegated)
  - Evidence: RED `workflow.test.mjs` (workflow file missing, then 1 failing: package scripts), then GREEN; 181/181 `npm run static:test`, `npx tsc --noEmit` clean.
    Actions pinned to major tags (`@v4`): commit SHAs cannot be known offline; pin them before the first run.
- [ ] P4 End-to-end rehearsal on Linux against a local S3 server (inline)
- [ ] P5 Owner: token, push/merge, seed, first supervised run
