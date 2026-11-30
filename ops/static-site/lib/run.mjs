import fs from 'node:fs';
import path from 'node:path';
import { Manifest, decideMode } from './manifest.mjs';
import { savePage } from './fetch-page.mjs';
import { fileForKey } from './safe-file.mjs';
import { createPool } from './pool.mjs';
import { parseRequestPath, objectKey, parsePageParam, NOT_FOUND_KEY, REDIRECT_CONTENT_TYPE } from './paths.mjs';
import { buildBasePlan, countriesFromSitemapIndex, sitemapPagesFromIndex, stationPath } from './urls.mjs';
import { checkPage, evaluateRun } from './validate.mjs';
import { sameInstant } from './changes.mjs';
import { createHash } from 'node:crypto';

const HTML_TYPE = 'text/html; charset=utf-8';
const RSC_TYPE = 'text/x-component';
const NOT_FOUND_PROBE = '/__static-404__';

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Crawl the local Next server and stage every page under outDir.
 * Returns { ok, reasons, entries, links, gone, failures, report }. `ok` is false when thresholds are
 * missed; the caller must not emit an upload list in that case.
 *
 * Remote publishing options (all default to the local behaviour when absent):
 * - opts.remoteBaseline: Map key -> manifest entry of what is already published. It replaces the local
 *   previous manifest and implies incremental; carried entries need no local page files and come out
 *   `unchanged`. A link known from the baseline that now answers 404 is reported in `gone`, not failed.
 * - opts.rerenderCountries: country codes whose stations are always rendered, never carried.
 */
