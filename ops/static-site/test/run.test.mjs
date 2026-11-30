import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { runRender } from '../lib/run.mjs';
import { Manifest } from '../lib/manifest.mjs';
import { REDIRECT_CONTENT_TYPE, NOT_FOUND_KEY } from '../lib/paths.mjs';

const ROUTES = {
  '/page': '/',
  '/_not-found/page': '/_not-found',
  '/radio/[country]/page': '/radio/[country]',
  '/radio/[country]/todas/page': '/radio/[country]/todas',
  '/radio/[country]/[slug]/page': '/radio/[country]/[slug]',
  '/llms.txt/route': '/llms.txt',
  '/sitemap.xml/route': '/sitemap.xml',
  '/sitemaps/[country]/route': '/sitemaps/[country]',
};

const page = (body) => `<!doctype html><html><body>${body}</body></html>`;

/** Fake `next start`: pages by path, rsc payloads for `RSC: 1`, hit counters. */
async function fakeNext({ gtStations = ['s1', 's2', 's3'], overrides = {} } = {}) {
  const hits = new Map();
  const routes = {
    '/': page('home'),
    '/radio/gt': page(`<script>{"numberOfItems":${gtStations.length}}</script><a href="/radio/gt/genero/rock">rock</a><a href="/radio/gt/genero/POP">pop</a>`),
    '/radio/gt/todas': page('todas'),
    '/radio/gt/genero/rock': page('<a href="/radio/gt/region/peten">p</a><a href="/radio/co/genero/salsa">other country</a>'),
    '/radio/gt/region/peten': page('peten'),
    '/llms.txt': { type: 'text/plain; charset=utf-8', body: '# llms' },
    '/robots.txt': { type: 'text/plain; charset=utf-8', body: 'User-agent: *' },
    '/sitemap.xml': { type: 'application/xml', body: '<sitemapindex><sitemap><loc>https://www.emisoraslatinas.online/sitemaps/gt</loc></sitemap></sitemapindex>' },
    '/sitemaps/gt': { type: 'application/xml', body: `<urlset>${Array.from({ length: gtStations.length + 2 }, () => '<url><loc>x</loc></url>').join('')}</urlset>` },
    '/sitemaps/gt-index': { type: 'application/xml', body: '<sitemapindex><sitemap><loc>https://www.emisoraslatinas.online/sitemaps/gt?page=1</loc></sitemap></sitemapindex>' },
    '/sitemaps/gt?page=1': { type: 'application/xml', body: `<urlset>${Array.from({ length: gtStations.length + 2 }, () => '<url><loc>x</loc></url>').join('')}</urlset>` },
  };
  for (const s of gtStations) routes[`/radio/gt/${s}`] = page(`station ${s}`);
  Object.assign(routes, overrides);
  const server = http.createServer((req, res) => {
    hits.set(req.url, (hits.get(req.url) ?? 0) + 1);
    if (req.url === '/__static-404__') {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(page('not found'));
    }
    if (req.url === '/radio/gt/genero/POP') {
      res.writeHead(308, { location: '/radio/gt/genero/pop' });
      return res.end();
    }
    const entry = routes[req.url];
    if (entry === undefined) {
      res.writeHead(404, { 'content-type': 'text/html' });
      return res.end('nf');
    }
    if (typeof entry === 'number') {
      res.writeHead(entry);
      return res.end();
    }
    if (typeof entry === 'object') {
      res.writeHead(200, { 'content-type': entry.type });
      return res.end(entry.body);
    }
    if (req.headers.rsc === '1') {
      res.writeHead(200, { 'content-type': 'text/x-component' });
      return res.end(`0:${req.url}`);
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(entry);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { baseUrl: `http://127.0.0.1:${server.address().port}`, hits, close: () => { server.close(); server.closeAllConnections(); } };
}

function fakeApi(stations = ['s1', 's2', 's3'], total = stations.length) {
  const items = stations.map((slug) => ({ slug, updatedAt: '2026-11-01T00:00:00Z', countryCode: 'gt' }));
  return {
    countryPage: async (cc, p) => ({ items, total, hasNextPage: false, page: p }),
    async *countryStations(cc, first) {
      yield* first.items;
    },
    totalStations: async () => total,
  };
}

function tmpOut() {
  return path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'static-run-')), 'dist');
}

