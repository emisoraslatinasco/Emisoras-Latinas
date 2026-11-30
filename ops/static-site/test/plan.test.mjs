import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildBasePlan, countriesFromSitemapIndex, sitemapPagesFromIndex, stationPath, normalizeLocation } from '../lib/urls.mjs';
import { checkPage, evaluateRun } from '../lib/validate.mjs';
import { Manifest, decideMode } from '../lib/manifest.mjs';
import { buildUploadLists } from '../lib/upload-list.mjs';
import { copyAssets } from '../lib/assets.mjs';
import { REDIRECT_CONTENT_TYPE } from '../lib/paths.mjs';

const ROUTES = {
  '/_global-error/page': '/_global-error',
  '/_not-found/page': '/_not-found',
  '/admin-emisoras/page': '/admin-emisoras',
  '/admin-emisoras/emisoras/page': '/admin-emisoras/emisoras',
  '/api/revalidate/route': '/api/revalidate',
  '/contacto/page': '/contacto',
  '/icon.jpg/route': '/icon.jpg',
  '/llms.txt/route': '/llms.txt',
  '/page': '/',
  '/radio/[country]/[slug]/page': '/radio/[country]/[slug]',
  '/radio/[country]/contacto/page': '/radio/[country]/contacto',
  '/radio/[country]/genero/[genre]/page': '/radio/[country]/genero/[genre]',
  '/radio/[country]/page': '/radio/[country]',
  '/radio/[country]/todas/page': '/radio/[country]/todas',
  '/sitemap.xml/route': '/sitemap.xml',
  '/sitemaps/[country]/route': '/sitemaps/[country]',
};

test('base plan derives static pages and per-country pages from the build manifest', () => {
  const plan = buildBasePlan(ROUTES, ['gt', 'co']);
  const html = plan.filter((p) => p.kind === 'html').map((p) => p.path);
  const raw = plan.filter((p) => p.kind === 'raw').map((p) => p.path);
  for (const p of ['/', '/contacto', '/admin-emisoras', '/admin-emisoras/emisoras', '/radio/gt', '/radio/co', '/radio/gt/todas', '/radio/co/contacto']) {
    assert.ok(html.includes(p), p);
  }
  for (const p of ['/llms.txt', '/sitemap.xml', '/icon.jpg', '/robots.txt', '/sitemaps/gt', '/sitemaps/co']) {
    assert.ok(raw.includes(p), p);
  }
  assert.ok(!raw.includes('/sitemaps/gt-index'), 'index sitemaps are opt-in');
  const withIndexes = buildBasePlan(ROUTES, ['gt'], { sitemapIndexes: true }).map((x) => x.path);
  assert.ok(withIndexes.includes('/sitemaps/gt-index'));
  for (const bad of ['/_global-error', '/_not-found', '/api/revalidate', '/radio/gt/[slug]', '/radio/[country]']) {
    assert.ok(!html.includes(bad) && !raw.includes(bad), bad);
  }
  assert.equal(new Set(plan.map((p) => p.path)).size, plan.length);
});

test('countries come from the sitemap index and pages from a country index', () => {
  const idx = '<sitemapindex><sitemap><loc>https://www.emisoraslatinas.online/sitemaps/ar</loc></sitemap><sitemap><loc>https://www.emisoraslatinas.online/sitemaps/us</loc></sitemap></sitemapindex>';
  assert.deepEqual(countriesFromSitemapIndex(idx), ['ar', 'us']);
  const cidx = '<sitemapindex><sitemap><loc>https://www.emisoraslatinas.online/sitemaps/us?page=1</loc></sitemap><sitemap><loc>https://www.emisoraslatinas.online/sitemaps/us?page=2</loc></sitemap><sitemap><loc>https://other.test/sitemaps/us?page=9</loc></sitemap></sitemapindex>';
  assert.deepEqual(sitemapPagesFromIndex(cidx, 'us'), ['/sitemaps/us?page=1', '/sitemaps/us?page=2']);
});

