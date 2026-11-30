import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { shouldExclude, packBuild, extractBuild, writeManifestGz, readManifestGz, readMeta, STATE_KEYS } from '../lib/state.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'static-state-'));
const write = (root, rel, text = 'x') => {
  const file = path.join(root, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};

function listFiles(root) {
  const out = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else out.push(path.relative(root, p).split(path.sep).join('/'));
    }
  };
  walk(root);
  return out.sort();
}

/** A fake `.next` with kept and trimmed files. */
function fakeNext() {
  const root = tmp();
  const next = path.join(root, '.next');
  const keep = [
    'BUILD_ID', 'app-path-routes-manifest.json', 'routes-manifest.json', 'static/chunks/a.js', 'server/app/page.js', 'server/app/_not-found.html',
    'server/app/radio/[country]/page.js', 'server/app/radio/[country]/page_client-reference-manifest.js', 'server/app/sitemaps/[country]/route.js',
    'server/app/sitemap.xml/route.js', 'server/pages-manifest.json', 'server/chunks/1.js', 'server/app/index.html.txt', 'package.json',
  ];
  const drop = [
    'cache/images/x', 'cache/fetch-cache/y', 'diagnostics/build-diagnostics.json', 'turbopack/z', 'trace', 'trace-build',
    'server/app/radio.html', 'server/app/radio.rsc', 'server/app/radio.meta', 'server/app/radio/gt.html', 'server/app/radio/gt.rsc', 'server/app/radio/gt.meta',
    'server/app/radio/gt.segments/_tree.segment.rsc', 'server/app/radio/gt/s1.body', 'server/app/sitemap.xml.body', 'server/app/sitemap.xml.meta',
    'server/app/sitemaps/gt.body', 'server/app/sitemaps/gt.meta', 'server/app/sitemaps/gt.html',
  ];
  for (const f of [...keep, ...drop]) write(next, f, f === 'BUILD_ID' ? 'build-abc' : f === 'app-path-routes-manifest.json' ? '{"/page":"/"}' : f);
  return { root, next, keep: keep.sort(), drop };
}

test('trimming rules keep what next start needs and drop caches and prerendered output', () => {
  const rules = [
    ['cache', true, true], ['cache/images/a', false, true], ['diagnostics', true, true], ['turbopack', true, true], ['trace', false, true], ['trace-build', false, true],
    ['server/app/radio/gt.html', false, true], ['server/app/radio/gt.rsc', false, true], ['server/app/radio/gt.meta', false, true], ['server/app/radio/s.body', false, true],
    ['server/app/radio/gt.segments', true, true], ['server/app/sitemap.xml.body', false, true], ['server/app/sitemaps/gt.html', false, true],
    ['server/app/sitemap-x/y.rsc', false, true],
    ['server/app/page.js', false, false], ['server/app/radio/[country]/page.js', false, false], ['server/app/_not-found.html', false, false],
    ['server/app/radio/[country]/page.js.nft.json', false, false], ['BUILD_ID', false, false], ['static/chunks/trace.js', false, false], ['server/app/api/x/route.js', false, false],
  ];
  for (const [rel, isDir, expected] of rules) assert.equal(shouldExclude(rel, isDir), expected, rel);
});

test('packBuild writes a trimmed archive plus a meta file with build id, Next version and API base', async () => {
  const { root, next, keep } = fakeNext();
  const out = path.join(root, 'out');
  const meta = await packBuild({ nextDir: next, outFile: path.join(out, 'build.tgz'), nextVersion: '16.1.1', apiBase: 'https://api.example.test/api' });
  assert.equal(meta.buildId, 'build-abc');
  assert.equal(meta.nextVersion, '16.1.1');
  assert.equal(meta.apiBase, 'https://api.example.test/api');

  const dest = tmp();
  await extractBuild({ archive: path.join(out, 'build.tgz'), dest });
  const files = listFiles(dest);
  assert.deepEqual(files.filter((f) => f.startsWith('.next/')).map((f) => f.slice(6)), keep);
  assert.ok(files.includes('publish-meta.json'));
  assert.deepEqual(readMeta(dest), { buildId: 'build-abc', nextVersion: '16.1.1', apiBase: 'https://api.example.test/api', createdAt: meta.createdAt });
  assert.deepEqual(listFiles(next).length > keep.length, true, 'the source .next must be left untouched');
});

test('packBuild refuses a directory that is not a production build', async () => {
  const root = tmp();
  fs.mkdirSync(path.join(root, '.next'));
  await assert.rejects(() => packBuild({ nextDir: path.join(root, '.next'), outFile: path.join(root, 'b.tgz'), nextVersion: '1', apiBase: 'x' }), /BUILD_ID/);
});

