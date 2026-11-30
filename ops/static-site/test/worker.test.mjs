import test from 'node:test';
import assert from 'node:assert/strict';
import * as workerModule from '../worker.mjs';
import { REDIRECT_CONTENT_TYPE } from '../lib/paths.mjs';

const worker = workerModule.default;

// workerd treats every named export as an entrypoint class/handler and refuses to boot
// when one is a plain value or function (found with `wrangler dev`).
test('the module exports nothing but the default handler', () => {
  assert.deepEqual(Object.keys(workerModule), ['default']);
});

function fakeBucket(objects, { throwOn } = {}) {
  const calls = [];
  const mk = (key, o) => ({
    key,
    size: o.body.length,
    httpEtag: o.etag ?? `"etag-${key}"`,
    httpMetadata: { contentType: o.contentType },
    body: new Response(o.body).body,
    text: async () => o.body,
  });
  return {
    calls,
    async get(key, opts) {
      calls.push(['get', key, opts]);
      if (throwOn === key || throwOn === '*') throw new Error('R2 down');
      const o = objects[key];
      if (!o) return null;
      const obj = mk(key, o);
      const inm = opts?.onlyIf?.get?.('if-none-match');
      if (inm && inm === obj.httpEtag) delete obj.body;
      return obj;
    },
    async head(key) {
      calls.push(['head', key]);
      if (throwOn === key || throwOn === '*') throw new Error('R2 down');
      const o = objects[key];
      if (!o) return null;
      const obj = mk(key, o);
      delete obj.body;
      return obj;
    },
  };
}

const HTML = 'text/html; charset=utf-8';
const store = {
  html: { body: '<h1>home</h1>', contentType: HTML },
  rsc: { body: '0:home', contentType: 'text/x-component' },
  'html/radio/gt': { body: '<h1>gt</h1>', contentType: HTML },
  'rsc/radio/gt': { body: '0:gt', contentType: 'text/x-component' },
  'html/radio/gt/genero/POP': { body: '/radio/gt/genero/pop', contentType: REDIRECT_CONTENT_TYPE },
  'raw/llms.txt': { body: '# llms', contentType: 'text/plain; charset=utf-8' },
  'raw/sitemaps/co': { body: '<urlset/>', contentType: 'application/xml' },
  'raw/sitemaps/co.p2': { body: '<urlset p2/>', contentType: 'application/xml' },
  'meta/not-found.html': { body: '<h1>404</h1>', contentType: HTML },
};

function call(path, { method = 'GET', headers = {}, objects = store, bucketOpts } = {}) {
  const bucket = fakeBucket(objects, bucketOpts);
  const req = new Request(`https://www.example.test${path}`, { method, headers });
  return worker.fetch(req, { PAGES: bucket }).then((res) => ({ res, bucket }));
}

test('serves the home html with correct headers', async () => {
  const { res, bucket } = await call('/');
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '<h1>home</h1>');
  assert.equal(res.headers.get('content-type'), HTML);
  assert.match(res.headers.get('cache-control'), /must-revalidate/);
  assert.match(res.headers.get('cache-control'), /max-age=\d+/);
  assert.equal(res.headers.get('etag'), '"etag-html"');
  assert.match(res.headers.get('vary'), /rsc/i);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(bucket.calls[0][1], 'html');
});

test('serves an rsc payload for the RSC header and for _rsc', async () => {
  for (const [path, headers] of [
    ['/radio/gt', { RSC: '1' }],
    ['/radio/gt?_rsc=abc12', {}],
  ]) {
    const { res, bucket } = await call(path, { headers });
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('content-type'), 'text/x-component');
    assert.equal(await res.text(), '0:gt');
    assert.equal(bucket.calls[0][1], 'rsc/radio/gt');
  }
});

test('prefetch and segment-prefetch requests never read R2', async () => {
  for (const headers of [
    { RSC: '1', 'Next-Router-Prefetch': '1', 'Next-Router-Segment-Prefetch': '/_tree' },
    { RSC: '1', 'Next-Router-Segment-Prefetch': '/_index' },
    { RSC: '1', 'Next-Router-Prefetch': '2' },
  ]) {
    const { res, bucket } = await call('/radio/gt?_rsc=zz', { headers });
    assert.equal(res.status, 204);
    assert.equal(bucket.calls.length, 0);
    assert.match(res.headers.get('vary'), /next-router-segment-prefetch/i);
    assert.match(res.headers.get('cache-control'), /max-age=\d+/);
    assert.equal(await res.text(), '');
  }
});