test('station paths encode the slug', () => {
  assert.equal(stationPath('gt', 'la-cumbre-radio'), '/radio/gt/la-cumbre-radio');
  assert.equal(stationPath('co', 'ñandú fm'), '/radio/co/%C3%B1and%C3%BA%20fm');
});

test('redirect locations are normalised to local paths only', () => {
  const base = 'http://127.0.0.1:5000';
  assert.equal(normalizeLocation('/radio/gt/genero/pop', base), '/radio/gt/genero/pop');
  assert.equal(normalizeLocation('http://127.0.0.1:5000/radio/gt?x=1', base), '/radio/gt?x=1');
  assert.equal(normalizeLocation('https://evil.test/x', base), null);
  assert.equal(normalizeLocation('//evil.test/x', base), null);
  assert.equal(normalizeLocation('', base), null);
});

// ---------- validation ----------
test('country page with zero or far-off station data is rejected', () => {
  const ok = checkPage({ kind: 'country', scan: { numberOfItems: 750 }, expected: { total: 750 } });
  assert.equal(ok.ok, true);
  assert.equal(checkPage({ kind: 'country', scan: { numberOfItems: 0 }, expected: { total: 750 } }).ok, false);
  assert.equal(checkPage({ kind: 'country', scan: {}, expected: { total: 750 } }).ok, false);
  assert.equal(checkPage({ kind: 'country', scan: { numberOfItems: 300 }, expected: { total: 750 } }).ok, false);
  assert.equal(checkPage({ kind: 'country', scan: { numberOfItems: 749 }, expected: { total: 750 } }).ok, true);
});

test('sitemap with far fewer urls than stations is rejected', () => {
  assert.equal(checkPage({ kind: 'sitemap', scan: { locCount: 752 }, expected: { total: 750 } }).ok, true);
  assert.equal(checkPage({ kind: 'sitemap', scan: { locCount: 2 }, expected: { total: 750 } }).ok, false);
  assert.equal(checkPage({ kind: 'sitemap', scan: { locCount: 0 }, expected: { total: 0 } }).ok, true);
});

test('other page kinds pass', () => {
  assert.equal(checkPage({ kind: 'station', scan: {}, expected: {} }).ok, true);
});

test('run evaluation applies the 1% failure and the 90% coverage rules', () => {
  const base = { attempted: 1000, failed: 5, fatal: false };
  assert.equal(evaluateRun({ ...base, full: false }).ok, true);
  assert.equal(evaluateRun({ ...base, failed: 11, full: false }).ok, false);
  assert.equal(evaluateRun({ ...base, full: true, stationsOk: 900, apiTotal: 1000 }).ok, true);
  const low = evaluateRun({ ...base, full: true, stationsOk: 899, apiTotal: 1000 });
  assert.equal(low.ok, false);
  assert.match(low.reasons.join(' '), /90%/);
  assert.equal(evaluateRun({ ...base, failed: 0, fatal: true, full: false }).ok, false);
  assert.equal(evaluateRun({ attempted: 0, failed: 0, fatal: false, full: false }).ok, false);
});

// ---------- manifest ----------
function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'static-site-'));
}

test('manifest appends jsonl entries and reloads them, tolerating a truncated tail', async () => {
  const dir = tmp();
  const file = path.join(dir, 'manifest.jsonl');
  const m = new Manifest(file);
  await m.open();
  await m.append({ key: 'html/a', contentType: 'text/html', sha256: 'x', file: 'pages/aa/1', updatedAt: '2026-01-01', buildId: 'b1' });
  await m.append({ key: 'rsc/a', contentType: 'text/x-component', sha256: 'y', file: 'pages/aa/2', buildId: 'b1' });
  await m.close();
  fs.appendFileSync(file, '{"key":"html/trunc","sha');
  const loaded = await Manifest.load(file);
  assert.equal(loaded.size, 2);
  assert.equal(loaded.get('html/a').updatedAt, '2026-01-01');
});

