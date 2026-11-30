import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runRender } from '../lib/run.mjs';
import { Manifest } from '../lib/manifest.mjs';
import { createFeedApi } from '../lib/api.mjs';
import { createS3Client } from '../lib/s3.mjs';
import { packBuild, writeManifestGz, readManifestGz, STATE_KEYS } from '../lib/state.mjs';
import { runCheck, runPublish, assertAllowedKeys, parseForcedCountries, summaryMarkdown, GuardError } from '../lib/publish.mjs';
import { fakeSite, makeFeed, ROUTES } from './fixtures/fake-site.mjs';
import { startFakeS3, startFakeFeed } from './fixtures/fake-s3.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ACCESS = 'AKIASECRETACCESSID0001';
const SECRET = 'sk-test-SECRETSECRETSECRET-1234567890';
const sleep = async () => {};
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'static-publish-'));
const baseOpts = (extra = {}) => ({ country: null, concurrency: 2, limit: null, incremental: false, fresh: false, ...extra });
const WIERD = 'ñandú fm 100%';

/** A published site: seeded R2 (pages, state manifest, state build), a fake feed and a fake `next start`. */
async function world({ gt = ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's8', WIERD], co = ['c1', 'c2', 'c3', 'c4'], cfg: cfgOver = {}, depsOver = {}, s3Intercept } = {}) {
  const site = await fakeSite({ countries: { gt: [...gt], co: [...co] } });
  const stamps = {};
  const seedOut = path.join(tmp(), 'dist');
  const seeded = await runRender({ baseUrl: site.baseUrl, api: createFeedApi(makeFeed(site.countries, stamps)), buildId: 'b1', routesManifest: ROUTES, outDir: seedOut, opts: baseOpts(), log: () => {}, sleep });
  assert.equal(seeded.ok, true, seeded.reasons?.join('; '));
  const baseline = await Manifest.load(path.join(seedOut, 'manifest.jsonl'));
  site.hits.clear();

  const intercept = { fn: s3Intercept };
  const s3srv = await startFakeS3({ accessKeyId: ACCESS, secretAccessKey: SECRET, intercept: (o) => intercept.fn?.(o) });
  const s3 = createS3Client({ endpoint: s3srv.endpoint, bucket: s3srv.bucket, accessKeyId: ACCESS, secretAccessKey: SECRET, sleep });
  for (const e of baseline.values()) {
    if (e.type === 'link') continue;
    await s3.putObject(e.key, fs.readFileSync(path.join(seedOut, e.file)), { contentType: e.contentType });
  }
  const root = tmp();
  const nextDir = path.join(root, '.next');
  fs.mkdirSync(nextDir, { recursive: true });
  fs.writeFileSync(path.join(nextDir, 'BUILD_ID'), 'b1');
  fs.writeFileSync(path.join(nextDir, 'app-path-routes-manifest.json'), JSON.stringify(ROUTES));
  fs.mkdirSync(path.join(nextDir, 'cache'));
  fs.writeFileSync(path.join(nextDir, 'cache', 'junk'), 'x');
  const feed = await startFakeFeed(makeFeed(site.countries, stamps));
  const buildFile = path.join(root, 'build.tgz');
  await packBuild({ nextDir, outFile: buildFile, nextVersion: '16.1.1', apiBase: feed.apiBase });
  await s3.putObject(STATE_KEYS.build, fs.readFileSync(buildFile), { contentType: 'application/gzip' });
  const manifestFile = path.join(root, 'manifest.jsonl.gz');
  writeManifestGz(baseline, manifestFile);
  await s3.putObject(STATE_KEYS.manifest, fs.readFileSync(manifestFile), { contentType: 'application/gzip' });
  s3srv.resetLog();

  const logs = [];
  const starts = [];
  const w = {
    site, feed, s3srv, s3, logs, starts, stamps, baseline, intercept,
    githubOutput: path.join(root, 'github-output'),
    cfg: {
      endpoint: s3srv.endpoint, bucket: s3srv.bucket, accessKeyId: ACCESS, secretAccessKey: SECRET,
      apiBase: feed.apiBase, token: 'tok-1', workDir: path.join(root, 'dist', 'publish'), root,
      maxUploads: 10000, maxDeletes: 200, forceCountries: [], dryRun: false, concurrency: 8,
      githubOutput: path.join(root, 'github-output'), log: (line) => logs.push(String(line)), ...cfgOver,
    },
    deps: {
      sleep,
      installedNextVersion: () => '16.1.1',
      startSite: async (o) => {
        starts.push(o);
        return { baseUrl: site.baseUrl, stop: async () => {} };
      },
      ...depsOver,
    },
    close() {
      site.close();
      s3srv.close();
      feed.close();
    },
    /** Change a station's content and its feed stamp (what an admin edit does). */
    edit(cc, slug, text, stamp = '2026-11-20T00:00:00Z') {
      site.bodies[`${cc}/${slug}`] = text;
      stamps[`${cc}/${slug}`] = stamp;
      feed.feed = makeFeed(site.countries, stamps);
    },
    refreshFeed() {
      feed.feed = makeFeed(site.countries, stamps);
    },
    snapshot: () => new Map([...s3srv.objects].map(([k, v]) => [k, v.body.toString('base64')])),
    publishedManifest: () => readManifestGz(s3srv.objects.get(STATE_KEYS.manifest).body),
    check: (over = {}) => runCheck({ ...w.cfg, ...over }, w.deps),
    run: (over = {}) => runPublish({ ...w.cfg, ...over }, w.deps),
    writtenKeys: () => s3srv.writes().filter((e) => e.method === 'PUT').map((e) => e.key),
  };
  return w;
}

