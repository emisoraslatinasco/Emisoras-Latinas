// Stand-in for `next start` with several countries, used by the incremental and publish suites.
// Everything is computed per request from `site.countries`, so a test can add or remove a station
// between two runs and the country page, sitemap and counters follow.
import http from 'node:http';

export const ROUTES = {
  '/page': '/',
  '/_not-found/page': '/_not-found',
  '/radio/[country]/page': '/radio/[country]',
  '/radio/[country]/todas/page': '/radio/[country]/todas',
  '/radio/[country]/[slug]/page': '/radio/[country]/[slug]',
  '/llms.txt/route': '/llms.txt',
  '/sitemap.xml/route': '/sitemap.xml',
  '/sitemaps/[country]/route': '/sitemaps/[country]',
};

export const page = (body) => `<!doctype html><html><body>${body}</body></html>`;

/**
 * `countries`: { gt: ['s1', 's2'], co: ['c1'] } (mutable).
 * `overrides`: path -> html string | status number | { type, body } (mutable).
 * `bodies`: `${cc}/${slug}` -> text appended to the station page (mutable), to change content.
 */
export async function fakeSite({ countries = { gt: ['s1', 's2', 's3'] }, overrides = {}, bodies = {} } = {}) {
  const site = { countries, overrides, bodies, hits: new Map() };

  const resolve = (url) => {
    if (url in site.overrides) return site.overrides[url];
    if (url === '/') return page('home');
    if (url === '/llms.txt') return { type: 'text/plain; charset=utf-8', body: '# llms' };
    if (url === '/robots.txt') return { type: 'text/plain; charset=utf-8', body: 'User-agent: *' };
    if (url === '/sitemap.xml') {
      const locs = Object.keys(site.countries).map((cc) => `<sitemap><loc>https://www.emisoraslatinas.online/sitemaps/${cc}</loc></sitemap>`);
      return { type: 'application/xml', body: `<sitemapindex>${locs.join('')}</sitemapindex>` };
    }
    let m = url.match(/^\/sitemaps\/([a-z]{2})$/);
    if (m && site.countries[m[1]]) {
      const n = site.countries[m[1]].length + 2;
      return { type: 'application/xml', body: `<urlset>${'<url><loc>x</loc></url>'.repeat(n)}</urlset>` };
    }
    m = url.match(/^\/radio\/([a-z]{2})(?:\/([^/]+))?(?:\/([^/]+))?$/);
    if (!m || !site.countries[m[1]]) return undefined;
    const [, cc, a, b] = m;
    const list = site.countries[cc];
    if (!a) {
      return page(`<script>{"numberOfItems":${list.length}}</script><a href="/radio/${cc}/genero/rock">rock</a>`);
    }
    if (a === 'todas' && !b) return page('todas');
    if (a === 'genero' && b === 'rock') return page(`<a href="/radio/${cc}/region/peten">p</a>`);
    if (a === 'region' && b === 'peten') return page('peten');
    if (!b && list.includes(decodeURIComponent(a))) {
      const slug = decodeURIComponent(a);
      return page(`station ${slug} ${site.bodies[`${cc}/${slug}`] ?? ''}`);
    }
    return undefined;
  };

  const server = http.createServer((req, res) => {
    site.hits.set(req.url, (site.hits.get(req.url) ?? 0) + 1);
    if (req.url === '/__static-404__') {
      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(page('not found'));
    }
    const entry = resolve(req.url);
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
      return res.end(`0:${req.url}:${entry}`);
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(entry);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  site.baseUrl = `http://127.0.0.1:${server.address().port}`;
  site.close = () => {
    server.close();
    server.closeAllConnections();
  };
  site.stationHits = () => [...site.hits.keys()].filter((k) => /^\/radio\/[a-z]{2}\/[^/]+$/.test(k) && !/\/(todas)$/.test(k));
  return site;
}

/** Slug feed as the API returns it: uppercase country codes, one stamp per station. */
export function makeFeed(countries, stamps = {}, defaultStamp = '2026-11-01T00:00:00Z') {
  return Object.entries(countries).flatMap(([cc, slugs]) =>
    slugs.map((slug) => ({ slug, countryCode: cc.toUpperCase(), updatedAt: stamps[`${cc}/${slug}`] ?? defaultStamp })),
  );
}