export async function runRender({ baseUrl, api, buildId, routesManifest, outDir, opts, log = console.log, sleep }) {
  const tmpDir = path.join(outDir, 'tmp');
  fs.mkdirSync(tmpDir, { recursive: true });
  for (const f of fs.readdirSync(tmpDir)) fs.rmSync(path.join(tmpDir, f), { force: true });

  const stateFile = path.join(outDir, 'state.json');
  const manifestFile = path.join(outDir, 'manifest.jsonl');
  const prevFile = path.join(outDir, 'manifest.prev.jsonl');
  const failuresFile = path.join(outDir, 'failures.jsonl');
  const startedAt = new Date().toISOString();

  const state = readJson(stateFile);
  const mode = decideMode({ state, buildId, fresh: opts.fresh });
  if (mode === 'new') {
    if (fs.existsSync(manifestFile)) {
      if (state?.complete) {
        fs.rmSync(prevFile, { force: true });
        fs.renameSync(manifestFile, prevFile);
      } else {
        fs.rmSync(manifestFile);
      }
    }
    fs.rmSync(failuresFile, { force: true });
  }
  const entries = mode === 'resume' ? await Manifest.load(manifestFile) : new Map();
  const remote = opts.remoteBaseline instanceof Map;
  const incremental = Boolean(opts.incremental || remote);
  const prev = remote ? opts.remoteBaseline : incremental ? await Manifest.load(prevFile) : new Map();
  const rerender = new Set(opts.rerenderCountries ?? []);
  const knownLinks = new Set(remote ? [...prev.values()].filter((e) => e.type === 'link').map((e) => e.path) : []);
  const gone = [];
  const failures = [];
  fs.writeFileSync(stateFile, JSON.stringify({ buildId, startedAt, complete: false, mode }));

  const manifest = new Manifest(manifestFile);
  await manifest.open();
  const failureLog = fs.createWriteStream(failuresFile, { flags: 'a' });

  const stats = { attempted: 0, failed: 0, fatal: false, stationsOk: 0, carried: 0, skipped: 0 };
  const failureSample = [];
  const inflight = new Set();
  const linkQueue = [];
  const queuedKeys = new Set();
  const extraRaw = [];
  const pool = createPool({ concurrency: opts.concurrency });

  const emit = async (entry) => {
    entries.set(entry.key, entry);
    await manifest.append(entry);
  };
  const fail = (target, reason, { status = 0, fatal = false } = {}) => {
    stats.failed++;
    if (fatal) stats.fatal = true;
    failures.push({ path: target, reason, status });
    if (failureSample.length < 50) failureSample.push({ path: target, reason, status });
    failureLog.write(`${JSON.stringify({ path: target, reason, status, fatal })}\n`);
    log(`[fail] ${target}: ${reason}`);
  };
  const place = (tmpFile, key) => {
    const rel = fileForKey(key);
    const dest = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.renameSync(tmpFile, dest);
    return rel;
  };
  const discard = (...files) => files.forEach((f) => f && fs.rmSync(f, { force: true }));
  const fetchPage = (p, variant, extra) => savePage({ baseUrl, path: p, variant, tmpDir, sleep, ...extra });
  const meta = (key, type, r, extra = {}) => ({
    key,
    contentType: type,
    sha256: r.sha256,
    size: r.size,
    buildId,
    renderedAt: new Date().toISOString(),
    ...extra,
  });

  let allowedCountries = null;
  const enqueueLink = async (rawPath) => {
    const parsed = parseRequestPath(rawPath);
    // Pages of countries outside this run are out of scope (and would trigger their API loads).
    if (!parsed.ok || (allowedCountries && !allowedCountries.has(parsed.segments[1]))) return;
    const key = objectKey('html', parsed.segments);
    if (queuedKeys.has(key)) return;
    queuedKeys.add(key);
    linkQueue.push(rawPath);
    if (!entries.has(`link:${rawPath}`)) await emit({ key: `link:${rawPath}`, type: 'link', path: rawPath });
  };

  async function renderHtml(task) {
    const parsed = parseRequestPath(task.path.split('?')[0]);
    if (!parsed.ok) return fail(task.path, 'path cannot be mapped to a key');
    const htmlKey = objectKey('html', parsed.segments);
    const rscKey = objectKey('rsc', parsed.segments);
    if (inflight.has(htmlKey)) return;
    inflight.add(htmlKey);
    const isStation = task.kind === 'station';

    const done = entries.get(htmlKey);
    if (done && (done.contentType === REDIRECT_CONTENT_TYPE || entries.has(rscKey))) {
      stats.skipped++;
      if (isStation) stats.stationsOk++;
      return;
    }

    if (incremental && task.updatedAt && !rerender.has(parsed.segments[1])) {
      const ph = prev.get(htmlKey);
      const pr = prev.get(rscKey);
      const reusable = ph && pr && sameInstant(ph.updatedAt, task.updatedAt) && ph.buildId === buildId && pr.buildId === buildId;
      if (reusable && (remote || (fs.existsSync(path.join(outDir, ph.file)) && fs.existsSync(path.join(outDir, pr.file))))) {
        await emit({ ...ph, carried: true });
        await emit({ ...pr, carried: true });
        stats.carried++;
        stats.stationsOk++;
        return;
      }
    }

    stats.attempted++;
    const html = await fetchPage(task.path, 'html');
    if (!html.ok && html.status >= 300 && html.status < 400) {
      if (!html.location) return fail(task.path, `redirect to an unusable location (${html.status})`);
      const file = path.join(tmpDir, `redirect-${createHash('sha1').update(htmlKey).digest('hex')}`);
      fs.writeFileSync(file, html.location);
      const sha256 = createHash('sha256').update(html.location).digest('hex');
      const rel = place(file, htmlKey);
      await emit({ ...meta(htmlKey, REDIRECT_CONTENT_TYPE, { sha256, size: html.location.length }), file: rel, url: task.path, status: html.status, updatedAt: task.updatedAt ?? null });
      return;
    }
    if (!html.ok && html.status === 404 && task.known) {
      gone.push({ path: task.path, keys: [htmlKey, rscKey] });
      log(`[gone] ${task.path}`);
      return;
    }
    if (!html.ok) return fail(task.path, html.reason, { status: html.status, fatal: html.localhostLeak });

    const verdict = checkPage({ kind: task.kind, scan: html.scan, expected: task.expected });
    if (!verdict.ok) {
      discard(html.tmpFile);
      return fail(task.path, verdict.reason);
    }
    const rsc = await fetchPage(task.path, 'rsc');
    if (!rsc.ok) {
      discard(html.tmpFile);
      return fail(`${task.path} (rsc)`, rsc.reason, { status: rsc.status, fatal: rsc.localhostLeak });
    }

    const updatedAt = task.updatedAt ?? null;
    await emit({ ...meta(htmlKey, HTML_TYPE, html), file: place(html.tmpFile, htmlKey), url: task.path, updatedAt });
    await emit({ ...meta(rscKey, RSC_TYPE, rsc), file: place(rsc.tmpFile, rscKey), url: task.path, updatedAt });
    if (isStation) stats.stationsOk++;
    for (const link of html.scan.links) await enqueueLink(link);
  }

  async function renderRaw(task) {
    const [pathname, query] = task.path.split('?');
    const parsed = parseRequestPath(pathname);
    const page = parsePageParam(query ? `?${query}` : '');
    if (!parsed.ok || page === null) return fail(task.path, 'path cannot be mapped to a key');
    const key = objectKey('raw', parsed.segments, page);
    if (inflight.has(key)) return;
    inflight.add(key);

    let entry = entries.get(key);
    if (entry) {
      stats.skipped++;
    } else {
      stats.attempted++;
      const r = await fetchPage(task.path, 'raw');
      if (!r.ok) return fail(task.path, r.reason, { status: r.status, fatal: r.localhostLeak });
      const verdict = checkPage({ kind: task.kind, scan: r.scan, expected: task.expected });
      if (!verdict.ok) {
        discard(r.tmpFile);
        return fail(task.path, verdict.reason);
      }
      entry = { ...meta(key, r.contentType, r), file: place(r.tmpFile, key), url: task.path, updatedAt: null };
      await emit(entry);
    }
    if (task.follow) {
      const xml = fs.readFileSync(path.join(outDir, entry.file), 'utf8');
      for (const p of sitemapPagesFromIndex(xml, task.follow)) extraRaw.push({ path: p, kind: 'sitemap', expected: task.expected });
    }
    return entry;
  }

  const runTask = (task) => (task.kind === 'raw' || task.kind === 'sitemap' ? renderRaw(task) : renderHtml(task));
  const onError = (error, task) => fail(task.path, `unexpected error: ${error.message}`);
  let lastLog = Date.now();
  const progress = () => {
    if (Date.now() - lastLog > 10000) {
      lastLog = Date.now();
      log(`[progress] attempted=${stats.attempted} failed=${stats.failed} stations=${stats.stationsOk} skipped=${stats.skipped}`);
    }
  };

  // 1. The not-found page and the country list (from the app's own sitemap index).
  stats.attempted++;
  const nf = await fetchPage(NOT_FOUND_PROBE, 'html', { expectStatus: 404 });
  if (nf.ok) await emit({ ...meta(NOT_FOUND_KEY, HTML_TYPE, nf), file: place(nf.tmpFile, NOT_FOUND_KEY), url: NOT_FOUND_PROBE, updatedAt: null });
  else fail(NOT_FOUND_PROBE, `not-found page unavailable: ${nf.reason}`, { fatal: true });

  const indexEntry = await renderRaw({ path: '/sitemap.xml', kind: 'raw' });
  let countries = [];
  if (indexEntry) countries = countriesFromSitemapIndex(fs.readFileSync(path.join(outDir, indexEntry.file), 'utf8'));
  if (countries.length === 0) {
    stats.fatal = true;
    return finish(['sitemap.xml could not be rendered or lists no countries']);
  }
  const targets = opts.country ?? countries;
  const unknown = targets.filter((c) => !countries.includes(c));
  if (unknown.length) {
    stats.fatal = true;
    return finish([`unknown country code(s): ${unknown.join(', ')}`]);
  }

  allowedCountries = new Set(targets);
  for (const e of [...entries.values(), ...prev.values()]) if (e.type === 'link') await enqueueLink(e.path);

  // 2. Expected data per country, straight from the API the site itself uses.
  const first = new Map();
  const expected = new Map();
  for (const cc of targets) {
    try {
      const p = await api.countryPage(cc, 1);
      first.set(cc, p);
      expected.set(cc, { total: p.total });
    } catch (error) {
      fail(`api:${cc}`, `station listing failed: ${error.message}`, { fatal: true });
    }
  }
  let apiTotal = [...expected.values()].reduce((sum, e) => sum + e.total, 0);
  if (!opts.country) {
    try {
      apiTotal = await api.totalStations();
    } catch {
      // keep the sum of the per-country totals
    }
  }

  // 3. Fixed pages, then every station, then pages discovered through links.
  const basePlan = buildBasePlan(routesManifest, targets, { sitemapIndexes: opts.sitemapIndexes }).map((item) => {
    const country = item.path.match(/^\/radio\/([a-z]{2})$/)?.[1];
    const sitemap = item.path.match(/^\/sitemaps\/([a-z]{2})$/)?.[1];
    const index = item.path.match(/^\/sitemaps\/([a-z]{2})-index$/)?.[1];
    if (country) return { ...item, kind: 'country', expected: expected.get(country) };
    if (sitemap) return { ...item, kind: 'sitemap', expected: expected.get(sitemap) };
    if (index) return { ...item, follow: index, expected: expected.get(index) };
    return item;
  });
  // Sitemap handlers reload /stations/slugs/all (about 1.9 MB, over Next's 2 MB data-cache item limit
  // once serialised), so they run one at a time instead of hitting the backend in parallel.
  const isSitemap = (t) => t.kind === 'sitemap' || t.follow;
  const step = async (t) => { await runTask(t); progress(); };
  await pool.run(basePlan.filter((t) => !isSitemap(t)), step, onError);
  await createPool({ concurrency: 1 }).run(basePlan.filter(isSitemap), step, onError);

  async function* stationTasks() {
    let count = 0;
    for (const cc of targets) {
      if (!first.has(cc)) continue;
      try {
        for await (const s of api.countryStations(cc, first.get(cc))) {
          if (opts.limit && count >= opts.limit) return;
          count++;
          yield { path: stationPath(cc, s.slug), kind: 'station', updatedAt: s.updatedAt, expected: {} };
        }
      } catch (error) {
        fail(`api:${cc}`, `station listing interrupted: ${error.message}`, { fatal: true });
      }
    }
  }
  await pool.run(stationTasks(), async (t) => { await runTask(t); progress(); }, onError);

  while (linkQueue.length || extraRaw.length) {
    const batch = [
      ...linkQueue.splice(0).map((p) => ({ path: p, kind: 'page', expected: {}, known: knownLinks.has(p) })),
      ...extraRaw.splice(0),
    ];
    const sitemaps = batch.filter(isSitemap);
    await pool.run(batch.filter((t) => !isSitemap(t)), step, onError);
    await createPool({ concurrency: 1 }).run(sitemaps, step, onError);
  }

  return finish([]);

  async function finish(extraReasons) {
    await manifest.close();
    await new Promise((resolve) => failureLog.end(resolve));
    const list = [...entries.values()].filter((e) => e.type !== 'link');
    if (incremental) {
      for (const e of list) {
        const p = prev.get(e.key);
        e.unchanged = Boolean(p && p.sha256 === e.sha256 && p.contentType === e.contentType);
      }
    }
    const verdict = evaluateRun({ ...stats, full: !opts.limit, apiTotal });
    const reasons = [...extraReasons, ...verdict.reasons];
    const ok = reasons.length === 0;
    const report = { buildId, startedAt, finishedAt: new Date().toISOString(), mode, ...stats, apiTotal, entries: list.length, ok, reasons, failureSample };
    fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
    fs.writeFileSync(stateFile, JSON.stringify({ buildId, startedAt, complete: ok, mode, finishedAt: report.finishedAt }));
    for (const f of fs.readdirSync(tmpDir)) fs.rmSync(path.join(tmpDir, f), { force: true });
    const goneKeys = new Set(gone.map((g) => `link:${g.path}`));
    const links = [...entries.values()].filter((e) => e.type === 'link' && !goneKeys.has(e.key));
    return { ok, reasons, entries: list, links, gone, failures, report };
  }
}
