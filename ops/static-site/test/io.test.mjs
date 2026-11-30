import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { createApiClient } from '../lib/api.mjs';
import { findFreePort, startServer } from '../lib/server.mjs';
import { savePage } from '../lib/fetch-page.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'static-site-io-'));
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
  });
}

// ---------- api client ----------
function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

test('api client pages through a country and retries 5xx responses', async () => {
  const calls = [];
  let flaky = true;
  const fetchImpl = async (url) => {
    calls.push(url);
    const u = new URL(url);
    const page = Number(u.searchParams.get('page'));
    if (page === 2 && flaky) {
      flaky = false;
      return jsonResponse({}, 503);
    }
    const data = Array.from({ length: page === 3 ? 1 : 2 }, (_, i) => ({ slug: `s${page}-${i}`, updatedAt: '2026-01-01T00:00:00Z', country: { code: 'GT' } }));
    return jsonResponse({ data, meta: { total: 5, totalPages: 3, hasNextPage: page < 3 } });
  };
  const api = createApiClient({ base: 'https://api.test/api', fetchImpl, sleep: async () => {}, limit: 2 });
  const first = await api.countryPage('gt', 1);
  assert.equal(first.total, 5);
  const slugs = [];
  for await (const s of api.countryStations('gt', first)) slugs.push(s.slug);
  assert.deepEqual(slugs, ['s1-0', 's1-1', 's2-0', 's2-1', 's3-0']);
  assert.ok(calls.some((u) => u.includes('/countries/gt/stations?')));
  assert.equal(calls.filter((u) => u.includes('page=2')).length, 2);
});

test('api client fails fast on 4xx and exposes the global total', async () => {
  const api = createApiClient({
    base: 'https://api.test/api',
    sleep: async () => {},
    fetchImpl: async (url) => (url.endsWith('/api/stations?page=1&limit=1') ? jsonResponse({ data: [], meta: { total: 22296 } }) : jsonResponse({}, 404)),
  });
  assert.equal(await api.totalStations(), 22296);
  await assert.rejects(api.countryPage('zz', 1), /404/);
});

// ---------- server ----------
test('findFreePort returns a bindable port', async () => {
  const port = await findFreePort();
  await new Promise((resolve, reject) => {
    const s = net.createServer().once('error', reject).listen(port, '127.0.0.1', () => s.close(resolve));
  });
});

test('startServer waits for readiness and stop() really kills the process', async () => {
  const port = await findFreePort();
  const srv = await startServer({
    command: process.execPath,
    args: [path.join(here, 'fixtures/fake-next.mjs'), String(port)],
    port,
    cwd: tmp(),
    readyPath: '/robots.txt',
    timeoutMs: 15000,
  });
  const res = await fetch(`${srv.baseUrl}/robots.txt`);
  assert.equal(res.status, 200);
  await srv.stop();
  await assert.rejects(fetch(`${srv.baseUrl}/robots.txt`, { signal: AbortSignal.timeout(2000) }));
});

test('startServer rejects and cleans up when the process dies early', async () => {
  const port = await findFreePort();
  await assert.rejects(
    startServer({ command: process.execPath, args: ['-e', 'process.exit(3)'], port, cwd: tmp(), readyPath: '/', timeoutMs: 5000 }),
    /exited/,
  );
});

// ---------- savePage ----------
test('savePage streams a 200 response to disk and reports hash, size and links', async () => {
  const body = '<html><a href="/radio/gt/genero/rock">r</a></html>';
  const { server, base } = await listen((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(body);
  });
  const dir = tmp();
  const r = await savePage({ baseUrl: base, path: '/radio/gt', variant: 'html', tmpDir: dir, sleep: async () => {} });
  server.close();
  server.closeAllConnections();
  assert.equal(r.status, 200);
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(r.tmpFile, 'utf8'), body);
  assert.equal(r.size, body.length);
  assert.deepEqual([...r.scan.links], ['/radio/gt/genero/rock']);
});

