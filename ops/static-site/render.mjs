#!/usr/bin/env node
// Pre-renders the site from a built `.next` into dist/ and emits R2 upload lists.
// Usage: node ops/static-site/render.mjs [--country=gt,co] [--limit=N] [--concurrency=4]
//        [--incremental] [--fresh] [--out=dist] [--api=URL] [--skip-assets]
// Run from the repository root after `next build`. See ops/static-site/README.md.
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs, UsageError } from './lib/args.mjs';
import { createApiClient } from './lib/api.mjs';
import { findFreePort, startServer } from './lib/server.mjs';
import { runRender } from './lib/run.mjs';
import { copyAssets } from './lib/assets.mjs';
import { buildUploadLists, writeUploadLists } from './lib/upload-list.mjs';

function usageExit(message) {
  console.error(`error: ${message}`);
  process.exit(2);
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof UsageError) usageExit(error.message);
    throw error;
  }

  const root = process.cwd();
  const nextDir = path.resolve(root, opts.nextDir);
  const outDir = path.resolve(root, opts.out);
  const buildIdFile = path.join(nextDir, 'BUILD_ID');
  const routesFile = path.join(nextDir, 'app-path-routes-manifest.json');
  if (!fs.existsSync(buildIdFile) || !fs.existsSync(routesFile)) {
    usageExit(`no production build in ${nextDir}. Run "next build" first (with NEXT_PUBLIC_API_URL set).`);
  }
  const buildId = fs.readFileSync(buildIdFile, 'utf8').trim();
  const routesManifest = JSON.parse(fs.readFileSync(routesFile, 'utf8'));
  fs.mkdirSync(outDir, { recursive: true });

  let server = null;
  let baseUrl = opts.baseUrl;
  if (!baseUrl) {
    const nextBin = path.join(root, 'node_modules', 'next', 'dist', 'bin', 'next');
    if (!fs.existsSync(nextBin)) usageExit('node_modules/next is missing. Run "npm ci" first.');
    const port = await findFreePort();
    console.log(`[render] starting next start on 127.0.0.1:${port}`);
    server = await startServer({
      command: process.execPath,
      args: [nextBin, 'start', '-p', String(port), '-H', '127.0.0.1'],
      port,
      cwd: root,
      env: { ...process.env, NEXT_PUBLIC_API_URL: opts.api, NEXT_TELEMETRY_DISABLED: '1' },
      readyPath: '/robots.txt',
      timeoutMs: 120000,
      logFile: path.join(outDir, 'next-start.log'),
    });
    baseUrl = server.baseUrl;
  }
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, async () => {
      await server?.stop();
      process.exit(130);
    });
  }

  let result;
  try {
    result = await runRender({ baseUrl, api: createApiClient({ base: opts.api }), buildId, routesManifest, outDir, opts });
  } finally {
    await server?.stop();
  }

  const uploadDir = path.join(outDir, 'upload');
  fs.rmSync(uploadDir, { recursive: true, force: true }); // never leave a list from an older run next to a failed one
  const r = result.report;
  console.log(`[render] pages attempted=${r.attempted} failed=${r.failed} stations=${r.stationsOk}/${r.apiTotal} carried=${r.carried} skipped=${r.skipped}`);

  if (!result.ok) {
    console.error('[render] FAILED, no upload list was emitted:');
    for (const reason of result.reasons) console.error(`  - ${reason}`);
    console.error(`  details: ${path.join(outDir, 'report.json')} and ${path.join(outDir, 'failures.jsonl')}`);
    console.error('  re-run the same command to resume from the manifest, or add --fresh to start over.');
    process.exit(1);
  }

  if (!opts.skipAssets) {
    const a = await copyAssets({ nextStatic: path.join(nextDir, 'static'), publicDir: path.join(root, 'public'), outDir: path.join(outDir, 'assets') });
    console.log(`[render] assets: ${a.files} files, ${(a.bytes / 1048576).toFixed(1)} MiB in ${path.join(opts.out, 'assets')} (previous chunks kept)`);
  }

  const rel = path.relative(root, outDir).split(path.sep).join('/') || '.';
  const lists = buildUploadLists(result.entries, { fileRoot: rel });
  const plan = writeUploadLists(lists, { dir: uploadDir, relDir: `${rel}/upload`, bucket: opts.bucket });
  const total = plan.reduce((sum, p) => sum + p.count, 0);
  console.log(`[render] OK. ${total} objects to upload in ${plan.length} list(s); commands in ${rel}/upload/commands.txt`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