test('manifest load of a missing file is empty', async () => {
  assert.equal((await Manifest.load(path.join(tmp(), 'nope.jsonl'))).size, 0);
});

test('mode decision: resume only an incomplete run of the same build', () => {
  assert.equal(decideMode({ state: null, buildId: 'b1' }), 'new');
  assert.equal(decideMode({ state: { buildId: 'b1', complete: false }, buildId: 'b1' }), 'resume');
  assert.equal(decideMode({ state: { buildId: 'b1', complete: true }, buildId: 'b1' }), 'new');
  assert.equal(decideMode({ state: { buildId: 'b0', complete: false }, buildId: 'b1' }), 'new');
  assert.equal(decideMode({ state: { buildId: 'b1', complete: false }, buildId: 'b1', fresh: true }), 'new');
});

// ---------- upload list ----------
test('upload lists group by content type, use forward slashes and chunk', () => {
  const entries = [
    { key: 'html/a', contentType: 'text/html; charset=utf-8', file: 'pages/aa/1' },
    { key: 'html/b', contentType: 'text/html; charset=utf-8', file: 'pages/bb/2' },
    { key: 'rsc/a', contentType: 'text/x-component', file: 'pages/cc/3' },
    { key: 'html/r', contentType: REDIRECT_CONTENT_TYPE, file: 'pages/dd/4' },
    { key: 'raw/sitemaps/co', contentType: 'application/xml', file: 'pages/ee/5' },
  ];
  const lists = buildUploadLists(entries, { fileRoot: 'dist', chunkSize: 1 });
  const html = lists.filter((l) => l.contentType === 'text/html; charset=utf-8');
  assert.equal(html.length, 2);
  assert.deepEqual(html[0].items, [{ key: 'html/a', file: 'dist/pages/aa/1' }]);
  assert.equal(lists.length, 5);
  assert.ok(lists.every((l) => !l.name.includes(' ') && /^[a-z0-9.-]+\.json$/.test(l.name)));
  assert.equal(new Set(lists.map((l) => l.name)).size, lists.length);
});

test('upload lists skip entries flagged unchanged', () => {
  const lists = buildUploadLists(
    [{ key: 'html/a', contentType: 'text/html', file: 'p/1', unchanged: true }, { key: 'html/b', contentType: 'text/html', file: 'p/2' }],
    { fileRoot: 'dist' },
  );
  assert.deepEqual(lists[0].items, [{ key: 'html/b', file: 'dist/p/2' }]);
});

// ---------- assets ----------
test('copyAssets merges static and public without deleting previous hashed chunks', async () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, '.next/static/chunks'), { recursive: true });
  fs.writeFileSync(path.join(root, '.next/static/chunks/new.js'), 'n');
  fs.mkdirSync(path.join(root, 'public/flags'), { recursive: true });
  fs.writeFileSync(path.join(root, 'public/robots.txt'), 'r');
  fs.writeFileSync(path.join(root, 'public/flags/x.png'), 'p');
  const out = path.join(root, 'dist/assets');
  fs.mkdirSync(path.join(out, '_next/static/chunks'), { recursive: true });
  fs.writeFileSync(path.join(out, '_next/static/chunks/old.js'), 'o');
  const r = await copyAssets({ nextStatic: path.join(root, '.next/static'), publicDir: path.join(root, 'public'), outDir: out });
  assert.ok(fs.existsSync(path.join(out, '_next/static/chunks/old.js')));
  assert.ok(fs.existsSync(path.join(out, '_next/static/chunks/new.js')));
  assert.ok(fs.existsSync(path.join(out, 'robots.txt')));
  assert.ok(fs.existsSync(path.join(out, 'flags/x.png')));
  assert.equal(r.files, 4);
});
