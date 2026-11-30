// Daily publisher: detect changes (check), then render only what changed and upload the delta (run).
// Order of writes in `run`: pages and deletes first, the state manifest LAST, so any failure leaves the
// published state untouched and the same changes are detected again next time.
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { UsageError } from './args.mjs';
import { fetchSlugFeed, createFeedApi } from './api.mjs';
import { diffFeed } from './changes.mjs';
import { createS3Client } from './s3.mjs';
import { createPool } from './pool.mjs';
import { runRender } from './run.mjs';
import { findFreePort, startServer } from './server.mjs';
import { parseRequestPath } from './paths.mjs';
import { STATE_KEYS, extractBuild, readMeta, readManifestGz, manifestGzBytes } from './state.mjs';

export { UsageError };
export class GuardError extends Error {}

const DEFAULT_API = 'https://api.emisoraslatinas.online/api';
const PRELOAD_URL = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), 'bust-preload.mjs')).href;
const COUNTRY_CODE = /^[a-z]{2}$/;
const trimSlash = (s) => String(s).replace(/\/+$/, '');

// ---------- configuration ----------

/** `gt, co` -> ['gt', 'co']. Anything that is not two lowercase letters is refused. */
export function parseForcedCountries(text) {
  const list = String(text ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  for (const code of list) {
    if (!COUNTRY_CODE.test(code)) throw new UsageError(`--force-countries: "${code}" does not match ^[a-z]{2}$ (two lowercase letters)`);
  }
  return [...new Set(list)];
}

function positiveInt(name, value, fallback) {
  if (value === undefined || value === '') return fallback;
  if (!/^[1-9]\d*$/.test(value)) throw new UsageError(`${name} needs a positive integer, got "${value}"`);
  return Number(value);
}

/** Parse `<command> [--work=dir] [--force-countries=gt,co] [--dry-run]` plus the environment. */
export function loadConfig({ argv, env = process.env }) {
  const [command, ...rest] = argv;
  if (!['check', 'run', 'summary'].includes(command)) throw new UsageError('usage: publish.mjs <check|run|summary> [--work=dir] [--force-countries=gt,co] [--dry-run]');
  const cfg = { command, workDir: 'dist/publish', forceCountries: [], dryRun: false };
  for (let i = 0; i < rest.length; i++) {
    const m = /^--([a-z-]+)(?:=(.*))?$/s.exec(rest[i]);
    if (!m) throw new UsageError(`unexpected argument "${rest[i]}"`);
    const [, name] = m;
    if (name === 'dry-run') {
      if (m[2] !== undefined) throw new UsageError('--dry-run does not take a value');
      if (command !== 'run') throw new UsageError('--dry-run only applies to "run"');
      cfg.dryRun = true;
    } else if (name === 'work' || name === 'force-countries') {
      const value = m[2] ?? rest[++i];
      if (value === undefined) throw new UsageError(`--${name} needs a value`);
      if (name === 'work') cfg.workDir = value;
      else {
        if (command !== 'check') throw new UsageError('--force-countries only applies to "check" (the plan carries it to "run")');
        cfg.forceCountries = parseForcedCountries(value);
      }
    } else {
      throw new UsageError(`unknown option --${name}`);
    }
  }
  cfg.root = process.cwd();
  cfg.workDir = path.resolve(cfg.root, cfg.workDir);
  if (command === 'summary') return cfg;

  const missing = [];
  const need = (name) => {
    if (!env[name]) missing.push(name);
    return env[name];
  };
  cfg.accessKeyId = need('R2_ACCESS_KEY_ID');
  cfg.secretAccessKey = need('R2_SECRET_ACCESS_KEY');
  cfg.endpoint = env.R2_ENDPOINT || (env.R2_ACCOUNT_ID ? `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : need('R2_ACCOUNT_ID') && null);
  if (missing.length) throw new UsageError(`missing environment variable(s): ${missing.join(', ')}`);
  cfg.bucket = env.R2_BUCKET || 'emisoras-web';
  cfg.apiBase = trimSlash(env.PUBLISH_API_BASE || env.NEXT_PUBLIC_API_URL || DEFAULT_API);
  cfg.token = env.PUBLISH_TOKEN || [env.GITHUB_RUN_ID, env.GITHUB_RUN_ATTEMPT].filter(Boolean).join('-') || Date.now().toString(36);
  cfg.maxUploads = positiveInt('MAX_UPLOADS', env.MAX_UPLOADS, 10000);
  cfg.maxDeletes = positiveInt('MAX_DELETES', env.MAX_DELETES, 200);
  cfg.concurrency = 8;
  cfg.githubOutput = env.GITHUB_OUTPUT || null;
  return cfg;
}

// ---------- guards ----------

/**
 * Every key a run may write or delete: html and rsc pages (the home page is exactly `html` / `rsc`),
 * raw/ and meta/ files. The state manifest is allowed only when explicitly asked for; state/build.tgz never.
 */
export function assertAllowedKeys(keys, { allowManifest = false } = {}) {
  for (const key of keys) {
    const segments = typeof key === 'string' ? key.split('/') : [];
    const clean = segments.length > 0 && segments.every((s) => s !== '' && s !== '.' && s !== '..' && !s.includes('\\'));
    const page = clean && (segments[0] === 'html' || segments[0] === 'rsc');
    const file = clean && segments.length > 1 && (segments[0] === 'raw' || segments[0] === 'meta');
    const manifest = allowManifest && key === STATE_KEYS.manifest;
    if (!page && !file && !manifest) throw new GuardError(`object key not allowed for writing or deleting: ${JSON.stringify(key)}`);
  }
}

// ---------- shared helpers ----------

function makeLog(cfg) {
  const secrets = [cfg.secretAccessKey, cfg.accessKeyId].filter(Boolean);
  const scrub = (text) => secrets.reduce((t, s) => t.split(s).join('[redacted]'), String(text));
  const out = cfg.log ?? ((line) => console.log(line));
  return (line) => out(scrub(line));
}

function makeS3(cfg, deps) {
  return deps.s3 ?? createS3Client({ endpoint: cfg.endpoint, bucket: cfg.bucket, accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey, sleep: deps.sleep, fetchImpl: deps.s3Fetch });
}

async function loadPublishedManifest(s3) {
  const object = await s3.getObject(STATE_KEYS.manifest);
  if (!object) throw new Error(`published manifest not found at ${STATE_KEYS.manifest}: seed the state first (see the README, "Seeding the state")`);
  return readManifestGz(object.body);
}

function publishedCountries(manifest) {
  const set = new Set();
  for (const key of manifest.keys()) {
    const m = /^html\/radio\/([a-z]{2})(?:\/|$)/.exec(key);
    if (m) set.add(m[1]);
  }
  return set;
}

/** Diff + country rules shared by check and run. Throws on anything that needs a human. */
function analyse(feed, manifest, forced) {
  const diff = diffFeed(feed, manifest);
  const known = publishedCountries(manifest);
  const fresh = [...new Set(feed.map((s) => s.countryCode.toLowerCase()))].filter((cc) => !known.has(cc)).sort();
  if (fresh.length) {
    throw new Error(`new country in the feed: ${fresh.join(', ')}. Adding a country needs a code release (full render, upload and state seed); the daily publish will not do it`);
  }
  for (const code of forced) {
    if (!COUNTRY_CODE.test(code)) throw new UsageError(`forced country "${code}" does not match ^[a-z]{2}$ (two lowercase letters)`);
    if (!known.has(code)) throw new UsageError(`forced country "${code}" is not a published country`);
  }
  const countries = [...new Set([...diff.countries, ...forced])].sort();
  return { diff, countries };
}

const countsOf = (diff) => ({ added: diff.added.length, changed: diff.changed.length, removed: diff.removed.length });
const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
};
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

// ---------- check ----------

export async function runCheck(cfg, deps = {}) {
  const log = makeLog(cfg);
  const s3 = makeS3(cfg, deps);
  const manifest = await loadPublishedManifest(s3);
  const feed = await fetchSlugFeed({ base: cfg.apiBase, token: cfg.token, fetchImpl: deps.fetchImpl, sleep: deps.sleep });
  const forced = cfg.forceCountries ?? [];
  const { diff, countries } = analyse(feed, manifest, forced);

  const plan = {
    version: 1,
    createdAt: new Date().toISOString(),
    token: cfg.token,
    apiBase: cfg.apiBase,
    changed: countries.length > 0,
    countries,
    forced,
    counts: countsOf(diff),
    publishedStations: diff.publishedCount,
    feedStations: diff.feedCount,
    feed, // the single snapshot detection and rendering both use
  };
  writeJson(path.join(cfg.workDir, 'plan.json'), plan);
  if (cfg.githubOutput) fs.appendFileSync(cfg.githubOutput, `changed=${plan.changed}\n`);
  log(`[check] feed ${plan.feedStations} stations, published ${plan.publishedStations}; added ${plan.counts.added}, changed ${plan.counts.changed}, removed ${plan.counts.removed}; countries: ${countries.join(',') || 'none'}${forced.length ? ` (forced: ${forced.join(',')})` : ''}`);
  log(`[check] changed=${plan.changed}`);
  return plan;
}

// ---------- run ----------

function readInstalledNext(siteDir) {
  try {
    return readJson(createRequire(path.join(siteDir, 'x.js')).resolve('next/package.json')).version;
  } catch {
    throw new Error('the "next" package is not reachable from the work dir: run "npm ci" and keep the work dir inside the repository');
  }
}

function prepareSite({ siteDir, root }) {
  for (const name of ['package.json', 'next.config.ts', 'next.config.js', 'next.config.mjs', 'next.config.cjs']) {
    const from = path.join(root, name);
    if (fs.existsSync(from) && !fs.existsSync(path.join(siteDir, name))) fs.copyFileSync(from, path.join(siteDir, name));
  }
  const publicDir = path.join(root, 'public');
  if (fs.existsSync(publicDir) && !fs.existsSync(path.join(siteDir, 'public'))) fs.cpSync(publicDir, path.join(siteDir, 'public'), { recursive: true });
}

/** Environment for `next start`: no R2 or AWS credentials, plus the cache-busting preload. */
export function siteEnv({ apiBase, token, base = process.env }) {
  const env = Object.fromEntries(Object.entries(base).filter(([k]) => !/^(R2_|AWS_)/.test(k)));
  env.NEXT_PUBLIC_API_URL = apiBase;
  env.NEXT_TELEMETRY_DISABLED = '1';
  env.PUBLISH_API_BASE = apiBase;
  env.PUBLISH_TOKEN = token;
  env.NODE_OPTIONS = [base.NODE_OPTIONS, `--import=${PRELOAD_URL}`].filter(Boolean).join(' ');
  return env;
}

async function defaultStartSite({ siteDir, env, logFile }) {
  const nextBin = path.join(path.dirname(createRequire(path.join(siteDir, 'x.js')).resolve('next/package.json')), 'dist', 'bin', 'next');
  const port = await findFreePort();
  return startServer({ command: process.execPath, args: [nextBin, 'start', '-p', String(port), '-H', '127.0.0.1'], port, cwd: siteDir, env, readyPath: '/robots.txt', timeoutMs: 120000, logFile });
}

function linkCountry(entry) {
  const parsed = parseRequestPath(entry.path ?? '');
  return parsed.ok ? parsed.segments[1] : undefined;
}

export async function runPublish(cfg, deps = {}) {
  const log = makeLog(cfg);
  const planFile = path.join(cfg.workDir, 'plan.json');
  if (!fs.existsSync(planFile)) throw new Error(`no plan.json in ${cfg.workDir}: run "check" first`);
  const plan = readJson(planFile);
  const resultFile = path.join(cfg.workDir, 'result.json');
  fs.rmSync(resultFile, { force: true });
  const finish = (result) => {
    writeJson(resultFile, result);
    return result;
  };

  if (!plan.changed) {
    log('[run] nothing changed, nothing to do');
    return finish({ ok: true, skipped: true, uploads: 0, deletes: 0, failed: 0, gone: 0, countries: [] });
  }

  const s3 = makeS3(cfg, deps);
  const manifest = await loadPublishedManifest(s3);
  const { diff, countries } = analyse(plan.feed, manifest, plan.forced ?? []);
  if (!countries.length) {
    log('[run] the published state already matches the snapshot; nothing to do');
    return finish({ ok: true, skipped: true, uploads: 0, deletes: 0, failed: 0, gone: 0, countries: [] });
  }

  // 1. The build the published pages came from, and proof that the installed Next is the same.
  const stateDir = path.join(cfg.workDir, 'state');
  const siteDir = path.join(cfg.workDir, 'site');
  fs.rmSync(siteDir, { recursive: true, force: true });
  fs.mkdirSync(stateDir, { recursive: true });
  const build = await s3.getObject(STATE_KEYS.build);
  if (!build) throw new Error(`published build not found at ${STATE_KEYS.build}: seed the state first (see the README, "Seeding the state")`);
  const archive = path.join(stateDir, 'build.tgz');
  fs.writeFileSync(archive, build.body);
  await extractBuild({ archive, dest: siteDir });
  const meta = readMeta(siteDir);
  const installed = (deps.installedNextVersion ?? (() => readInstalledNext(siteDir)))();
  if (installed !== meta.nextVersion) {
    throw new Error(`Next version mismatch: installed ${installed}, the published build was made with ${meta.nextVersion}. A code release (full render and state seed) is needed`);
  }
  if (trimSlash(meta.apiBase) !== trimSlash(plan.apiBase)) {
    throw new Error(`API base mismatch: the build was made for ${meta.apiBase}, this run uses ${plan.apiBase}`);
  }
  prepareSite({ siteDir, root: cfg.root });
  const routesManifest = readJson(path.join(siteDir, '.next', 'app-path-routes-manifest.json'));

  // 2. Render only the affected countries against the local server, with the feed snapshot as listing.
  const outDir = path.join(cfg.workDir, 'render');
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });
  const env = siteEnv({ apiBase: plan.apiBase, token: plan.token });
  log(`[run] rendering ${countries.join(',')} (build ${meta.buildId}, Next ${meta.nextVersion})`);
  const site = await (deps.startSite ?? defaultStartSite)({ siteDir, root: cfg.root, env, logFile: path.join(cfg.workDir, 'next-start.log') });
  let render;
  try {
    render = await runRender({
      baseUrl: site.baseUrl,
      api: createFeedApi(plan.feed),
      buildId: meta.buildId,
      routesManifest,
      outDir,
      opts: { country: countries, concurrency: 4, limit: null, incremental: true, fresh: true, remoteBaseline: manifest, rerenderCountries: plan.forced ?? [] },
      log: (line) => { if (!String(line).startsWith('[progress]')) log(line); },
      sleep: deps.sleep,
    });
  } finally {
    await site.stop();
  }
  if (!render.ok) throw new Error(`render failed, nothing was written: ${render.reasons.join('; ')}`);

  // 3. What would change remotely, and the guards.
  const uploads = render.entries.filter((e) => !e.unchanged);
  const deleteKeys = new Set(diff.removed.flatMap((s) => s.keys));
  for (const g of render.gone) for (const k of g.keys) if (manifest.has(k)) deleteKeys.add(k);
  const deletes = [...deleteKeys].sort();
  assertAllowedKeys([...uploads.map((e) => e.key), ...deletes]);
  if (uploads.length > cfg.maxUploads) throw new GuardError(`refusing ${uploads.length} uploads (limit ${cfg.maxUploads}, MAX_UPLOADS); nothing was written`);
  if (deletes.length > cfg.maxDeletes) throw new GuardError(`refusing ${deletes.length} deletions (limit ${cfg.maxDeletes}, MAX_DELETES); nothing was written`);

  // 4. Merge: new entries replace old ones; entries of stations that failed keep their OLD version.
  const merged = new Map(manifest);
  for (const key of deletes) merged.delete(key);
  for (const g of render.gone) merged.delete(`link:${g.path}`);
  const affected = new Set(countries);
  for (const [key, entry] of manifest) if (entry.type === 'link' && affected.has(linkCountry(entry))) merged.delete(key);
  for (const link of render.links) merged.set(link.key, link);
  for (const entry of render.entries) merged.set(entry.key, entry);

  const summary = { ok: true, skipped: false, dryRun: Boolean(cfg.dryRun), countries, uploads: uploads.length, deletes: deletes.length, failed: render.report.failed, gone: render.gone.length };
  log(`[run] ${uploads.length} uploads, ${deletes.length} deletions, ${render.report.failed} tolerated failures, ${render.gone.length} gone pages${cfg.dryRun ? ' (dry run: nothing written)' : ''}`);
  if (cfg.dryRun) return finish(summary);

  // 5. Writes. Pages first, then deletions, the manifest last.
  const pool = createPool({ concurrency: cfg.concurrency ?? 8 });
  let uploaded = 0;
  let firstError = null;
  await pool.run(
    uploads,
    async (entry) => {
      if (firstError) return;
      await s3.putObject(entry.key, fs.readFileSync(path.join(outDir, entry.file)), { contentType: entry.contentType });
      uploaded++;
    },
    (error) => {
      firstError ??= error;
    },
  );
  if (firstError) throw new Error(`upload failed after ${uploaded} of ${uploads.length} objects, the manifest was not updated: ${firstError.message}`);

  let deleted = 0;
  await pool.run(
    deletes,
    async (key) => {
      if (firstError) return;
      await s3.deleteObject(key);
      deleted++;
    },
    (error) => {
      firstError ??= error;
    },
  );
  if (firstError) throw new Error(`delete failed after ${deleted} of ${deletes.length} objects, the manifest was not updated: ${firstError.message}`);

  assertAllowedKeys([STATE_KEYS.manifest], { allowManifest: true });
  await s3.putObject(STATE_KEYS.manifest, manifestGzBytes(merged), { contentType: 'application/gzip' });
  log(`[run] published: manifest now has ${merged.size} entries`);
  return finish(summary);
}

// ---------- summary ----------

/** Markdown for the job summary: counts only, never station names or paths. */
export function summaryMarkdown({ plan, result }) {
  const lines = ['### Publish site'];
  if (!plan?.changed) {
    lines.push('', 'No changes detected: nothing was rendered or uploaded.');
    return `${lines.join('\n')}\n`;
  }
  lines.push('', '| Item | Count |', '| --- | ---: |');
  lines.push(`| stations added | ${plan.counts.added} |`, `| stations changed | ${plan.counts.changed} |`, `| stations removed | ${plan.counts.removed} |`);
  lines.push(`| countries affected | ${plan.countries.length} |`, `| countries forced | ${(plan.forced ?? []).length} |`);
  if (result) {
    lines.push(`| uploads | ${result.uploads} |`, `| deletes | ${result.deletes} |`, `| tolerated render failures | ${result.failed} |`, `| pages gone | ${result.gone} |`);
    lines.push('', result.dryRun ? 'Dry run: nothing was written.' : result.skipped ? 'Nothing to publish.' : 'Published.');
  } else {
    lines.push('', 'The run step did not produce a result (see the job log).');
  }
  return `${lines.join('\n')}\n`;
}