const baseOpts = (extra = {}) => ({ country: null, concurrency: 2, limit: null, incremental: false, fresh: false, ...extra });
const sleep = async () => {};

async function run(srv, outDir, { api = fakeApi(), opts = baseOpts(), buildId = 'b1' } = {}) {
  return runRender({ baseUrl: srv.baseUrl, api, buildId, routesManifest: ROUTES, outDir, opts, log: () => {}, sleep });
}

test('renders a small site: pages, rsc, discovered genre/region, redirects, not-found, manifest', async () => {
  const srv = await fakeNext();
  const out = tmpOut();
  const r = await run(srv, out);
  srv.close();
  assert.equal(r.ok, true, r.reasons?.join('; '));
  const m = await Manifest.load(path.join(out, 'manifest.jsonl'));
  for (const key of [
    'html', 'rsc', 'html/radio/gt', 'rsc/radio/gt', 'html/radio/gt/todas', 'html/radio/gt/s1', 'rsc/radio/gt/s3',
    'html/radio/gt/genero/rock', 'rsc/radio/gt/genero/rock', 'html/radio/gt/region/peten',
    'raw/llms.txt', 'raw/sitemap.xml', 'raw/sitemaps/gt', NOT_FOUND_KEY,
  ]) {
    assert.ok(m.has(key), `missing ${key}`);
  }
  const redirect = m.get('html/radio/gt/genero/POP');
  assert.equal(redirect.contentType, REDIRECT_CONTENT_TYPE);
  assert.equal(fs.readFileSync(path.join(out, redirect.file), 'utf8'), '/radio/gt/genero/pop');
  assert.equal(m.has('rsc/radio/gt/genero/POP'), false);
  const s1 = m.get('html/radio/gt/s1');
  assert.match(s1.sha256, /^[0-9a-f]{64}$/);
  assert.equal(s1.updatedAt, '2026-11-01T00:00:00Z');
  assert.equal(s1.buildId, 'b1');
  assert.equal(fs.readFileSync(path.join(out, s1.file), 'utf8'), page('station s1'));
  assert.equal(m.get('rsc/radio/gt/s1').contentType, 'text/x-component');
  assert.ok(r.entries.length >= 16);
  assert.equal(fs.readdirSync(path.join(out, 'tmp')).length, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'state.json'), 'utf8')).complete, true);
});

test('links to countries outside the requested set are not followed', async () => {
  const srv = await fakeNext();
  const out = tmpOut();
  const r = await run(srv, out, { opts: baseOpts({ country: ['gt'] }) });
  srv.close();
  assert.equal(r.ok, true, r.reasons?.join('; '));
  assert.equal(srv.hits.has('/radio/co/genero/salsa'), false);
  assert.ok(srv.hits.has('/radio/gt/region/peten'));
});

test('index sitemaps and their pages are rendered only on request, one at a time', async () => {
  const srv = await fakeNext();
  const out = tmpOut();
  const r = await run(srv, out, { opts: baseOpts({ sitemapIndexes: true }) });
  srv.close();
  assert.equal(r.ok, true, r.reasons?.join('; '));
  const m = await Manifest.load(path.join(out, 'manifest.jsonl'));
  assert.ok(m.has('raw/sitemaps/gt-index'));
  assert.ok(m.has('raw/sitemaps/gt.p1'));
});

test('stations over the limit are not rendered', async () => {
  const srv = await fakeNext();
  const out = tmpOut();
  const r = await run(srv, out, { opts: baseOpts({ limit: 2, country: ['gt'] }) });
  srv.close();
  assert.equal(r.ok, true, r.reasons?.join('; '));
  assert.equal(srv.hits.has('/radio/gt/s3'), false);
  assert.ok(srv.hits.has('/radio/gt/s2'));
});

