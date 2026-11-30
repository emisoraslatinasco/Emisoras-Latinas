# Cloudflare Free runbook (www.emisoraslatinas.online)

Goal: keep the origin (Vercel Hobby now, Oracle VM later) far below free limits by
letting Cloudflare serve repeat HTML requests from its edge. Everything here is
dashboard-only and stays on the Cloudflare Free plan. Nothing in this folder is
applied automatically; run the steps manually once the origin is healthy.

Dashboard: Cloudflare > select zone `emisoraslatinas.online`.

## 0. What the app does that matters for caching (verified in the repo)

- No `cookies()` / `headers()` calls in `app/` pages, no auth in public pages, no
  middleware or proxy file. The only server-side header read is the revalidation
  webhook `POST /api/revalidate` (`x-revalidate-secret`).
- Ads (Adsterra, banners) and the cookie-consent banner are client-side scripts.
  Any cookies are set in the browser by third parties, not by `Set-Cookie` from the
  origin, so public HTML is identical for every visitor. Caching it is safe.
  Not verified: whether the home page (`app/page.tsx`) or `HomeContent` varies
  server-side per request; it picks the country in the browser. Check
  `curl -sI https://www.emisoraslatinas.online/` for `set-cookie` and `vary`
  before caching `/` (see step 6).
- Non-public routes, which must bypass cache:
  - `/api/*` (revalidation webhook, POST only, secret header)
  - `/admin-emisoras*` (admin UI, client-side token auth)
  - `/_next/image*` is fine to cache (images are served from R2 via `img.` anyway)
- `api.emisoraslatinas.online` and `img.emisoraslatinas.online` are separate
  hostnames; every rule below is scoped to the `www` host so they are untouched.
- Freshness trade-off: the Vercel on-demand revalidation webhook
  (`/api/revalidate`) refreshes the origin cache but does NOT purge Cloudflare.
  With a long edge TTL, an admin edit can stay stale at the edge until the TTL
  expires or you purge the URL (step 4).

## 1. Cache Rule for HTML (T5)

Caching > Cache Rules > Create rule. Free allows 10 cache rules.

Rule A, "www station and country HTML":
- Expression (edit expression):
  `(http.host eq "www.emisoraslatinas.online" and starts_with(http.request.uri.path, "/radio/") and not starts_with(http.request.uri.path, "/api/"))`
- Cache eligibility: Eligible for cache.
- Edge TTL: "Ignore cache-control header and use this TTL" = 1 day to 7 days.
  - 7 days gives the best hit ratio for the 22k station pages; 1 day limits
    staleness after admin edits. Suggested: 7 days, and purge by URL on edits.
  - Add a status-code TTL for 500-599 = "No store" so an outage response is never
    pinned for days. (Believed supported in Cache Rules "Status code TTL"; confirm
    it is offered in your dashboard.)
- Browser TTL: "Override origin and use this TTL" = 5 minutes (short, so
  browsers revalidate against the edge).
- Cache key: leave the default (query string included). Optionally ignore
  tracking params (`utm_*`, `fbclid`, `gclid`) to avoid cache fragmentation;
  Free supports a custom cache key with query-string exclusions.

Rule B, "home page" (only after step 6 confirms no per-user headers):
- Expression: `(http.host eq "www.emisoraslatinas.online" and http.request.uri.path eq "/")`
- Eligible for cache, Edge TTL 1 hour, Browser TTL 5 minutes.

Rule C, "bypass" (place it FIRST in the list, rules are evaluated in order):
- Expression:
  `(http.host eq "www.emisoraslatinas.online" and (starts_with(http.request.uri.path, "/api/") or starts_with(http.request.uri.path, "/admin-emisoras") or http.request.uri.query contains "preview"))`
- Cache eligibility: Bypass cache.

Do not create these rules while the maintenance Worker is still on the route, the
Worker answers before the cache. Create them right after the cut-over (section 5).

Verify (use GET, not HEAD, per memory `egress-root-cause`):
```
curl -s -o /dev/null -D - https://www.emisoraslatinas.online/radio/colombia | rg -i "cf-cache-status|age|cache-control"
```
First request `cf-cache-status: MISS`/`EXPIRED`, second `HIT`. `cf-cache-status:
DYNAMIC` means the rule did not match.

## 2. Tiered Cache

Caching > Tiered Cache > Enable "Smart Tiered Cache Topology" (free on every
plan). Fewer data centers contact the origin: with 22k URLs times many edge
locations, this is the main lever against the "long tail" cache misses.

## 3. Bot Fight Mode and crawlers (T6)

