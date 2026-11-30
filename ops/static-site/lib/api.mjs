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
