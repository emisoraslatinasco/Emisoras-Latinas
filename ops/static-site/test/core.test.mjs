import test from 'node:test';
import assert from 'node:assert/strict';
import { retry } from '../lib/retry.mjs';
import { fileForKey } from '../lib/safe-file.mjs';
import { createPool } from '../lib/pool.mjs';
import { PageScanner } from '../lib/scanner.mjs';

// ---------- retry ----------
test('retry returns the first good result without sleeping', async () => {
  const sleeps = [];
  const out = await retry(async () => 'ok', { sleep: async (ms) => sleeps.push(ms) });
  assert.equal(out, 'ok');
  assert.deepEqual(sleeps, []);
});

test('retry backs off exponentially on thrown errors then succeeds', async () => {
  const sleeps = [];
  let n = 0;
  const out = await retry(
    async () => {
      if (++n < 3) throw new Error('ECONNRESET');
      return 'ok';
    },
    { retries: 4, baseMs: 100, factor: 2, sleep: async (ms) => sleeps.push(ms) },
  );
  assert.equal(out, 'ok');
  assert.deepEqual(sleeps, [100, 200]);
});

test('retry retries results flagged by shouldRetry and returns the last one when exhausted', async () => {
  let n = 0;
  const out = await retry(async () => ({ status: 503, n: ++n }), {
    retries: 2,
    baseMs: 1,
    sleep: async () => {},
    shouldRetry: (r) => r.status >= 500,
  });
  assert.equal(out.n, 3);
});

test('retry rethrows the last error when exhausted and honours the cap', async () => {
  const sleeps = [];
  await assert.rejects(
    retry(async () => { throw new Error('boom'); }, { retries: 3, baseMs: 1000, factor: 10, maxMs: 2500, sleep: async (ms) => sleeps.push(ms) }),
    /boom/,
  );
  assert.deepEqual(sleeps, [1000, 2500, 2500]);
});

// ---------- safe-file ----------
test('fileForKey is deterministic, short and free of Windows-hostile characters', () => {
  const keys = ['html', 'html/radio/gt/la-cumbre', 'rsc/radio/co/ñandú', 'raw/sitemaps/co.p2', 'html/CON', 'html/radio/gt/aux.', 'x'.repeat(900)];
  for (const k of keys) {
    const f = fileForKey(k);
    assert.equal(f, fileForKey(k));
    assert.ok(f.length < 100, f);
    assert.match(f, /^pages\/[0-9a-f]{2}\/[0-9a-f]{64}$/);
  }
});

test('fileForKey separates keys that differ only by case', () => {
  assert.notEqual(fileForKey('html/radio/gt/Abc').toLowerCase(), fileForKey('html/radio/gt/abc').toLowerCase());
});

// ---------- pool ----------
test('pool never exceeds the concurrency limit and drains an async iterable', async () => {
  let active = 0;
  let peak = 0;
  async function* tasks() {
    for (let i = 0; i < 20; i++) yield i;
  }
  const seen = [];
  await createPool({ concurrency: 4 }).run(tasks(), async (i) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    seen.push(i);
    active--;
  });
  assert.equal(seen.length, 20);
  assert.equal(peak, 4);
});

test('pool keeps going after a worker throws and reports the errors', async () => {
  const errors = [];
  await createPool({ concurrency: 2 }).run([1, 2, 3, 4], async (i) => {
    if (i === 2) throw new Error('bad ' + i);
  }, (err, item) => errors.push([item, err.message]));
  assert.deepEqual(errors, [[2, 'bad 2']]);
});

// ---------- scanner ----------
async function scan(chunks, opts) {
  const s = new PageScanner(opts);
  for (const c of chunks) s.write(Buffer.from(c));
  return s.finish();
}

test('scanner hashes and counts bytes', async () => {
  const r = await scan(['hello ', 'world']);
  assert.equal(r.size, 11);
  assert.equal(r.sha256, 'b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9');
});

test('scanner extracts genre and region links even when split across chunks', async () => {
  const html = '<a href="/radio/gt/genero/rock">x</a><a href="/radio/gt/region/san-marcos">y</a><a href="/radio/gt/otra">no</a><a href="/radio/gt/genero/m%C3%BAsica">z</a>';
  for (let cut = 1; cut < html.length; cut += 7) {
    const r = await scan([html.slice(0, cut), html.slice(cut)]);
    assert.deepEqual([...r.links].sort(), ['/radio/gt/genero/m%C3%BAsica', '/radio/gt/genero/rock', '/radio/gt/region/san-marcos'], `cut ${cut}`);
  }
});

test('scanner flags localhost urls, including json-escaped ones and boundary splits', async () => {
  for (const text of ['<a href="http://localhost:3001/x">', 'u":"http:\\/\\/localhost:3000\\/api"', 'src=//127.0.0.1:4000/a.js']) {
    for (let cut = 1; cut < text.length; cut += 3) {
      const r = await scan([text.slice(0, cut), text.slice(cut)]);
      assert.equal(r.localhost, true, `${text} @${cut}`);
    }
  }
  assert.equal((await scan(['<p>todo bien https://www.emisoraslatinas.online/radio</p>'])).localhost, false);
});

test('scanner reads numberOfItems and counts sitemap locs', async () => {
  const body = '{"@type":"ItemList","numberOfItems":750,"itemListElement":[]}';
  assert.equal((await scan([body.slice(0, 30), body.slice(30)])).numberOfItems, 750);
  const xml = '<urlset><url><loc>a</loc></url><url><loc>b</loc></url><url><loc>c</loc></url></urlset>';
  for (let cut = 1; cut < xml.length; cut += 2) {
    assert.equal((await scan([xml.slice(0, cut), xml.slice(cut)])).locCount, 3, `cut ${cut}`);
  }
});

test('scanner keeps memory bounded on large input', async () => {
  const s = new PageScanner();
  const chunk = Buffer.alloc(1 << 20, 'a');
  for (let i = 0; i < 64; i++) s.write(chunk);
  const r = s.finish();
  assert.equal(r.size, 64 * (1 << 20));
  assert.ok(s.carryLength <= 1024);
});