Security > Bots > Bot Fight Mode (Free).
- Per Cloudflare docs it targets traffic it classifies as definitely automated and
  is documented to leave verified bots such as Googlebot and Bingbot alone. This
  is an expectation from the docs, not something verified on this zone: after
  enabling, watch Security > Events for 24-48h and Search Console crawl stats for
  a drop in crawl requests or 403/challenge responses.
- Known caveat: Bot Fight Mode cannot be bypassed with a custom skip rule on the
  Free plan, and challenges can break legitimate non-browser clients. Uncertain
  whether every AI crawler (GPTBot, ClaudeBot, PerplexityBot) is treated as a
  verified bot; some may be challenged. If they show up in Security > Events as
  challenged, turn Bot Fight Mode off and rely on the WAF rules below instead.
- Leave "Block AI bots" and the Cloudflare managed `robots.txt` OFF: the site
  deliberately welcomes AI crawlers for GEO (`public/robots.txt`, `/llms.txt`).
  Cloudflare's managed robots.txt would append Disallow rules for them.

## 4. WAF custom rules (Security > WAF > Custom rules, Free allows 5)

Allow search and AI crawlers first; challenge or block the rest of obvious
scrapers. Field `cf.client.bot` is true for Cloudflare-verified bots (available on
Free). Adjust after reviewing Security > Events.

Rule 1, "Allow good crawlers" (action: Skip, skip remaining custom rules):
`(http.host eq "www.emisoraslatinas.online" and (cf.client.bot or http.user_agent contains "GPTBot" or http.user_agent contains "OAI-SearchBot" or http.user_agent contains "ClaudeBot" or http.user_agent contains "PerplexityBot"))`
Note: matching on User-Agent alone is spoofable. Acceptable here because the
allow only skips later rules; it does not bypass Bot Fight Mode or the cache.

Rule 2, "Block known abusive clients" (action: Managed Challenge, or Block once
confirmed):
`(http.host eq "www.emisoraslatinas.online" and not cf.client.bot and (http.user_agent contains "python-requests" or http.user_agent contains "Go-http-client" or http.user_agent contains "curl/" or http.user_agent contains "scrapy" or http.user_agent eq ""))`
Keep a Skip exception for your own monitoring IP if you probe with curl.

Rule 3, "Rate limit crawling of station pages": Free includes one rate-limiting
rule (Security > WAF > Rate limiting rules; period options are limited on Free,
10 seconds is believed to be the only period, confirm in the dashboard).
- Match: `starts_with(http.request.uri.path, "/radio/") and not cf.client.bot`
- Threshold: for example 60 requests per 10 seconds per IP, action Managed
  Challenge or Block for the shortest allowed duration.

Because cached HTML is answered from the edge, WAF rules still run first, so
blocked scrapers never reach Vercel.

Purge on edit (optional): Caching > Configuration > Purge Cache > Custom Purge
(by URL) for a single edited station page. Purge Everything resets the whole edge
cache and sends a miss storm to the origin; avoid it on Vercel Hobby.

## 5. Cut-over: remove the maintenance Worker (T4 follow-up)

Do this only when the new origin answers 200 for `/` and `/radio/colombia`.

1. Verify the origin directly (bypassing the Worker), for example the Vercel
   preview URL or the Oracle tunnel hostname, returns 200.
2. Workers & Pages > `emisoras-maintenance` > Settings > Domains & Routes: delete
   the route `www.emisoraslatinas.online/*`. (Equivalent CLI: empty the `routes`
   array in `ops/maintenance-worker/wrangler.toml` and redeploy, or
   `wrangler delete emisoras-maintenance`; route and worker are in account
   Emisoraslatinasco.)
3. Make sure the `www` DNS record is proxied (orange cloud) and points to the new
   origin (Vercel CNAME or the cloudflared tunnel hostname).
4. Create the Cache Rules from section 1 now.
5. Purge the single URLs `https://www.emisoraslatinas.online/` and
   `https://www.emisoraslatinas.online/radio/colombia` (Purge by URL) in case a
   503 was cached.
6. Verify two consecutive GETs: 200, second one `cf-cache-status: HIT`.
7. Keep the Worker code in the repo; to roll back, redeploy it with the route.

## 6. Pre-flight check for caching `/` (Rule B)

```
curl -s -D - -o /dev/null https://www.emisoraslatinas.online/ | rg -i "set-cookie|vary|cache-control"
```
If `set-cookie` appears, do not cache `/`. A `vary: rsc, next-router-state-tree,...`
header is normal for the App Router; keep the default cache key so RSC requests
(`?_rsc=`) and HTML are cached separately.
