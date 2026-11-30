import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runRender } from '../lib/run.mjs';
import { Manifest } from '../lib/manifest.mjs';
import { createFeedApi } from '../lib/api.mjs';
import { buildUploadLists } from '../lib/upload-list.mjs';
import { fakeSite, makeFeed, ROUTES } from './fixtures/fake-site.mjs';

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'static-remote-')), 'dist');
const sleep = async () => {};
const baseOpts = (extra = {}) => ({ country: null, concurrency: 2, limit: null, incremental: false, fresh: false, ...extra });

async function render(site, outDir, { feed, opts, buildId = 'b1' }) {
  return runRender({ baseUrl: site.baseUrl, api: createFeedApi(feed ?? makeFeed(site.countries)), buildId, routesManifest: ROUTES, outDir, opts, log: () => {}, sleep });
}

/** A first full render, then its manifest as a Map: what the publisher downloads from R2. */
async function seed(site) {
  const out = tmp();
  const r = await render(site, out, { opts: baseOpts() });
  assert.equal(r.ok, true, r.reasons?.join('; '));
  return Manifest.load(path.join(out, 'manifest.jsonl'));
}

test('remoteBaseline carries unchanged stations without local files and marks them unchanged', async () => {
  let site = await fakeSite();
  const baseline = await seed(site);
  site.close();

  site = await fakeSite();
  const r = await render(site, tmp(), { opts: baseOpts({ country: ['gt'], incremental: true, remoteBaseline: baseline }) });
  site.close();
  assert.equal(r.ok, true, r.reasons?.join('; '));
  assert.deepEqual(site.stationHits(), []);
  const stationEntries = r.entries.filter((e) => /^(html|rsc)\/radio\/gt\/s\d$/.test(e.key));
  assert.equal(stationEntries.length, 6);
  assert.ok(stationEntries.every((e) => e.unchanged === true));
  const listed = buildUploadLists(r.entries, { fileRoot: 'dist' }).flatMap((l) => l.items.map((i) => i.key));
  assert.equal(listed.some((k) => /radio\/gt\/s\d$/.test(k)), false);
  assert.equal(r.report.carried, 3);
});

test('a station whose feed updatedAt moved is re-rendered, the rest are carried', async () => {
  let site = await fakeSite();
  const baseline = await seed(site);
  site.close();

  site = await fakeSite({ bodies: { 'gt/s2': 'edited' } });
  const feed = makeFeed(site.countries, { 'gt/s2': '2026-11-20T00:00:00Z' });
  const r = await render(site, tmp(), { feed, opts: baseOpts({ country: ['gt'], incremental: true, remoteBaseline: baseline }) });
  site.close();
  assert.equal(r.ok, true, r.reasons?.join('; '));
  assert.deepEqual(site.stationHits(), ['/radio/gt/s2']);
  const byKey = new Map(r.entries.map((e) => [e.key, e]));
  assert.equal(byKey.get('html/radio/gt/s2').unchanged, false);
  assert.equal(byKey.get('html/radio/gt/s2').updatedAt, '2026-11-20T00:00:00Z');
  assert.equal(byKey.get('html/radio/gt/s1').unchanged, true);
});

test('timestamps that differ only in format count as unchanged', async () => {
  let site = await fakeSite();
  const baseline = await seed(site);
  site.close();

  site = await fakeSite();
  const feed = makeFeed(site.countries, {}, '2026-11-01T00:00:00.000Z');
  const r = await render(site, tmp(), { feed, opts: baseOpts({ country: ['gt'], incremental: true, remoteBaseline: baseline }) });
  site.close();
  assert.equal(r.ok, true, r.reasons?.join('; '));
  assert.deepEqual(site.stationHits(), []);
});

test('rerenderCountries forces stations of those countries to be rendered again', async () => {
  let site = await fakeSite({ countries: { gt: ['s1', 's2'], co: ['c1', 'c2'] } });
  const baseline = await seed(site);
  site.close();

  site = await fakeSite({ countries: { gt: ['s1', 's2'], co: ['c1', 'c2'] } });
  const r = await render(site, tmp(), { opts: baseOpts({ country: ['gt', 'co'], incremental: true, remoteBaseline: baseline, rerenderCountries: ['gt'] }) });
  site.close();
  assert.equal(r.ok, true, r.reasons?.join('; '));
  assert.deepEqual(site.stationHits().sort(), ['/radio/gt/s1', '/radio/gt/s2']);
});

