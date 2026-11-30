import { retry } from './retry.mjs';

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Read-only client for the public listing endpoints used to enumerate stations. */
export function createApiClient({ base, fetchImpl = fetch, sleep = defaultSleep, limit = 100, retries = 4, timeoutMs = 30000 }) {
  async function getJson(pathAndQuery) {
    const res = await retry(
      async () => {
        try {
          return await fetchImpl(`${base}${pathAndQuery}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
        } catch (error) {
          return { status: 0, error };
        }
      },
      { retries, sleep, shouldRetry: (r) => r.status === 0 || r.status >= 500 },
    );
    if (res.status === 0) throw new Error(`API request failed (${res.error?.message ?? 'network'}): ${pathAndQuery}`);
    if (res.status < 200 || res.status >= 300) throw new Error(`API ${res.status}: ${pathAndQuery}`);
    return res.json();
  }

  async function countryPage(cc, page) {
    const body = await getJson(`/countries/${cc}/stations?page=${page}&limit=${limit}`);
    return {
      items: body.data.map((s) => ({ slug: s.slug, updatedAt: s.updatedAt ?? null, countryCode: cc })),
      total: body.meta.total,
      hasNextPage: Boolean(body.meta.hasNextPage),
      page,
    };
  }

  /** Yields every station of a country; `first` is the already-fetched page 1. */
  async function* countryStations(cc, first) {
    let current = first ?? (await countryPage(cc, 1));
    for (;;) {
      yield* current.items;
      if (!current.hasNextPage) return;
      current = await countryPage(cc, current.page + 1);
    }
  }

  async function totalStations() {
    const body = await getJson('/stations?page=1&limit=1');
    return body.meta.total;
  }

  return { countryPage, countryStations, totalStations };
}

/**
 * Downloads the slug feed ([{ slug, countryCode, updatedAt }], about 2 MB) with `_pub=<token>` appended.
 * The edge caches API responses for 24 h but an unknown query parameter bypasses that cache, so the daily
 * check sees the live data. Use one token per run so repeated reads inside the run stay cacheable.
 */
export async function fetchSlugFeed({ base, token, fetchImpl = fetch, sleep = defaultSleep, retries = 4, timeoutMs = 60000 }) {
  if (!token) throw new Error('a cache-busting token is required to read the slug feed');
  const url = `${base}/stations/slugs/all?_pub=${encodeURIComponent(token)}`;
  const res = await retry(
    async () => {
      try {
        return await fetchImpl(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs) });
      } catch (error) {
        return { status: 0, error };
      }
    },
    { retries, sleep, shouldRetry: (r) => r.status === 0 || r.status >= 500 },
  );
  if (res.status === 0) throw new Error(`slug feed request failed (${res.error?.message ?? 'network'})`);
  if (res.status < 200 || res.status >= 300) throw new Error(`slug feed answered HTTP ${res.status}`);
  const body = await res.json();
  if (!Array.isArray(body)) throw new Error('slug feed is not an array');
  return body;
}

/**
 * Listing client backed by an in-memory slug feed, with the interface runRender expects
 * (countryPage / countryStations / totalStations) but without walking the heavy country listings.
 */
export function createFeedApi(feed) {
  const byCountry = new Map();
  for (const item of feed) {
    const cc = item.countryCode.toLowerCase();
    if (!byCountry.has(cc)) byCountry.set(cc, []);
    byCountry.get(cc).push({ slug: item.slug, updatedAt: item.updatedAt ?? null, countryCode: cc });
  }

  async function countryPage(cc, page) {
    const all = byCountry.get(cc) ?? [];
    return { items: page === 1 ? all : [], total: all.length, hasNextPage: false, page };
  }

  async function* countryStations(cc, first) {
    yield* (first ?? (await countryPage(cc, 1))).items;
  }

  const totalStations = async () => feed.length;

  return { countryPage, countryStations, totalStations };
}
