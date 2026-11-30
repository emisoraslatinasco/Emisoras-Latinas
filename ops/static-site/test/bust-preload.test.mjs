import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createBustFetch, installBustFetch } from '../lib/bust-preload.mjs';

const BASE = 'https://api.example.test/api';

function recorder() {
  const calls = [];
  const fake = async (input, init) => {
    calls.push({ input, init });
    return new Response('ok');
  };
  return { calls, fake };
}

const urlOf = (input) => (input instanceof Request ? input.url : String(input));

test('GET requests to the API base get _pub appended and keep their query', async () => {
  const { calls, fake } = recorder();
  const wrapped = createBustFetch(fake, { base: BASE, token: 'tok' });
  await wrapped(`${BASE}/stations/slugs/all`);
  await wrapped(`${BASE}/countries/gt/stations?page=2&limit=100`, { headers: { accept: 'application/json' } });
  assert.equal(urlOf(calls[0].input), `${BASE}/stations/slugs/all?_pub=tok`);
  assert.equal(urlOf(calls[1].input), `${BASE}/countries/gt/stations?page=2&limit=100&_pub=tok`);
});

test('init options (including Next cache hints) are passed through untouched', async () => {
  const { calls, fake } = recorder();
  const wrapped = createBustFetch(fake, { base: BASE, token: 'tok' });
  const init = { next: { revalidate: 604800, tags: ['sitemap-slugs'] }, headers: { accept: 'application/json' } };
  await wrapped(`${BASE}/stations/slugs/all`, init);
  assert.equal(calls[0].init, init);
});

test('URL and Request inputs are supported and keep method, headers and signal', async () => {
  const { calls, fake } = recorder();
  const wrapped = createBustFetch(fake, { base: BASE, token: 'tok' });
  await wrapped(new URL(`${BASE}/stations/x`));
  assert.equal(urlOf(calls[0].input), `${BASE}/stations/x?_pub=tok`);

  const controller = new AbortController();
  const request = new Request(`${BASE}/stations/y`, { headers: { 'x-trace': '1' }, signal: controller.signal });
  await wrapped(request);
  const sent = calls[1].input;
  assert.ok(sent instanceof Request);
  assert.equal(sent.url, `${BASE}/stations/y?_pub=tok`);
  assert.equal(sent.method, 'GET');
  assert.equal(sent.headers.get('x-trace'), '1');
  controller.abort();
  assert.equal(sent.signal.aborted, true);
});

test('an existing _pub parameter is left alone', async () => {
  const { calls, fake } = recorder();
  const wrapped = createBustFetch(fake, { base: BASE, token: 'tok' });
  await wrapped(`${BASE}/a?_pub=mine`);
  assert.equal(urlOf(calls[0].input), `${BASE}/a?_pub=mine`);
});

test('other methods, other hosts and look-alike prefixes are never altered', async () => {
  const { calls, fake } = recorder();
  const wrapped = createBustFetch(fake, { base: BASE, token: 'tok' });
  const post = { method: 'POST', body: '{}' };
  await wrapped(`${BASE}/stations`, post);
  await wrapped(new Request(`${BASE}/stations`, { method: 'POST', body: '{}' }));
  await wrapped('https://other.example.test/api/stations');
  await wrapped('https://api.example.test/api-v2/stations');
  await wrapped('https://api.example.test/apix');
  await wrapped(`${BASE}/stations`, { method: 'head' });
  assert.equal(calls[0].init, post);
  assert.equal(urlOf(calls[0].input), `${BASE}/stations`);
  assert.equal(urlOf(calls[1].input), `${BASE}/stations`);
  assert.equal(urlOf(calls[2].input), 'https://other.example.test/api/stations');
  assert.equal(urlOf(calls[3].input), 'https://api.example.test/api-v2/stations');
  assert.equal(urlOf(calls[4].input), 'https://api.example.test/apix');
  assert.equal(urlOf(calls[5].input), `${BASE}/stations`);
});

test('a trailing slash on the configured base does not matter', async () => {
  const { calls, fake } = recorder();
  const wrapped = createBustFetch(fake, { base: `${BASE}/`, token: 'tok' });
  await wrapped(`${BASE}/stations`);
  assert.equal(urlOf(calls[0].input), `${BASE}/stations?_pub=tok`);
});

test('the token is URL encoded', async () => {
  const { calls, fake } = recorder();
  const wrapped = createBustFetch(fake, { base: BASE, token: 'a b&c' });
  await wrapped(`${BASE}/s`);
  assert.equal(new URL(urlOf(calls[0].input)).searchParams.get('_pub'), 'a b&c');
});

test('installBustFetch is a no-op unless both variables are set', () => {
  const original = async () => {};
  for (const env of [{}, { PUBLISH_API_BASE: BASE }, { PUBLISH_TOKEN: 'tok' }, { PUBLISH_API_BASE: '', PUBLISH_TOKEN: 'tok' }]) {
    const target = { fetch: original };
    assert.equal(installBustFetch({ env, target }), false);
    assert.equal(target.fetch, original);
  }
  const target = { fetch: original };
  assert.equal(installBustFetch({ env: { PUBLISH_API_BASE: BASE, PUBLISH_TOKEN: 'tok' }, target }), true);
  assert.notEqual(target.fetch, original);
});

test('as a --import preload it patches fetch in a child process, for the API host only', async () => {
  const seen = [];
  const mk = (tag) =>
    new Promise((resolve) => {
      const s = http.createServer((req, res) => {
        seen.push(`${tag} ${req.url}`);
        res.end('ok');
      });
      s.listen(0, '127.0.0.1', () => resolve(s));
    });
  const api = await mk('api');
  const other = await mk('other');
  const apiBase = `http://127.0.0.1:${api.address().port}/api`;
  const otherUrl = `http://127.0.0.1:${other.address().port}/api/stations`;
  const preload = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'bust-preload.mjs')).href;
  const code = `await fetch(${JSON.stringify(`${apiBase}/stations`)}); await fetch(${JSON.stringify(otherUrl)});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code], {
    env: { ...process.env, NODE_OPTIONS: `--import=${preload}`, PUBLISH_API_BASE: apiBase, PUBLISH_TOKEN: 'run7' },
    stdio: 'inherit',
  });
  const code2 = await new Promise((resolve) => child.once('exit', resolve));
  api.close();
  other.close();
  assert.equal(code2, 0);
  assert.deepEqual(seen.sort(), ['api /api/stations?_pub=run7', 'other /api/stations']);
});
