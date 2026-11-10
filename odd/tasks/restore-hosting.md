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
- [ ] T2 Vercel one-time unblock request (owner action; draft text provided).
- [ ] T3 Oracle Always Free VM provisioning scripts: Node, build, systemd, cloudflared tunnel (`ops/oracle/`). Owner creates the account.
- [ ] T4 Cut-over: www -> tunnel on Oracle VM, remove maintenance Worker route, verify 200.
- [ ] T5 Cloudflare Cache Rule for HTML (`/radio/*`, long edge TTL) + Tiered Cache.
- [ ] T6 Bot Fight Mode / block abusive crawlers (keep search + GEO crawlers).
- [ ] T7 `vercel.json` ignoreCommand to skip builds for docs/odd-only changes (Vercel fallback).
- [ ] T8 Reduce per-page data-cache entries on station page (measure first).
- [ ] T9 Gate genre/region URLs in sitemap, re-add gradually.

## Acceptance criteria
- www returns 503 + Retry-After while down (T1), then 200 from the new origin (T4).
- Cloudflare serves cached HTML (`cf-cache-status: HIT`) for station pages on repeat GETs (T5).

## Progress
- 2026-11-10: T1 deployed and verified.
- 2026-11-10: branch `ops/restore-hosting` created; feature document created.

## Next step
T2 (owner sends unblock request) and T3 (owner creates Oracle Cloud Always Free account).