test('a 500 on many pages fails the run and never writes those pages', async () => {
  const srv = await fakeNext({ overrides: { '/radio/gt/s1': 500, '/radio/gt/s2': 500 } });
  const out = tmpOut();
  const r = await run(srv, out);
  srv.close();
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(' '), /failed/);
  const m = await Manifest.load(path.join(out, 'manifest.jsonl'));
  assert.equal(m.has('html/radio/gt/s1'), false);
  assert.equal(m.has('html/radio/gt/s3'), true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'state.json'), 'utf8')).complete, false);
});

test('a country page that rendered without station data (API failure) is rejected', async () => {
  const srv = await fakeNext({ overrides: { '/radio/gt': page('<script>{"numberOfItems":0}</script>') } });
  const out = tmpOut();
  const r = await run(srv, out);
  srv.close();
  const m = await Manifest.load(path.join(out, 'manifest.jsonl'));
  assert.equal(m.has('html/radio/gt'), false);
  assert.equal(r.ok, false);
});

test('a localhost url in the output is fatal even for a single page', async () => {
  const srv = await fakeNext({ overrides: { '/radio/gt/todas': page('<a href="http://localhost:3001/x">x</a>') } });
  const out = tmpOut();
  const r = await run(srv, out, { api: fakeApi(Array.from({ length: 200 }, (_, i) => `x${i}`)), opts: baseOpts({ limit: 1 }) });
  srv.close();
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(' '), /fatal/);
  const m = await Manifest.load(path.join(out, 'manifest.jsonl'));
  assert.equal(m.has('html/radio/gt/todas'), false);
});

test('full runs need at least 90% of the api total as station pages', async () => {
  const srv = await fakeNext();
  const out = tmpOut();
  const r = await run(srv, out, { api: fakeApi(['s1', 's2', 's3'], 100) });
  srv.close();
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(' '), /90%/);
});

test('incremental runs reuse stations with unchanged updatedAt and build id, and upload only changes', async () => {
  const out = tmpOut();
  let srv = await fakeNext();
  const first = await run(srv, out);
  srv.close();
  assert.equal(first.ok, true);

  srv = await fakeNext();
  const second = await run(srv, out, { opts: baseOpts({ incremental: true }) });
  assert.equal(second.ok, true, second.reasons?.join('; '));
  assert.equal(srv.hits.has('/radio/gt/s1'), false);
  assert.ok(srv.hits.has('/radio/gt'));
  srv.close();
  const m = await Manifest.load(path.join(out, 'manifest.jsonl'));
  assert.ok(m.has('rsc/radio/gt/s2'));
  assert.equal(second.entries.filter((e) => !e.unchanged).length, 0);

  const api = fakeApi();
  const changed = await api.countryPage('gt', 1);
  changed.items[0].updatedAt = '2026-11-20T00:00:00Z';
  api.countryPage = async () => changed;
  srv = await fakeNext();
  const third = await run(srv, out, { api, opts: baseOpts({ incremental: true }) });
  srv.close();
  assert.equal(third.ok, true);
  assert.ok(srv.hits.has('/radio/gt/s1'));
  assert.equal(srv.hits.has('/radio/gt/s2'), false);
});

test('a new build id invalidates incremental reuse', async () => {
  const out = tmpOut();
  let srv = await fakeNext();
  await run(srv, out);
  srv.close();
  srv = await fakeNext();
  await run(srv, out, { opts: baseOpts({ incremental: true }), buildId: 'b2' });
  assert.ok(srv.hits.has('/radio/gt/s1'));
  srv.close();
});

test('an interrupted run resumes without refetching finished pages', async () => {
  const out = tmpOut();
  let srv = await fakeNext({ overrides: { '/radio/gt/s3': 500 } });
  const first = await run(srv, out, { api: fakeApi(['s1', 's2', 's3'], 3), opts: baseOpts() });
  srv.close();
  assert.equal(first.ok, false);

  srv = await fakeNext();
  const second = await run(srv, out);
  assert.equal(second.ok, true, second.reasons?.join('; '));
  assert.equal(srv.hits.has('/radio/gt/s1'), false);
  assert.ok(srv.hits.has('/radio/gt/s3'));
  srv.close();
  const m = await Manifest.load(path.join(out, 'manifest.jsonl'));
  assert.ok(m.has('html/radio/gt/genero/rock'));
});
