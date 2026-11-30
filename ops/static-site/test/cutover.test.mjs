import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import worker from '../worker.mjs';
import { REDIRECT_CONTENT_TYPE } from '../lib/paths.mjs';
import { copyAssets } from '../lib/assets.mjs';

test('HEAD on a stored redirect answers 308 like GET does', async () => {
  const httpMetadata = { contentType: REDIRECT_CONTENT_TYPE };
  const env = {
    PAGES: {
      head: async () => ({ httpMetadata, httpEtag: '"x"' }), // R2 head() never carries a body
      get: async () => ({ httpMetadata, httpEtag: '"x"', body: new Response('/radio/co/genero/salsa').body }),
    },
  };
  const res = await worker.fetch(new Request('https://x.test/radio/co/genero/SALSA', { method: 'HEAD' }), env);
  assert.equal(res.status, 308);
  assert.equal(res.headers.get('location'), '/radio/co/genero/salsa');
});

test('a conditional GET on a stored redirect still answers 308', async () => {
  const httpMetadata = { contentType: REDIRECT_CONTENT_TYPE };
  const env = {
    PAGES: {
      get: async (key, opts) => ({
        httpMetadata,
        httpEtag: '"x"',
        // A matching precondition makes R2 omit the body.
        ...(opts?.onlyIf?.get('if-none-match') ? {} : { body: new Response('/radio/co').body }),
      }),
    },
  };
  const req = new Request('https://x.test/radio/CO', { headers: { 'if-none-match': '"x"' } });
  assert.equal((await worker.fetch(req, env)).status, 308);
});

test('hashed chunks are published with an immutable cache policy', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assets-'));
  fs.mkdirSync(path.join(root, 'static'));
  fs.mkdirSync(path.join(root, 'public'));
  await copyAssets({ nextStatic: path.join(root, 'static'), publicDir: path.join(root, 'public'), outDir: path.join(root, 'out') });
  const headers = fs.readFileSync(path.join(root, 'out/_headers'), 'utf8');
  assert.match(headers, /^\/_next\/static\/\*\r?\n\s+Cache-Control: public, max-age=31536000, immutable/m);
});

test('app code links through the wrapper that disables prefetch', () => {
  const repo = path.resolve(import.meta.dirname, '../../..');
  const offenders = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(e.name) && e.name !== 'AppLink.tsx' && /from ['"]next\/link['"]/.test(fs.readFileSync(full, 'utf8'))) offenders.push(path.relative(repo, full));
    }
  };
  for (const d of ['app', 'components', 'lib']) walk(path.join(repo, d));
  assert.deepEqual(offenders, []);
});