async function using(options, fn) {
  const w = await world(options);
  try {
    await fn(w);
  } finally {
    w.close();
  }
}

const noSecrets = (text) => {
  for (const s of [SECRET, ACCESS, 'Signature=', 'AWS4-HMAC-SHA256']) assert.equal(text.includes(s), false, `output leaked ${s}`);
};

test('no change: check says changed=false, run is a no-op and nothing is written or rendered', async () => {
  await using({}, async (w) => {
    const plan = await w.check();
    assert.equal(plan.changed, false);
    assert.deepEqual(plan.countries, []);
    assert.equal(fs.readFileSync(w.githubOutput, 'utf8').trim(), 'changed=false');
    assert.ok(fs.existsSync(path.join(w.cfg.workDir, 'plan.json')));
    const result = await w.run();
    assert.equal(result.skipped, true);
    assert.equal(w.starts.length, 0);
    assert.deepEqual(w.s3srv.writes(), []);
    assert.equal(w.site.hits.size, 0);
    assert.ok(w.feed.urls.every((u) => /[?&]_pub=tok-1(&|$)/.test(u)), 'the feed request carries the cache-busting token');
  });
});

test('one changed station: only its pages are rendered and uploaded; the manifest is written last', async () => {
  await using({}, async (w) => {
    w.edit('gt', 's2', 'edited');
    const plan = await w.check();
    assert.equal(plan.changed, true);
    assert.deepEqual(plan.countries, ['gt']);
    assert.deepEqual(plan.counts, { added: 0, changed: 1, removed: 0 });
    assert.match(fs.readFileSync(w.githubOutput, 'utf8'), /changed=true/);
    const before = w.publishedManifest();

    const result = await w.run();
    assert.equal(result.ok, true);
    assert.deepEqual(w.site.stationHits(), ['/radio/gt/s2']);
    assert.equal(w.starts.length, 1);
    const env = w.starts[0].env;
    assert.match(env.NODE_OPTIONS, /--import=file:\/\/.*bust-preload\.mjs/);
    assert.equal(env.PUBLISH_API_BASE, w.feed.apiBase);
    assert.equal(env.PUBLISH_TOKEN, 'tok-1');
    assert.ok(fs.existsSync(path.join(w.starts[0].siteDir, '.next', 'BUILD_ID')));
    assert.equal(fs.existsSync(path.join(w.starts[0].siteDir, '.next', 'cache')), false);

    const keys = w.writtenKeys();
    assert.deepEqual(keys.slice(0, -1).sort(), ['html/radio/gt/s2', 'rsc/radio/gt/s2']);
    assert.equal(keys.at(-1), STATE_KEYS.manifest, 'the manifest is the last write');
    assert.equal(keys.includes(STATE_KEYS.build), false);
    assert.match(w.s3srv.objects.get('html/radio/gt/s2').body.toString(), /edited/);

    const after = w.publishedManifest();
    assert.equal(after.get('html/radio/gt/s2').updatedAt, '2026-11-20T00:00:00Z');
    assert.deepEqual(after.get('html/radio/co/c1'), before.get('html/radio/co/c1'));
    assert.ok(after.has('link:/radio/co/genero/rock'), 'links of untouched countries are retained');
    assert.ok(after.has('link:/radio/gt/genero/rock'));
    assert.equal(after.get('html/radio/gt/s2').carried, undefined);
    assert.equal(after.get('html/radio/gt/s1').unchanged, undefined);
    noSecrets(w.logs.join('\n'));
    assert.deepEqual(w.s3srv.authFailures, []);
  });
});