test('savePage sends the RSC header for the rsc variant and requires the flight content type', async () => {
  const seen = [];
  const { server, base } = await listen((req, res) => {
    seen.push(req.headers.rsc);
    res.writeHead(200, { 'content-type': req.url === '/bad' ? 'text/html' : 'text/x-component' });
    res.end('0:x');
  });
  const dir = tmp();
  const good = await savePage({ baseUrl: base, path: '/a', variant: 'rsc', tmpDir: dir, sleep: async () => {} });
  const bad = await savePage({ baseUrl: base, path: '/bad', variant: 'rsc', tmpDir: dir, sleep: async () => {} });
  server.close();
  server.closeAllConnections();
  assert.equal(good.ok, true);
  assert.equal(seen[0], '1');
  assert.equal(bad.ok, false);
  assert.match(bad.reason, /content-type/);
  assert.equal(fs.existsSync(bad.tmpFile ?? ''), false);
});

test('savePage never writes non-200 bodies and records redirects without following them', async () => {
  const { server, base } = await listen((req, res) => {
    if (req.url === '/redir') {
      res.writeHead(308, { location: '/radio/gt/genero/pop' });
      return res.end();
    }
    res.writeHead(req.url === '/nf' ? 404 : 500, { 'content-type': 'text/html' });
    res.end('nope');
  });
  const dir = tmp();
  const redir = await savePage({ baseUrl: base, path: '/redir', variant: 'html', tmpDir: dir, sleep: async () => {} });
  assert.equal(redir.ok, false);
  assert.equal(redir.status, 308);
  assert.equal(redir.location, '/radio/gt/genero/pop');
  const nf = await savePage({ baseUrl: base, path: '/nf', variant: 'html', tmpDir: dir, sleep: async () => {} });
  assert.equal(nf.status, 404);
  assert.equal(nf.ok, false);
  const err = await savePage({ baseUrl: base, path: '/err', variant: 'html', tmpDir: dir, retries: 2, sleep: async () => {} });
  server.close();
  server.closeAllConnections();
  assert.equal(err.status, 500);
  assert.equal(err.ok, false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('savePage retries a redirect that has no usable location and then reports it with the raw header', async () => {
  let n = 0;
  const { server, base } = await listen((req, res) => {
    if (req.url === '/once' && n++ === 0) {
      res.writeHead(308);
      return res.end();
    }
    if (req.url === '/once') {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end('ok');
    }
    res.writeHead(308, { location: 'https://evil.test/x' });
    res.end();
  });
  const dir = tmp();
  const once = await savePage({ baseUrl: base, path: '/once', variant: 'html', tmpDir: dir, retries: 2, sleep: async () => {} });
  assert.equal(once.ok, true);
  const evil = await savePage({ baseUrl: base, path: '/evil', variant: 'html', tmpDir: dir, retries: 1, sleep: async () => {} });
  server.close();
  server.closeAllConnections();
  assert.equal(evil.ok, false);
  assert.equal(evil.location, null);
  assert.ok(evil.reason.includes('https://evil.test/x'), evil.reason);
});

test('savePage can keep a 404 body when the caller expects it', async () => {
  const { server, base } = await listen((req, res) => {
    res.writeHead(404, { 'content-type': 'text/html' });
    res.end('<h1>nf</h1>');
  });
  const r = await savePage({ baseUrl: base, path: '/x', variant: 'html', tmpDir: tmp(), expectStatus: 404, sleep: async () => {} });
  server.close();
  server.closeAllConnections();
  assert.equal(r.ok, true);
  assert.equal(fs.readFileSync(r.tmpFile, 'utf8'), '<h1>nf</h1>');
});

test('savePage retries 5xx then succeeds, and fails (not throws) on a localhost leak', async () => {
  let n = 0;
  const { server, base } = await listen((req, res) => {
    if (req.url === '/flaky' && n++ < 2) {
      res.writeHead(502);
      return res.end();
    }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(req.url === '/leak' ? '<a href="http://localhost:3001/x">' : 'fine');
  });
  const dir = tmp();
  const flaky = await savePage({ baseUrl: base, path: '/flaky', variant: 'html', tmpDir: dir, retries: 3, sleep: async () => {} });
  assert.equal(flaky.ok, true);
  const leak = await savePage({ baseUrl: base, path: '/leak', variant: 'html', tmpDir: dir, sleep: async () => {} });
  server.close();
  server.closeAllConnections();
  assert.equal(leak.ok, false);
  assert.equal(leak.localhostLeak, true);
});

test('savePage turns connection errors into a failed result after retries', async () => {
  const port = await findFreePort();
  const r = await savePage({ baseUrl: `http://127.0.0.1:${port}`, path: '/x', variant: 'html', tmpDir: tmp(), retries: 1, sleep: async () => {} });
  assert.equal(r.ok, false);
  assert.equal(r.status, 0);
});
