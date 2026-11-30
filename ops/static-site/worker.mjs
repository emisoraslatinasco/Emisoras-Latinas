// Cloudflare Worker that serves the pre-rendered site from the R2 bucket bound as PAGES.
// Static assets (/_next/static, public/) are served by the `assets` binding before this
// code runs. Everything here is deliberately cheap: one R2 read, streamed, no parsing.
//
// How the Next.js 16 client behaves (node_modules/next/dist/client/components):
//  - Navigation fetches the URL with `RSC: 1` (+ `_rsc=<hash>` query). The response must
//    be ok and `content-type: text/x-component`, otherwise fetch-server-response.js falls
//    back to a full page load (doMpaNavigation). That is what an RSC miss relies on.
//  - Link prefetches add `Next-Router-Prefetch` and/or `Next-Router-Segment-Prefetch`.
//    Static storage cannot answer them; segment-cache/cache.js treats 204 as an explicit
//    cache miss, rejects the entry for 10 s, and the later click performs a normal
//    dynamic RSC request that this Worker serves from R2.

import { parseRequestPath, classify, objectKey, parsePageParam, canonicalPath, NOT_FOUND_KEY, REDIRECT_CONTENT_TYPE } from './lib/paths.mjs';


const HTML_TYPE = 'text/html; charset=utf-8';
const RSC_TYPE = 'text/x-component';
const BROWSER_CACHE = 'public, max-age=300, must-revalidate';
const VARY = 'RSC, Next-Router-State-Tree, Next-Router-Prefetch, Next-Router-Segment-Prefetch';

const RAW_TYPES = {
  xml: 'application/xml',
  txt: 'text/plain; charset=utf-8',
  jpg: 'image/jpeg',
};

function plain(status, body, extra = {}) {
  return new Response(body, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra },
  });
}

function unavailable() {
  return plain(503, 'Service temporarily unavailable', { 'retry-after': '30' });
}

function rawType(key, stored) {
  if (stored) return stored;
  const ext = key.split('.').pop();
  return RAW_TYPES[ext] ?? 'application/octet-stream';
}

function etagMatches(header, etag) {
  if (!header || !etag) return false;
  const strip = (v) => v.trim().replace(/^W\//, '');
  const target = strip(etag);
  return header === '*' || header.split(',').some((v) => strip(v) === target);
}

function isSafeRedirectTarget(target) {
  return /^\/(?!\/)[^\s\\]*$/.test(target);
}

async function notFound(env, isHead) {
  let stored;
  try {
    stored = await env.PAGES.get(NOT_FOUND_KEY);
  } catch {
    return unavailable();
  }
  if (!stored?.body) return plain(404, isHead ? null : 'Not found');
  return new Response(isHead ? null : stored.body, {
    status: 404,
    headers: { 'content-type': HTML_TYPE, 'cache-control': 'public, max-age=60', vary: VARY, 'x-content-type-options': 'nosniff' },
  });
}

async function handle(request, env) {
  const method = request.method;
  if (method !== 'GET' && method !== 'HEAD') return plain(405, 'Method not allowed', { allow: 'GET, HEAD' });
  const isHead = method === 'HEAD';

  const url = new URL(request.url);
  // Local rehearsal runs on http, so only the public host is upgraded.
  if (url.protocol === 'http:' && url.hostname === 'www.emisoraslatinas.online') {
    url.protocol = 'https:';
    return new Response(null, { status: 301, headers: { location: url.href, 'cache-control': 'public, max-age=3600' } });
  }
  const parsed = parseRequestPath(url.pathname);
  if (!parsed.ok) return plain(404, 'Not found');
  const { segments } = parsed;

  // Never expose application routes that only make sense with a Next server.
  if (segments[0] === 'api' || segments[0] === '_next') return plain(404, 'Not found');

  if (parsed.trailingSlash) {
    return new Response(null, { status: 308, headers: { location: canonicalPath(segments) + url.search, 'cache-control': 'public, max-age=3600' } });
  }

  const kind = classify(segments);
  const h = request.headers;
  const isRsc = kind === 'html' && (h.get('rsc') === '1' || url.searchParams.has('_rsc'));

  if (isRsc && (h.has('next-router-prefetch') || h.has('next-router-segment-prefetch'))) {
    return new Response(null, { status: 204, headers: { 'cache-control': 'public, max-age=3600', vary: VARY } });
  }

  let key;
  if (kind === 'raw') {
    const page = segments[0] === 'sitemaps' ? parsePageParam(url.search) : undefined;
    if (page === null) return plain(404, 'Not found');
    key = objectKey('raw', segments, page);
  } else {
    key = objectKey(isRsc ? 'rsc' : 'html', segments);
  }

  let obj;
  try {
    obj = isHead
      ? await env.PAGES.head(key)
      : await env.PAGES.get(key, { onlyIf: new Headers(h.has('if-none-match') ? { 'if-none-match': h.get('if-none-match') } : {}) });
  } catch {
    return unavailable();
  }

  if (!obj) return isRsc ? plain(404, 'Not found') : kind === 'raw' ? plain(404, 'Not found') : notFound(env, isHead);

  const stored = obj.httpMetadata?.contentType;
  if (stored === REDIRECT_CONTENT_TYPE) {
    try {
      // HEAD and matched conditional reads carry no body, so read the target again.
      const full = !isHead && obj.body ? obj : await env.PAGES.get(key);
      const target = (full?.body ? await new Response(full.body).text() : '').trim();
      if (!isSafeRedirectTarget(target)) return unavailable();
      return new Response(null, { status: 308, headers: { location: target, 'cache-control': BROWSER_CACHE } });
    } catch {
      return unavailable();
    }
  }

  const headers = {
    'content-type': kind === 'raw' ? rawType(key, stored) : isRsc ? RSC_TYPE : HTML_TYPE,
    'cache-control': BROWSER_CACHE,
    'x-content-type-options': 'nosniff',
  };
  if (kind === 'html') headers.vary = VARY;
  if (obj.httpEtag) headers.etag = obj.httpEtag;

  if (!isHead && (!obj.body || etagMatches(h.get('if-none-match'), obj.httpEtag))) {
    try {
      obj.body?.cancel?.();
    } catch {
      // The 304 below does not need the body.
    }
    delete headers['content-type'];
    return new Response(null, { status: 304, headers });
  }
  if (isHead && etagMatches(h.get('if-none-match'), obj.httpEtag)) {
    delete headers['content-type'];
    return new Response(null, { status: 304, headers });
  }

  return new Response(isHead ? null : obj.body, { status: 200, headers });
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch {
      return unavailable();
    }
  },
};
