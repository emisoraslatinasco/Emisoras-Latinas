import test from 'node:test';
import assert from 'node:assert/strict';
import { diffFeed, sameInstant, stationsFromManifest } from '../lib/changes.mjs';

/** Published manifest with html+rsc entries for each [cc, slug, updatedAt] plus non-station noise. */
function published(items, { noise = true } = {}) {
  const m = new Map();
  for (const [cc, slug, updatedAt] of items) {
    m.set(`html/radio/${cc}/${slug}`, { key: `html/radio/${cc}/${slug}`, updatedAt, contentType: 'text/html; charset=utf-8' });
    m.set(`rsc/radio/${cc}/${slug}`, { key: `rsc/radio/${cc}/${slug}`, updatedAt, contentType: 'text/x-component' });
  }
  if (noise) {
    m.set('html/radio/gt', { key: 'html/radio/gt', updatedAt: null });
    m.set('html/radio/gt/todas', { key: 'html/radio/gt/todas', updatedAt: null });
    m.set('html/radio/gt/genero/rock', { key: 'html/radio/gt/genero/rock', updatedAt: null });
    m.set('link:/radio/gt/genero/rock', { key: 'link:/radio/gt/genero/rock', type: 'link', path: '/radio/gt/genero/rock' });
    m.set('raw/sitemaps/gt', { key: 'raw/sitemaps/gt', updatedAt: null });
  }
  return m;
}

const item = (cc, slug, updatedAt = '2026-11-01T00:00:00Z') => ({ slug, countryCode: cc, updatedAt });

test('sameInstant compares instants, not strings', () => {
  assert.equal(sameInstant('2026-11-01T00:00:00Z', '2026-11-01T00:00:00.000Z'), true);
  assert.equal(sameInstant('2026-11-01T00:00:00Z', '2026-11-01T02:00:00+02:00'), true);
  assert.equal(sameInstant('2026-11-01T00:00:00Z', '2026-11-01T00:00:01Z'), false);
  assert.equal(sameInstant('not a date', 'not a date'), true);
  assert.equal(sameInstant('not a date', '2026-11-01T00:00:00Z'), false);
  assert.equal(sameInstant(null, '2026-11-01T00:00:00Z'), false);
});

test('only entries with a non-null updatedAt under html/radio/<cc>/<slug> are stations', () => {
  const stations = stationsFromManifest(published([['gt', 's1', '2026-11-01T00:00:00Z'], ['co', 'c1', '2026-10-01T00:00:00Z']]));
  assert.deepEqual([...stations.keys()].sort(), ['co/c1', 'gt/s1']);
  assert.equal(stations.get('gt/s1').updatedAt, '2026-11-01T00:00:00Z');
});

test('an identical feed produces no changes even when the timestamp format differs', () => {
  const pub = published([['gt', 's1', '2026-11-01T00:00:00Z'], ['gt', 's2', '2026-11-02T00:00:00.000Z']]);
  const d = diffFeed([item('GT', 's1', '2026-11-01T00:00:00.000Z'), item('GT', 's2', '2026-11-02T00:00:00+00:00')], pub);
  assert.deepEqual(d.added, []);
  assert.deepEqual(d.changed, []);
  assert.deepEqual(d.removed, []);
  assert.deepEqual(d.countries, []);
});

test('a newer updatedAt marks the station changed and its country affected', () => {
  const pub = published([['gt', 's1', '2026-11-01T00:00:00Z'], ['co', 'c1', '2026-11-01T00:00:00Z']]);
  const d = diffFeed([item('GT', 's1', '2026-11-05T00:00:00Z'), item('CO', 'c1')], pub);
  assert.deepEqual(d.changed.map((s) => `${s.countryCode}/${s.slug}`), ['gt/s1']);
  assert.equal(d.changed[0].updatedAt, '2026-11-05T00:00:00Z');
  assert.deepEqual(d.countries, ['gt']);
});

test('a station only in the feed is added', () => {
  const pub = published([['gt', 's1', '2026-11-01T00:00:00Z']]);
  const d = diffFeed([item('GT', 's1'), item('GT', 's2')], pub);
  assert.deepEqual(d.added.map((s) => s.slug), ['s2']);
  assert.deepEqual(d.countries, ['gt']);
});