test('without remoteBaseline missing local files still mean a normal render (default unchanged)', async () => {
  let site = await fakeSite();
  const baseline = await seed(site);
  site.close();
  assert.ok(baseline.size > 0);

  site = await fakeSite();
  const r = await render(site, tmp(), { opts: baseOpts({ country: ['gt'], incremental: true }) });
  site.close();
  assert.equal(r.ok, true, r.reasons?.join('; '));
  assert.deepEqual(site.stationHits().sort(), ['/radio/gt/s1', '/radio/gt/s2', '/radio/gt/s3']);
});

test('a link known from the baseline that now returns 404 is reported as gone, not as a failure', async () => {
  let site = await fakeSite();
  const baseline = await seed(site);
  site.close();
  assert.ok(baseline.has('link:/radio/gt/genero/rock'));

  site = await fakeSite({ overrides: { '/radio/gt/genero/rock': 404 } });
  const r = await render(site, tmp(), { opts: baseOpts({ country: ['gt'], incremental: true, remoteBaseline: baseline }) });
  site.close();
  assert.equal(r.ok, true, r.reasons?.join('; '));
  assert.equal(r.report.failed, 0);
  assert.deepEqual(r.gone, [{ path: '/radio/gt/genero/rock', keys: ['html/radio/gt/genero/rock', 'rsc/radio/gt/genero/rock'] }]);
  assert.equal(r.entries.some((e) => e.key === 'html/radio/gt/genero/rock'), false);
  assert.equal(r.links.some((e) => e.path === '/radio/gt/genero/rock'), false);
  assert.ok(r.links.some((e) => e.path === '/radio/gt/region/peten'));
  assert.equal(r.links.every((e) => e.type === 'link'), true);
});

test('a freshly discovered link that returns 404 stays a failure', async () => {
  let site = await fakeSite();
  const baseline = await seed(site);
  site.close();

  site = await fakeSite({ overrides: { '/radio/gt': '<html><script>{"numberOfItems":3}</script><a href="/radio/gt/genero/new">n</a></html>' } });
  const r = await render(site, tmp(), { opts: baseOpts({ country: ['gt'], incremental: true, remoteBaseline: baseline }) });
  site.close();
  assert.deepEqual(r.gone, []);
  assert.equal(r.ok, false);
  assert.ok(r.report.failed >= 1);
  assert.ok(r.failures.some((f) => f.path === '/radio/gt/genero/new'));
});

test('a known link that fails with anything but 404 still fails', async () => {
  let site = await fakeSite();
  const baseline = await seed(site);
  site.close();

  site = await fakeSite({ overrides: { '/radio/gt/genero/rock': 500 } });
  const r = await render(site, tmp(), { opts: baseOpts({ country: ['gt'], incremental: true, remoteBaseline: baseline }) });
  site.close();
  assert.deepEqual(r.gone, []);
  assert.equal(r.ok, false);
  assert.ok(r.report.failed >= 1);
});

test('without remoteBaseline a 404 on a link from the previous manifest is a failure (default unchanged)', async () => {
  const out = tmp();
  let site = await fakeSite();
  const first = await render(site, out, { opts: baseOpts() });
  site.close();
  assert.equal(first.ok, true);

  site = await fakeSite({ overrides: { '/radio/gt/genero/rock': 404 } });
  const r = await render(site, out, { opts: baseOpts({ country: ['gt'], incremental: true }) });
  site.close();
  assert.deepEqual(r.gone ?? [], []);
  assert.equal(r.ok, false);
});

test('the result lists every failed path so callers can keep old manifest entries', async () => {
  let site = await fakeSite();
  const baseline = await seed(site);
  site.close();

  site = await fakeSite({ overrides: { '/radio/gt/s2': 500 }, bodies: { 'gt/s2': 'x' } });
  const feed = makeFeed(site.countries, { 'gt/s2': '2026-11-20T00:00:00Z' });
  const r = await render(site, tmp(), { feed, opts: baseOpts({ country: ['gt'], incremental: true, remoteBaseline: baseline }) });
  site.close();
  assert.ok(r.failures.some((f) => f.path === '/radio/gt/s2'));
  assert.equal(r.entries.some((e) => e.key === 'html/radio/gt/s2'), false);
});