test('an added station uploads its pages and the pages that list it', async () => {
  await using({}, async (w) => {
    w.site.countries.gt.push('nuevo');
    w.refreshFeed();
    const plan = await w.check();
    assert.deepEqual(plan.counts, { added: 1, changed: 0, removed: 0 });
    await w.run();
    const keys = new Set(w.writtenKeys());
    for (const k of ['html/radio/gt/nuevo', 'rsc/radio/gt/nuevo', 'html/radio/gt', 'raw/sitemaps/gt', STATE_KEYS.manifest]) assert.ok(keys.has(k), k);
    assert.equal(w.publishedManifest().has('html/radio/gt/nuevo'), true);
  });
});

test('a removed station is deleted (html and rsc), dropped from the manifest, and its country re-rendered', async () => {
  await using({}, async (w) => {
    w.site.countries.gt = w.site.countries.gt.filter((s) => s !== 's3');
    w.refreshFeed();
    const plan = await w.check();
    assert.deepEqual(plan.counts, { added: 0, changed: 0, removed: 1 });
    assert.deepEqual(plan.countries, ['gt']);
    const result = await w.run();
    assert.equal(result.deletes, 2);
    assert.deepEqual(w.s3srv.writes().filter((e) => e.method === 'DELETE').map((e) => e.key).sort(), ['html/radio/gt/s3', 'rsc/radio/gt/s3']);
    assert.equal(w.s3srv.objects.has('html/radio/gt/s3'), false);
    assert.equal(w.publishedManifest().has('html/radio/gt/s3'), false);
    assert.equal(w.writtenKeys().at(-1), STATE_KEYS.manifest);
    assert.equal(w.s3srv.writes().at(-1).key, STATE_KEYS.manifest, 'deletes happen before the manifest');
  });
});

test('a station with spaces, accents and a percent sign round-trips end to end', async () => {
  await using({}, async (w) => {
    w.edit('gt', WIERD, 'changed accents');
    await w.check();
    await w.run();
    assert.match(w.s3srv.objects.get(`html/radio/gt/${WIERD}`).body.toString(), /changed accents/);
    assert.deepEqual(w.s3srv.authFailures, []);
  });
});

test('an upload that fails mid-way leaves the published state untouched and is retried next time', async () => {
  await using({}, async (w) => {
    w.edit('gt', 's2', 'edited');
    w.edit('gt', 's3', 'edited too');
    await w.check();
    const before = w.snapshot();
    w.intercept.fn = ({ method, key }) => (method === 'PUT' && key === 'html/radio/gt/s3' ? 503 : undefined);
    await assert.rejects(() => w.run(), (error) => {
      assert.match(error.message, /upload/i);
      noSecrets(error.message);
      return true;
    });
    assert.equal(w.writtenKeys().includes(STATE_KEYS.manifest), false);
    assert.deepEqual([...w.snapshot()].filter(([k]) => k === STATE_KEYS.manifest), [...before].filter(([k]) => k === STATE_KEYS.manifest));
    assert.equal(w.publishedManifest().get('html/radio/gt/s2').updatedAt, '2026-11-01T00:00:00Z');

    w.intercept.fn = undefined;
    w.s3srv.resetLog();
    await w.check();
    const result = await w.run();
    assert.equal(result.ok, true);
    assert.equal(w.publishedManifest().get('html/radio/gt/s3').updatedAt, '2026-11-20T00:00:00Z');
  });
});

test('guards that trip write nothing at all', async () => {
  await using({}, async (w) => {
    w.edit('gt', 's2', 'edited');
    w.edit('gt', 's3', 'edited too');
    await w.check();
    await assert.rejects(() => w.run({ maxUploads: 1 }), (e) => e instanceof GuardError && /uploads/.test(e.message));
    assert.deepEqual(w.s3srv.writes(), []);

    w.site.countries.gt = w.site.countries.gt.filter((s) => s !== 's4');
    w.refreshFeed();
    await w.check();
    await assert.rejects(() => w.run({ maxDeletes: 1 }), (e) => e instanceof GuardError && /deletions/.test(e.message));
    assert.deepEqual(w.s3srv.writes(), []);
  });
});

