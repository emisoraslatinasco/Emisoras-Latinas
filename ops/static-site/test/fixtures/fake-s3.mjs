// In-process fake of the R2 S3 API (path style: /<bucket>/<key>) for the S3 client and publish suites.
// It re-derives every SigV4 signature itself, with its own small implementation, so a bug in the
// client's signer cannot hide behind a matching bug here. It also checks that the declared payload
// hash is the real hash of the body (UNSIGNED-PAYLOAD is refused).
import http from 'node:http';
import { createHash, createHmac } from 'node:crypto';

const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

function expectedSignature({ method, rawPath, rawQuery, headers, signedHeaders, payloadHash, secretAccessKey, date, scope }) {
  const canonicalHeaders = signedHeaders.map((h) => `${h}:${String(headers[h] ?? '').trim().replace(/\s+/g, ' ')}\n`).join('');
  const canonical = [method, rawPath, rawQuery, canonicalHeaders, signedHeaders.join(';'), payloadHash].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', date, scope, sha256(canonical)].join('\n');
  const [day, region, service] = scope.split('/');
  const key = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), 'aws4_request');
  return createHmac('sha256', key).update(stringToSign).digest('hex');
}

export async function startFakeS3({ accessKeyId = 'AKIATESTKEYID0000001', secretAccessKey = 'test-secret-access-key-0000000000000000000', bucket = 'emisoras-web', intercept } = {}) {
  const objects = new Map(); // key -> { body: Buffer, contentType }
  const log = []; // { method, key, status }
  const authFailures = [];
  const attempts = new Map(); // `${method} ${key}` -> count

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const [rawPath, rawQuery = ''] = req.url.split('?');
      const reply = (status, headers = {}, payload = '') => {
        res.writeHead(status, headers);
        res.end(payload);
      };

      const auth = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8}\/[^/]+\/s3\/aws4_request),\s*SignedHeaders=([^,]+),\s*Signature=([0-9a-f]{64})$/.exec(req.headers.authorization ?? '');
      const payloadHash = req.headers['x-amz-content-sha256'];
      const date = req.headers['x-amz-date'];
      let ok = Boolean(auth && date && payloadHash);
      if (ok) {
        const [, ak, scope, signed, signature] = auth;
        ok =
          ak === accessKeyId &&
          payloadHash === sha256(body) &&
          expectedSignature({ method: req.method, rawPath, rawQuery, headers: req.headers, signedHeaders: signed.split(';'), payloadHash, secretAccessKey, date, scope }) === signature;
      }
      const prefix = `/${bucket}/`;
      if (!ok || !rawPath.startsWith(prefix)) {
        authFailures.push(`${req.method} ${rawPath}`);
        return reply(403, { 'content-type': 'application/xml' }, '<Error><Code>SignatureDoesNotMatch</Code></Error>');
      }

      const key = rawPath.slice(prefix.length).split('/').map(decodeURIComponent).join('/');
      const attemptKey = `${req.method} ${key}`;
      attempts.set(attemptKey, (attempts.get(attemptKey) ?? 0) + 1);
      const forced = intercept?.({ method: req.method, key, attempt: attempts.get(attemptKey) });
      if (forced === 'hang') return; // never answers
      if (typeof forced === 'number') {
        log.push({ method: req.method, key, status: forced });
        return reply(forced, { 'content-type': 'application/xml' }, '<Error><Code>Injected</Code></Error>');
      }

      let status = 200;
      if (req.method === 'PUT') {
        objects.set(key, { body, contentType: req.headers['content-type'] ?? 'application/octet-stream' });
      } else if (req.method === 'DELETE') {
        objects.delete(key);
        status = 204;
      } else if (req.method === 'GET') {
        const o = objects.get(key);
        if (!o) {
          log.push({ method: 'GET', key, status: 404 });
          return reply(404, { 'content-type': 'application/xml' }, '<Error><Code>NoSuchKey</Code></Error>');
        }
        log.push({ method: 'GET', key, status: 200 });
        return reply(200, { 'content-type': o.contentType }, o.body);
      } else {
        status = 405;
      }
      log.push({ method: req.method, key, status });
      reply(status);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  return {
    endpoint,
    bucket,
    accessKeyId,
    secretAccessKey,
    objects,
    log,
    authFailures,
    /** PUT and DELETE operations that reached the server (any status), in order. */
    writes: () => log.filter((e) => e.method === 'PUT' || e.method === 'DELETE'),
    resetLog: () => {
      log.length = 0;
      attempts.clear();
    },
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

/** Serves a slug feed at /api/stations/slugs/all and records each request URL. */
export async function startFakeFeed(initial) {
  const state = { feed: initial, urls: [], status: 200 };
  const server = http.createServer((req, res) => {
    state.urls.push(req.url);
    if (!req.url.startsWith('/api/stations/slugs/all')) {
      res.writeHead(404);
      return res.end();
    }
    res.writeHead(state.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(state.feed));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  state.apiBase = `http://127.0.0.1:${server.address().port}/api`;
  state.close = () => {
    server.close();
    server.closeAllConnections();
  };
  return state;
}
