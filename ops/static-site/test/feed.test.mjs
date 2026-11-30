import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchSlugFeed, createFeedApi } from '../lib/api.mjs';

const feed = [
  { slug: 's1', countryCode: 'GT', updatedAt: '2026-11-01T00:00:00Z' },
  { slug: 's2', countryCode: 'GT', updatedAt: '2026-11-02T00:00:00Z' },
  { slug: 'c1', countryCode: 'CO', updatedAt: '2026-11-03T00:00:00Z' },
];

const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

test('the feed request carries the cache-busting _pub token and no other parameter', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    return reply(200, feed);
  };
  const out = await fetchSlugFeed({ base: 'https://api.example.test/api', token: 'run 42/a', fetchImpl, sleep: async () => {} });
  assert.deepEqual(out, feed);
  assert.equal(urls.length, 1);
  const u = new URL(urls[0]);
  assert.equal(u.origin + u.pathname, 'https://api.example.test/api/stations/slugs/all');
  assert.deepEqual([...u.searchParams.keys()], ['_pub']);
  assert.equal(u.searchParams.get('_pub'), 'run 42/a');
});

test('the feed fetch retries 5xx and network errors, then gives up with a clear error', async () => {
  let n = 0;
  const flaky = async () => {
    n++;
    if (n === 1) throw new Error('socket hang up');
    if (n === 2) return reply(503, null);
    return reply(200, feed);
  };
  assert.deepEqual(await fetchSlugFeed({ base: 'https://a.test/api', token: 't', fetchImpl: flaky, sleep: async () => {} }), feed);
  await assert.rejects(
    () => fetchSlugFeed({ base: 'https://a.test/api', token: 't', retries: 1, fetchImpl: async () => reply(500, null), sleep: async () => {} }),
    /500/,
  );
  await assert.rejects(() => fetchSlugFeed({ base: 'https://a.test/api', token: 't', fetchImpl: async () => reply(404, null), sleep: async () => {} }), /404/);
});

test('the feed fetch requires a token and refuses a non-array body', async () => {
  await assert.rejects(() => fetchSlugFeed({ base: 'https://a.test/api', token: '', fetchImpl: async () => reply(200, feed) }), /token/);
  await assert.rejects(
    () => fetchSlugFeed({ base: 'https://a.test/api', token: 't', fetchImpl: async () => reply(200, { data: [] }), sleep: async () => {} }),
    /array/,
  );
});

test('the feed-backed client has the listing interface used by runRender', async () => {
  const api = createFeedApi(feed);
  const first = await api.countryPage('gt', 1);
  assert.equal(first.total, 2);
  assert.equal(first.hasNextPage, false);
  assert.equal(first.page, 1);
  assert.deepEqual(first.items.map((s) => s.slug), ['s1', 's2']);
  assert.deepEqual(first.items[0], { slug: 's1', updatedAt: '2026-11-01T00:00:00Z', countryCode: 'gt' });
  const seen = [];
  for await (const s of api.countryStations('gt', first)) seen.push(s.slug);
  assert.deepEqual(seen, ['s1', 's2']);
  assert.equal(await api.totalStations(), 3);
});

test('the feed-backed client answers unknown countries and later pages with empty listings', async () => {
  const api = createFeedApi(feed);
  const none = await api.countryPage('xx', 1);
  assert.deepEqual([none.items, none.total, none.hasNextPage], [[], 0, false]);
  const later = await api.countryPage('gt', 2);
  assert.deepEqual([later.items, later.total, later.hasNextPage], [[], 2, false]);
  const seen = [];
  for await (const s of api.countryStations('co')) seen.push(s.slug);
  assert.deepEqual(seen, ['c1']);
});