test('a failed render writes nothing', async () => {
  await using({}, async (w) => {
    w.edit('gt', 's2', 'edited');
    w.site.overrides['/radio/gt/s2'] = 500;
    await w.check();
    await assert.rejects(() => w.run(), /render/i);
    assert.deepEqual(w.s3srv.writes(), []);
  });
});

test('dry run does everything except writing', async () => {
  await using({}, async (w) => {
    w.edit('gt', 's2', 'edited');
    w.site.countries.gt = w.site.countries.gt.filter((s) => s !== 's3');
    w.refreshFeed();
    await w.check();
    const before = w.snapshot();
    const result = await w.run({ dryRun: true });
    assert.equal(result.dryRun, true);
    assert.equal(result.uploads, 5); // s2 html+rsc, gt country html+rsc, gt sitemap
    assert.equal(result.deletes, 2);
    assert.deepEqual(w.s3srv.writes(), []);
    assert.deepEqual(w.snapshot(), before);
    assert.equal(w.starts.length, 1, 'the render still happens');
  });
});

const BIG = Array.from({ length: 120 }, (_, i) => `b${i + 1}`);

test('a tolerated station failure keeps its OLD manifest entry and is retried the next day', async () => {
  await using({ gt: BIG }, async (w) => {
    for (const s of BIG) w.edit('gt', s, 'v2');
    w.site.overrides['/radio/gt/b7'] = 500;
    await w.check();
    const result = await w.run();
    assert.equal(result.ok, true);
    assert.equal(result.failed, 1);
    assert.equal(w.writtenKeys().includes('html/radio/gt/b7'), false);
    const after = w.publishedManifest();
    assert.equal(after.get('html/radio/gt/b7').updatedAt, '2026-11-01T00:00:00Z');
    assert.equal(after.get('html/radio/gt/b8').updatedAt, '2026-11-20T00:00:00Z');

    delete w.site.overrides['/radio/gt/b7'];
    w.site.hits.clear();
    const plan = await w.check();
    assert.deepEqual(plan.counts, { added: 0, changed: 1, removed: 0 });
    for (const s of BIG) w.site.bodies[`gt/${s}`] = 'v2';
    await w.run();
    assert.equal(w.publishedManifest().get('html/radio/gt/b7').updatedAt, '2026-11-20T00:00:00Z');
    assert.match(w.s3srv.objects.get('html/radio/gt/b7').body.toString(), /v2/);
  });
});

test('a NEW station that fails to render is not recorded, so it is added again next time', async () => {
  await using({ gt: BIG }, async (w) => {
    for (const s of BIG) w.edit('gt', s, 'v2');
    w.site.countries.gt.push('fresh');
    w.site.overrides['/radio/gt/fresh'] = 500;
    w.refreshFeed();
    await w.check();
    const result = await w.run();
    assert.equal(result.ok, true);
    assert.equal(w.publishedManifest().has('html/radio/gt/fresh'), false);
    assert.equal(w.s3srv.objects.has('html/radio/gt/fresh'), false);
    delete w.site.overrides['/radio/gt/fresh'];
    const plan = await w.check();
    assert.deepEqual(plan.counts.added, 1);
  });
});

test('forced countries re-render their unchanged stations; other countries stay untouched', async () => {
  await using({}, async (w) => {
    const plan = await w.check({ forceCountries: ['co'] });
    assert.equal(plan.changed, true);
    assert.deepEqual(plan.countries, ['co']);
    assert.deepEqual(plan.forced, ['co']);
    await w.run();
    assert.deepEqual(w.site.stationHits().sort(), ['/radio/co/c1', '/radio/co/c2', '/radio/co/c3', '/radio/co/c4']);
    assert.equal(w.site.hits.has('/radio/gt'), false);
  });
});

test('forced country codes must be two lowercase letters and a published country', async () => {
  await using({}, async (w) => {
    await assert.rejects(() => w.check({ forceCountries: ['gtm'] }), /\^\[a-z\]\{2\}\$/);
    await assert.rejects(() => w.check({ forceCountries: ['GT'] }), /\^\[a-z\]\{2\}\$/);
    await assert.rejects(() => w.check({ forceCountries: ['zz'] }), /not a published country/);
    assert.deepEqual(parseForcedCountries(' gt, co ,'), ['gt', 'co']);
    assert.deepEqual(parseForcedCountries(''), []);
    assert.deepEqual(parseForcedCountries(undefined), []);
    assert.deepEqual(parseForcedCountries('gt,gt'), ['gt']);
    assert.throws(() => parseForcedCountries('all'), /\^\[a-z\]\{2\}\$/);
  });
});

