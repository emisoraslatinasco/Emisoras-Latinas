// Pure change detection: the API slug feed against the published manifest.
//
// Feed item: { slug, countryCode: 'AR', updatedAt }. A published station is a manifest entry
// `html/radio/<cc>/<slug>` with a non-null updatedAt (fixed pages, genre and region pages carry null).

const STATION_KEY = /^html\/radio\/([a-z]{2})\/([^/]+)$/;
export const MIN_FEED_RATIO = 0.9;

/** Equal instants, whatever the textual format. Two unparseable values only match when identical. */
export function sameInstant(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a === b) return true;
  const x = Date.parse(a);
  const y = Date.parse(b);
  return !Number.isNaN(x) && x === y;
}

/** Map `<cc>/<slug>` -> manifest entry for every published station. */
export function stationsFromManifest(manifest) {
  const stations = new Map();
  for (const [key, entry] of manifest) {
    const m = STATION_KEY.exec(key);
    if (m && entry?.updatedAt != null) stations.set(`${m[1]}/${m[2]}`, entry);
  }
  return stations;
}

function malformed(index, why) {
  return new Error(`malformed feed item #${index}: ${why}`);
}

/** Throws on anything that is not a clean array of { slug, countryCode, updatedAt }. Returns the feed. */
export function validateFeed(feed) {
  if (!Array.isArray(feed)) throw new Error('slug feed is not an array');
  const seen = new Set();
  feed.forEach((item, i) => {
    if (!item || typeof item !== 'object') throw malformed(i, 'not an object');
    if (typeof item.slug !== 'string' || item.slug === '' || item.slug.includes('/')) throw malformed(i, 'bad slug');
    if (typeof item.countryCode !== 'string' || !/^[A-Za-z]{2}$/.test(item.countryCode)) throw malformed(i, 'bad countryCode');
    if (typeof item.updatedAt !== 'string' || Number.isNaN(Date.parse(item.updatedAt))) throw malformed(i, 'bad updatedAt');
    const id = `${item.countryCode.toLowerCase()}/${item.slug}`;
    if (seen.has(id)) throw new Error(`duplicate station in feed: ${id}`);
    seen.add(id);
  });
  return feed;
}

/**
 * Compare the feed with the published manifest (key -> entry).
 * Refuses a feed that looks truncated (below 90% of the published stations).
 */
export function diffFeed(feed, manifest, { minRatio = MIN_FEED_RATIO } = {}) {
  validateFeed(feed);
  const published = stationsFromManifest(manifest);
  if (feed.length < Math.ceil(published.size * minRatio - 1e-9)) {
    throw new Error(`feed has ${feed.length} stations, below 90% of the ${published.size} published; refusing to continue`);
  }

  const added = [];
  const changed = [];
  const seen = new Set();
  for (const item of feed) {
    const cc = item.countryCode.toLowerCase();
    const id = `${cc}/${item.slug}`;
    seen.add(id);
    const entry = published.get(id);
    const station = { slug: item.slug, countryCode: cc, updatedAt: item.updatedAt };
    if (!entry) added.push(station);
    else if (!sameInstant(entry.updatedAt, item.updatedAt)) changed.push({ ...station, previousUpdatedAt: entry.updatedAt });
  }

  const removed = [];
  for (const id of published.keys()) {
    if (seen.has(id)) continue;
    const [cc, slug] = [id.slice(0, 2), id.slice(3)];
    const keys = [`html/radio/${cc}/${slug}`, `rsc/radio/${cc}/${slug}`].filter((k) => manifest.has(k));
    removed.push({ slug, countryCode: cc, keys });
  }

  const countries = [...new Set([...added, ...changed, ...removed].map((s) => s.countryCode))].sort();
  return { added, changed, removed, countries, publishedCount: published.size, feedCount: feed.length };
}