test('a station only in the manifest is removed and still affects its country', () => {
  const pub = published([['gt', 's1', '2026-11-01T00:00:00Z'], ['gt', 's2', '2026-11-01T00:00:00Z'], ['gt', 's3', '2026-11-01T00:00:00Z'], ['gt', 's4', '2026-11-01T00:00:00Z'], ['gt', 's5', '2026-11-01T00:00:00Z'], ['gt', 's6', '2026-11-01T00:00:00Z'], ['gt', 's7', '2026-11-01T00:00:00Z'], ['gt', 's8', '2026-11-01T00:00:00Z'], ['gt', 's9', '2026-11-01T00:00:00Z'], ['gt', 's10', '2026-11-01T00:00:00Z']]);
  const feed = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', 's9'].map((s) => item('GT', s));
  const d = diffFeed(feed, pub);
  assert.equal(d.removed.length, 1);
  assert.equal(d.removed[0].slug, 's10');
  assert.equal(d.removed[0].countryCode, 'gt');
  assert.deepEqual(d.removed[0].keys, ['html/radio/gt/s10', 'rsc/radio/gt/s10']);
  assert.deepEqual(d.countries, ['gt']);
});

test('affected countries are lowercase and sorted', () => {
  const pub = published([['ar', 'a1', '2026-11-01T00:00:00Z'], ['co', 'c1', '2026-11-01T00:00:00Z'], ['gt', 'g1', '2026-11-01T00:00:00Z']]);
  const d = diffFeed([item('GT', 'g1', '2026-11-09T00:00:00Z'), item('CO', 'c1', '2026-11-09T00:00:00Z'), item('AR', 'a1', '2026-11-09T00:00:00Z')], pub);
  assert.deepEqual(d.countries, ['ar', 'co', 'gt']);
});

test('slugs with spaces, percent signs and non-ascii match their decoded manifest keys', () => {
  const slug = 'radio ñandú 100%';
  const pub = published([['gt', slug, '2026-11-01T00:00:00Z']]);
  const d = diffFeed([item('GT', slug)], pub);
  assert.deepEqual([d.added, d.changed, d.removed], [[], [], []]);
});

test('a station that redirects (no rsc entry) is still a published station', () => {
  const pub = new Map([['html/radio/gt/old', { key: 'html/radio/gt/old', updatedAt: '2026-11-01T00:00:00Z', contentType: 'application/x-emisoras-redirect' }]]);
  const d = diffFeed([item('GT', 'old')], pub);
  assert.deepEqual([d.added, d.changed, d.removed], [[], [], []]);
  assert.deepEqual(d.removed, []);
});

test('feeds that are not arrays are refused', () => {
  const pub = published([['gt', 's1', '2026-11-01T00:00:00Z']]);
  for (const bad of [null, undefined, {}, 'x', { data: [] }]) assert.throws(() => diffFeed(bad, pub), /array/);
});

test('malformed feed items are refused', () => {
  const pub = published([['gt', 's1', '2026-11-01T00:00:00Z']]);
  const bad = [
    null,
    'x',
    { countryCode: 'GT', updatedAt: '2026-11-01T00:00:00Z' },
    { slug: '', countryCode: 'GT', updatedAt: '2026-11-01T00:00:00Z' },
    { slug: 'a/b', countryCode: 'GT', updatedAt: '2026-11-01T00:00:00Z' },
    { slug: 's1', countryCode: 'GTM', updatedAt: '2026-11-01T00:00:00Z' },
    { slug: 's1', countryCode: 'G1', updatedAt: '2026-11-01T00:00:00Z' },
    { slug: 's1', countryCode: 'GT', updatedAt: null },
    { slug: 's1', countryCode: 'GT', updatedAt: 'yesterday' },
    { slug: 5, countryCode: 'GT', updatedAt: '2026-11-01T00:00:00Z' },
  ];
  for (const b of bad) assert.throws(() => diffFeed([item('GT', 's1'), b], pub), /malformed/, JSON.stringify(b));
});

test('duplicate stations in the feed are refused', () => {
  const pub = published([['gt', 's1', '2026-11-01T00:00:00Z']]);
  assert.throws(() => diffFeed([item('GT', 's1'), item('GT', 's1')], pub), /duplicate/);
});

test('a feed below 90% of the published stations is refused, exactly 90% is accepted', () => {
  const slugs = Array.from({ length: 10 }, (_, i) => `s${i}`);
  const pub = published(slugs.map((s) => ['gt', s, '2026-11-01T00:00:00Z']));
  assert.doesNotThrow(() => diffFeed(slugs.slice(0, 9).map((s) => item('GT', s)), pub));
  assert.throws(() => diffFeed(slugs.slice(0, 8).map((s) => item('GT', s)), pub), /90%/);
  assert.throws(() => diffFeed([], pub), /90%/);
});

test('an empty feed is fine when nothing is published', () => {
  assert.deepEqual(diffFeed([], published([], { noise: false })).countries, []);
});
