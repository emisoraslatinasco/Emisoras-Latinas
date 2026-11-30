#!/usr/bin/env node
// Builds the publisher state from a finished render: dist/state/build.tgz (trimmed .next + meta) and
// dist/state/manifest.jsonl.gz. Upload both to `state/` in the bucket (see README, "Seeding the state").
// Usage: node ops/static-site/pack-state.mjs --manifest=dist/manifest.jsonl [--next-dir=.next]
//        [--out=dist/state] [--api=URL] [--next-version=X]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Manifest } from './lib/manifest.mjs';
import { packBuild, writeManifestGz, readManifestGz, STATE_KEYS } from './lib/state.mjs';

function usageExit(message) {
  console.error(`error: ${message}`);
  console.error('usage: node ops/static-site/pack-state.mjs --manifest=<file.jsonl|file.jsonl.gz> [--next-dir=.next] [--out=dist/state] [--api=URL] [--next-version=X]');
  process.exit(2);
}

function parse(argv) {
  const opts = { manifest: null, nextDir: '.next', out: 'dist/state', api: process.env.NEXT_PUBLIC_API_URL || 'https://api.emisoraslatinas.online/api', nextVersion: null };
  const names = { manifest: 'manifest', 'next-dir': 'nextDir', out: 'out', api: 'api', 'next-version': 'nextVersion' };
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([a-z-]+)(?:=(.*))?$/s.exec(argv[i]);
    if (!m || !(m[1] in names)) usageExit(`unexpected argument "${argv[i]}"`);
    const value = m[2] ?? argv[++i];
    if (!value) usageExit(`--${m[1]} needs a value`);
    opts[names[m[1]]] = value;
  }
  if (!opts.manifest) usageExit('--manifest is required (the manifest of the render that produced this build)');
  return opts;
}

async function main() {
  const opts = parse(process.argv.slice(2));
  const root = process.cwd();
  const manifestPath = path.resolve(root, opts.manifest);
  if (!fs.existsSync(manifestPath)) usageExit(`manifest not found: ${manifestPath}`);
  const entries = manifestPath.endsWith('.gz') ? readManifestGz(fs.readFileSync(manifestPath)) : await Manifest.load(manifestPath);
  if (entries.size === 0) usageExit('the manifest is empty');

  let nextVersion = opts.nextVersion;
  if (!nextVersion) {
    try {
      nextVersion = JSON.parse(fs.readFileSync(createRequire(path.join(root, 'x.js')).resolve('next/package.json'), 'utf8')).version;
    } catch {
      usageExit('cannot read the installed Next version; run "npm ci" or pass --next-version');
    }
  }

  const outDir = path.resolve(root, opts.out);
  fs.mkdirSync(outDir, { recursive: true });
  const meta = await packBuild({ nextDir: path.resolve(root, opts.nextDir), outFile: path.join(outDir, 'build.tgz'), nextVersion, apiBase: opts.api });
  writeManifestGz(entries, path.join(outDir, 'manifest.jsonl.gz'));
  console.log(`[pack-state] build ${meta.buildId}, Next ${meta.nextVersion}, ${entries.size} manifest entries`);
  console.log(`[pack-state] ${path.join(opts.out, 'build.tgz')} -> ${STATE_KEYS.build}`);
  console.log(`[pack-state] ${path.join(opts.out, 'manifest.jsonl.gz')} -> ${STATE_KEYS.manifest}`);
}

main().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
