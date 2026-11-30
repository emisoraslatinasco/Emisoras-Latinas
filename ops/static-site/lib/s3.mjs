// Minimal S3 client for Cloudflare R2: SigV4, region "auto", path style, get / put / delete.
// No dependencies. Bodies are always hashed (UNSIGNED-PAYLOAD is not used). Errors carry the operation,
// the key and the HTTP status or error code only: never credentials, signatures or signed headers.
import { createHash, createHmac } from 'node:crypto';
import { retry } from './retry.mjs';

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256Hex = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

export class S3Error extends Error {
  constructor(message, { status = 0, code } = {}) {
    super(message);
    this.name = 'S3Error';
    this.status = status;
    this.code = code;
  }
}

/** RFC 3986 percent-encoding of one path segment (what SigV4 expects for S3). */
function encodeSegment(segment) {
  return encodeURIComponent(segment).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/** Encode an object key segment by segment. Empty, "." and ".." segments are refused. */
export function encodeKey(key) {
  if (typeof key !== 'string' || key === '') throw new Error(`invalid object key: "${key}"`);
  const segments = key.split('/');
  if (segments.some((s) => s === '' || s === '.' || s === '..')) throw new Error(`invalid object key: "${key}"`);
  return segments.map(encodeSegment).join('/');
}

function canonicalQuery(url) {
  return [...url.searchParams.entries()]
    .map(([k, v]) => [encodeSegment(k), encodeSegment(v)])
    .sort(([a, av], [b, bv]) => (a === b ? (av < bv ? -1 : 1) : a < b ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

/**
 * Sign a request. The path of `url` is used as it is (it must already be encoded once), so what is
 * signed is what is sent. `headers` are extra headers to sign (lowercase names); host, x-amz-date and
 * x-amz-content-sha256 are added. Returns the headers to send plus the signature.
 */
export function signRequest({ method, url, headers = {}, payloadHash, accessKeyId, secretAccessKey, region = 'auto', service = 's3', date = new Date() }) {
  const amzDate = date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const day = amzDate.slice(0, 8);
  const signedMap = { ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim().replace(/\s+/g, ' ')])), host: url.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
  const names = Object.keys(signedMap).sort();
  const canonicalHeaders = names.map((n) => `${n}:${signedMap[n]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [method, url.pathname, canonicalQuery(url), canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${day}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${secretAccessKey}`, day), region), service), 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  const authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope},SignedHeaders=${signedHeaders},Signature=${signature}`;
  return {
    signature,
    headers: { ...Object.fromEntries(Object.entries(headers)), 'x-amz-date': amzDate, 'x-amz-content-sha256': payloadHash, authorization },
  };
}

export function createS3Client({
  endpoint,
  bucket,
  accessKeyId,
  secretAccessKey,
  region = 'auto',
  fetchImpl = fetch,
  sleep = defaultSleep,
  retries = 4,
  baseMs = 500,
  timeoutMs = 60000,
  now = () => new Date(),
}) {
  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) throw new Error('S3 client needs endpoint, bucket, accessKeyId and secretAccessKey');
  const base = new URL(endpoint);
  const basePath = base.pathname.replace(/\/+$/, '');

  // Scrub anything that could be a credential before a message leaves this module.
  const scrub = (text) => String(text ?? '').split(secretAccessKey).join('[redacted]').split(accessKeyId).join('[redacted]');

  async function attempt(method, key, body, contentType) {
    const url = new URL(`${basePath}/${bucket}/${encodeKey(key)}`, base.origin);
    const payload = body === undefined ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(body);
    const signed = signRequest({ method, url, payloadHash: sha256Hex(payload), accessKeyId, secretAccessKey, region, date: now() });
    const headers = { ...signed.headers };
    if (contentType) headers['content-type'] = contentType;
    try {
      const res = await fetchImpl(url.href, { method, headers, body: method === 'PUT' ? payload : undefined, signal: AbortSignal.timeout(timeoutMs) });
      const data = Buffer.from(await res.arrayBuffer());
      return { status: res.status, data, contentType: res.headers.get('content-type') ?? undefined };
    } catch (error) {
      const timedOut = error?.name === 'TimeoutError' || error?.name === 'AbortError';
      return { status: 0, networkError: timedOut ? 'request timed out' : scrub(error?.cause?.code ?? error?.message ?? 'unknown') };
    }
  }

  async function send(method, key, { body, contentType, okStatuses = [200, 204], allow404 = false } = {}) {
    const res = await retry(() => attempt(method, key, body, contentType), {
      retries,
      baseMs,
      sleep,
      shouldRetry: (r) => r.status === 0 || r.status === 429 || r.status >= 500,
    });
    if (res.status === 0) throw new S3Error(`S3 ${method} ${key} failed: network error (${res.networkError})`);
    if (allow404 && res.status === 404) return null;
    if (!okStatuses.includes(res.status)) {
      const code = /<Code>([^<]{1,80})<\/Code>/.exec(res.data.toString('utf8', 0, 2000))?.[1];
      throw new S3Error(`S3 ${method} ${key} failed: HTTP ${res.status}${code ? ` ${scrub(code)}` : ''}`, { status: res.status, code });
    }
    return res;
  }

  return {
    async getObject(key) {
      const res = await send('GET', key, { okStatuses: [200], allow404: true });
      return res && { body: res.data, contentType: res.contentType };
    },
    async putObject(key, body, { contentType = 'application/octet-stream' } = {}) {
      await send('PUT', key, { body, contentType, okStatuses: [200] });
    },
    async deleteObject(key) {
      await send('DELETE', key, { okStatuses: [200, 204, 404] });
    },
  };
}