test('manifest round trip keeps links, drops transient flags and is sorted', async () => {
  const entries = new Map([
    ['html/b', { key: 'html/b', sha256: 'b', carried: true, unchanged: true, file: 'pages/x' }],
    ['link:/radio/gt/genero/rock', { key: 'link:/radio/gt/genero/rock', type: 'link', path: '/radio/gt/genero/rock' }],
    ['html/a', { key: 'html/a', sha256: 'a', updatedAt: '2026-11-01T00:00:00Z', buildId: 'b1', contentType: 'text/html' }],
  ]);
  const file = path.join(tmp(), 'm.jsonl.gz');
  writeManifestGz(entries, file);
  const lines = zlib.gunzipSync(fs.readFileSync(file)).toString().trim().split('\n');
  assert.equal(lines.length, 3);
  assert.deepEqual(lines.map((l) => JSON.parse(l).key), ['html/a', 'html/b', 'link:/radio/gt/genero/rock']);
  const back = readManifestGz(fs.readFileSync(file));
  assert.equal(back.get('html/b').carried, undefined);
  assert.equal(back.get('html/b').unchanged, undefined);
  assert.equal(back.get('link:/radio/gt/genero/rock').type, 'link');
  assert.equal(back.get('html/a').updatedAt, '2026-11-01T00:00:00Z');
});

test('readManifestGz refuses corrupt content', () => {
  assert.throws(() => readManifestGz(Buffer.from('not gzip')), /manifest/i);
  assert.throws(() => readManifestGz(zlib.gzipSync('{"key":"a"}\n{broken\n')), /manifest/i);
  assert.throws(() => readManifestGz(zlib.gzipSync('{"nokey":1}\n')), /manifest/i);
});

test('state keys are the only non-page objects the publisher knows', () => {
  assert.deepEqual(STATE_KEYS, { build: 'state/build.tgz', manifest: 'state/manifest.jsonl.gz' });
});

// ---- extraction safety, with hand-made tar files ----
function tarEntry({ name, body = '', type = '0', link = '' }) {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${Buffer.byteLength(body).toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136);
  header.write('        ', 148);
  header.write(type, 156);
  header.write(link, 157, 100, 'utf8');
  header.write('ustar\0', 257);
  header.write('00', 263);
  let sum = 0;
  for (const b of header) sum += b;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  const data = Buffer.alloc(Math.ceil(Buffer.byteLength(body) / 512) * 512);
  data.write(body);
  return Buffer.concat([header, data]);
}
const tgz = (entries, file) => fs.writeFileSync(file, zlib.gzipSync(Buffer.concat([...entries.map(tarEntry), Buffer.alloc(1024)])));

test('extraction accepts a plain archive made by the same tool', async () => {
  const dir = tmp();
  const archive = path.join(dir, 'ok.tgz');
  tgz([{ name: '.next/BUILD_ID', body: 'abc' }, { name: 'publish-meta.json', body: '{}' }], archive);
  const dest = path.join(dir, 'dest');
  await extractBuild({ archive, dest });
  assert.equal(fs.readFileSync(path.join(dest, '.next', 'BUILD_ID'), 'utf8'), 'abc');
});

test('extraction refuses path traversal, absolute paths, drive letters, backslashes and links, writing nothing', async () => {
  const bad = [
    [{ name: '../evil.txt', body: 'x' }],
    [{ name: '.next/../../evil.txt', body: 'x' }],
    [{ name: '/tmp/evil.txt', body: 'x' }],
    [{ name: 'C:/evil.txt', body: 'x' }],
    [{ name: '.next\\..\\evil.txt', body: 'x' }],
    [{ name: '.next/link', type: '2', link: '../../outside' }],
    [{ name: '.next/hard', type: '1', link: '.next/BUILD_ID' }],
  ];
  for (const entries of bad) {
    const dir = tmp();
    const archive = path.join(dir, 'bad.tgz');
    tgz([{ name: '.next/BUILD_ID', body: 'abc' }, ...entries], archive);
    const dest = path.join(dir, 'work', 'dest');
    await assert.rejects(() => extractBuild({ archive, dest }), /unsafe|refus/i, JSON.stringify(entries[0].name));
    assert.equal(fs.existsSync(path.join(dir, 'evil.txt')), false);
    assert.equal(fs.existsSync(path.join(dir, 'work', 'evil.txt')), false);
    assert.equal(fs.existsSync(path.join(dest, '.next', 'BUILD_ID')), false, 'nothing is extracted from a refused archive');
  }
});

test('pack-state CLI builds both files and insists on --manifest', () => {
  const { root, next } = fakeNext();
  const manifest = path.join(root, 'manifest.jsonl');
  fs.writeFileSync(manifest, `${JSON.stringify({ key: 'html/a', sha256: 'a' })}\n${JSON.stringify({ key: 'link:/x', type: 'link', path: '/x' })}\n`);
  const cli = path.join(HERE, '..', 'pack-state.mjs');
  const out = path.join(root, 'state-out');

  const missing = spawnSync(process.execPath, [cli, `--next-dir=${next}`, `--out=${out}`, '--next-version=16.1.1'], { encoding: 'utf8' });
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /--manifest/);

  const ok = spawnSync(process.execPath, [cli, `--manifest=${manifest}`, `--next-dir=${next}`, `--out=${out}`, '--next-version=16.1.1', '--api=https://api.example.test/api'], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(fs.existsSync(path.join(out, 'build.tgz')));
  const m = readManifestGz(fs.readFileSync(path.join(out, 'manifest.jsonl.gz')));
  assert.deepEqual([...m.keys()].sort(), ['html/a', 'link:/x']);
  assert.match(ok.stdout, /state\/build\.tgz/);
});