test('rsc miss answers a non-flight 404 so the client falls back to a full navigation', async () => {
  const { res } = await call('/radio/zz', { headers: { RSC: '1' } });
  assert.equal(res.status, 404);
  assert.doesNotMatch(res.headers.get('content-type'), /x-component/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('html miss returns the stored not-found page with 404', async () => {
  const { res, bucket } = await call('/radio/zz');
  assert.equal(res.status, 404);
  assert.equal(await res.text(), '<h1>404</h1>');
  assert.equal(res.headers.get('content-type'), HTML);
  assert.deepEqual(bucket.calls.map((c) => c[1]), ['html/radio/zz', 'meta/not-found.html']);
});

test('html miss without a stored not-found page is still a clean 404', async () => {
  const { res } = await call('/radio/zz', { objects: {} });
  assert.equal(res.status, 404);
  assert.equal(await res.text(), 'Not found');
});

test('only GET and HEAD are allowed', async () => {
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
    const { res, bucket } = await call('/radio/gt', { method });
    assert.equal(res.status, 405, method);
    assert.equal(res.headers.get('allow'), 'GET, HEAD');
    assert.equal(bucket.calls.length, 0);
  }
});

test('/api/revalidate is never served by the worker', async () => {
  let r = await call('/api/revalidate', { method: 'POST' });
  assert.equal(r.res.status, 405);
  r = await call('/api/revalidate');
  assert.equal(r.res.status, 404);
  assert.equal(r.bucket.calls.length, 0);
});

test('trailing slash redirects with 308 and keeps the query', async () => {
  const { res, bucket } = await call('/radio/gt/?page=2');
  assert.equal(res.status, 308);
  assert.equal(res.headers.get('location'), '/radio/gt?page=2');
  assert.equal(bucket.calls.length, 0);
});

test('malicious paths give 404 without touching R2 and never throw', async () => {
  for (const p of ['/radio/a%2Fb', '/radio/%E0%A4%A', '/radio/a%00b', '/radio//gt', '/_next/static/chunks/old.js']) {
    const { res, bucket } = await call(p);
    assert.equal(res.status, 404, p);
    assert.equal(bucket.calls.length, 0, p);
  }
});

test('dot segments are resolved by the URL parser and can never escape the key prefix', async () => {
  const { res, bucket } = await call('/radio/%2e%2e/%2e%2e/x');
  assert.equal(res.status, 404);
  for (const c of bucket.calls) assert.ok(!c[1].includes('..'), c[1]);
});

test('stored redirects are served as 308', async () => {
  const { res } = await call('/radio/gt/genero/POP');
  assert.equal(res.status, 308);
  assert.equal(res.headers.get('location'), '/radio/gt/genero/pop');
});

test('an unsafe stored redirect target is refused', async () => {
  const objects = { 'html/x': { body: '//evil.test', contentType: REDIRECT_CONTENT_TYPE } };
  const { res } = await call('/x', { objects });
  assert.equal(res.status, 503);
});

test('R2 failures give 503 with Retry-After and no-store', async () => {
  const { res } = await call('/radio/gt', { bucketOpts: { throwOn: '*' } });
  assert.equal(res.status, 503);
  assert.ok(Number(res.headers.get('retry-after')) > 0);
  assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('If-None-Match yields 304 without a body', async () => {
  const { res } = await call('/radio/gt', { headers: { 'If-None-Match': '"etag-html/radio/gt"' } });
  assert.equal(res.status, 304);
  assert.equal(await res.text(), '');
  assert.equal(res.headers.get('etag'), '"etag-html/radio/gt"');
});

test('weak validators from intermediaries also match', async () => {
  const bucket = {
    get: async (key) => ({ key, httpEtag: '"abc"', httpMetadata: { contentType: HTML }, body: new Response('x').body, size: 1 }),
  };
  const res = await worker.fetch(new Request('https://t.test/', { headers: { 'If-None-Match': 'W/"abc"' } }), { PAGES: bucket });
  assert.equal(res.status, 304);
});

test('HEAD uses head() and returns no body', async () => {
  const { res, bucket } = await call('/radio/gt', { method: 'HEAD' });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '');
  assert.equal(bucket.calls[0][0], 'head');
  assert.equal(res.headers.get('content-type'), HTML);
});

test('sitemap pages map to distinct keys and keep their xml type', async () => {
  let r = await call('/sitemaps/co');
  assert.equal(r.bucket.calls[0][1], 'raw/sitemaps/co');
  assert.equal(r.res.headers.get('content-type'), 'application/xml');
  r = await call('/sitemaps/co?page=2');
  assert.equal(r.bucket.calls[0][1], 'raw/sitemaps/co.p2');
  assert.equal(await r.res.text(), '<urlset p2/>');
  r = await call('/sitemaps/co?page=abc');
  assert.equal(r.res.status, 404);
  assert.equal(r.bucket.calls.length, 0);
});

test('txt route uses its stored content type', async () => {
  const { res } = await call('/llms.txt');
  assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
});

test('html ignores client-side query params', async () => {
  const { bucket } = await call('/radio/gt?page=3&q=salsa&categories=pop');
  assert.equal(bucket.calls[0][1], 'html/radio/gt');
});

test('raw routes never get the RSC treatment', async () => {
  const { res, bucket } = await call('/llms.txt', { headers: { RSC: '1' } });
  assert.equal(res.status, 200);
  assert.equal(bucket.calls[0][1], 'raw/llms.txt');
});

test('plain http on the public host redirects to https without reading R2', async () => {
  const PAGES = fakeBucket({});
  const res = await worker.fetch(new Request('http://www.emisoraslatinas.online/radio/co?page=2'), { PAGES });
  assert.equal(res.status, 301);
  assert.equal(res.headers.get('location'), 'https://www.emisoraslatinas.online/radio/co?page=2');
  assert.deepEqual(PAGES.calls, []);
});