test('a brand-new country in the feed stops the check and asks for a code release', async () => {
  await using({}, async (w) => {
    w.site.countries.pe = ['p1'];
    w.refreshFeed();
    await assert.rejects(() => w.check(), /new country.*pe.*code release/is);
    assert.equal(fs.existsSync(w.githubOutput), false, 'no changed= line is written for a refused check');
  });
});

test('a truncated feed is refused by the check', async () => {
  await using({}, async (w) => {
    w.feed.feed = w.feed.feed.slice(0, 4);
    await assert.rejects(() => w.check(), /90%/);
  });
});

test('a feed answering an error is reported without secrets', async () => {
  await using({}, async (w) => {
    w.feed.status = 502;
    await assert.rejects(() => w.check(), (e) => {
      assert.match(e.message, /502/);
      noSecrets(e.message);
      return true;
    });
  });
});

test('a different installed Next version stops the run before rendering or writing', async () => {
  await using({ depsOver: { installedNextVersion: () => '16.0.0' } }, async (w) => {
    w.edit('gt', 's2', 'edited');
    await w.check();
    await assert.rejects(() => w.run(), /Next version.*16\.0\.0.*16\.1\.1/s);
    assert.equal(w.starts.length, 0);
    assert.deepEqual(w.s3srv.writes(), []);
  });
});

test('missing published state is explained', async () => {
  await using({}, async (w) => {
    w.s3srv.objects.delete(STATE_KEYS.manifest);
    await assert.rejects(() => w.check(), /seed/i);
  });
});

test('wrong credentials fail without printing them', async () => {
  await using({}, async (w) => {
    const attempts = [];
    for (const fn of [() => w.check({ secretAccessKey: 'a-very-wrong-secret-0000' })]) {
      await assert.rejects(fn, (e) => {
        attempts.push(`${e.message}\n${e.stack}`);
        return true;
      });
    }
    noSecrets(attempts.join('\n'));
    for (const a of attempts) assert.equal(a.includes('a-very-wrong-secret-0000'), false);
    noSecrets(w.logs.join('\n'));
  });
});

test('allowed keys: pages, rsc, raw and meta only; the state manifest only when asked', () => {
  assert.doesNotThrow(() => assertAllowedKeys(['html', 'rsc', 'html/radio/gt', 'rsc/radio/gt/x', 'raw/llms.txt', 'meta/not-found.html']));
  for (const bad of ['state/build.tgz', 'state/manifest.jsonl.gz', '../html/x', 'htmlx', 'html//x', 'other/x', '', '/html/x', 'html/../state/x']) {
    assert.throws(() => assertAllowedKeys([bad]), /not allowed/, bad);
  }
  assert.doesNotThrow(() => assertAllowedKeys([STATE_KEYS.manifest], { allowManifest: true }));
  assert.throws(() => assertAllowedKeys([STATE_KEYS.build], { allowManifest: true }), /not allowed/);
});

test('the step summary has counts only', () => {
  const md = summaryMarkdown({
    plan: { changed: true, countries: ['gt'], forced: [], counts: { added: 1, changed: 2, removed: 3 }, added: [{ slug: 'secret-slug' }] },
    result: { ok: true, uploads: 5, deletes: 2, failed: 0, gone: 1, dryRun: false },
  });
  for (const word of ['added', 'changed', 'removed', 'uploads', 'deletes']) assert.match(md, new RegExp(word, 'i'));
  assert.equal(md.includes('secret-slug'), false);
  assert.match(summaryMarkdown({ plan: { changed: false, countries: [], forced: [], counts: { added: 0, changed: 0, removed: 0 } }, result: null }), /no changes/i);
});

test('the CLI explains missing configuration without echoing secrets', () => {
  const cli = path.join(HERE, '..', 'publish.mjs');
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, R2_SECRET_ACCESS_KEY: SECRET };
  const r = spawnSync(process.execPath, [cli, 'check'], { encoding: 'utf8', env });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /R2_ACCOUNT_ID|R2_ACCESS_KEY_ID/);
  noSecrets(r.stdout + r.stderr);
  const bad = spawnSync(process.execPath, [cli, 'wat'], { encoding: 'utf8', env });
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /check|run/);
});
