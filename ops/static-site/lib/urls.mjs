const SITE_HOST = 'www.emisoraslatinas.online';

/**
 * Pages and files every run must render, derived from Next's own route manifest
 * (.next/app-path-routes-manifest.json) so nothing is invented. Routes whose only
 * dynamic part is [country] are expanded per country (`<cc>-index` sitemaps only with
 * sitemapIndexes: nothing links to them and each one reloads the 1.9 MB slug list); station, genre and region
 * routes are driven by the API and by links found in rendered pages.
 */
export function buildBasePlan(routesManifest, countries, { sitemapIndexes = false } = {}) {
  const plan = [];
  const seen = new Set();
  const add = (path, kind) => {
    if (seen.has(path)) return;
    seen.add(path);
    plan.push({ path, kind });
  };

  for (const [entry, route] of Object.entries(routesManifest)) {
    const kind = entry.endsWith('/route') ? 'raw' : entry.endsWith('/page') ? 'html' : null;
    if (!kind) continue;
    if (route.startsWith('/api/') || route.includes('_global-error') || route.includes('_not-found')) continue;
    const dynamic = route.match(/\[[^\]]+\]/g) ?? [];
    if (dynamic.length === 0) {
      add(route, kind);
    } else if (dynamic.length === 1 && dynamic[0] === '[country]') {
      for (const cc of countries) {
        if (kind === 'raw') {
          add(route.replace('[country]', cc), 'raw');
          if (sitemapIndexes) add(route.replace('[country]', `${cc}-index`), 'raw');
        } else {
          add(route.replace('[country]', cc), 'html');
        }
      }
    }
  }
  // Lives in public/: Worker static assets win over R2, the copy is harmless.
  add('/robots.txt', 'raw');
  return plan;
}

export function countriesFromSitemapIndex(xml) {
  return [...xml.matchAll(/\/sitemaps\/([a-z]{2})<\/loc>/g)].map((m) => m[1]);
}

/** Relative `/sitemaps/<cc>?page=N` entries listed by a `<cc>-index` sitemap. */
export function sitemapPagesFromIndex(xml, cc, host = SITE_HOST) {
  const re = new RegExp(`<loc>https?://${host.replace(/\./g, '\\.')}(/sitemaps/${cc}\\?page=\\d+)</loc>`, 'g');
  return [...xml.matchAll(re)].map((m) => m[1]);
}

export function stationPath(cc, slug) {
  return `/radio/${cc}/${encodeURIComponent(slug)}`;
}

/** Local path (plus query) for a redirect target, or null when it points elsewhere. */
export function normalizeLocation(location, baseUrl) {
  if (!location || location.startsWith('//')) return null;
  try {
    const base = new URL(baseUrl);
    const target = new URL(location, base);
    if (target.origin !== base.origin) return null;
    return target.pathname + target.search;
  } catch {
    return null;
  }
}
