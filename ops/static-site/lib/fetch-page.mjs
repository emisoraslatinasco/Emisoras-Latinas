import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { retry } from './retry.mjs';
import { PageScanner } from './scanner.mjs';
import { normalizeLocation } from './urls.mjs';

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const CONTENT_TYPE = { html: /^text\/html/i, rsc: /^text\/x-component/i, raw: /./ };

async function attempt({ baseUrl, path: urlPath, variant, tmpDir, expectStatus, fetchImpl, timeoutMs }) {
  let res;
  try {
    const headers = variant === 'rsc' ? { rsc: '1' } : variant === 'html' ? { accept: 'text/html' } : {};
    res = await fetchImpl(new URL(urlPath, baseUrl), { redirect: 'manual', headers, signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    return { ok: false, status: 0, reason: `network error: ${error.cause?.code ?? error.message}` };
  }

  const status = res.status;
  const contentType = res.headers.get('content-type') ?? '';
  const discard = () => res.body?.cancel().catch(() => {});

  if (status >= 300 && status < 400) {
    discard();
    const raw = res.headers.get('location');
    return { ok: false, status, reason: `redirect ${status} to ${raw ?? '(no location)'}`, location: normalizeLocation(raw, baseUrl) };
  }
  if (status !== expectStatus) {
    discard();
    return { ok: false, status, reason: `HTTP ${status}` };
  }
  if (!CONTENT_TYPE[variant].test(contentType)) {
    discard();
    return { ok: false, status, reason: `unexpected content-type: ${contentType || 'none'}` };
  }
  if (!res.body) return { ok: false, status, reason: 'empty body' };

  const scanner = new PageScanner();
  const tmpFile = path.join(tmpDir, randomUUID());
  try {
    await pipeline(
      Readable.fromWeb(res.body),
      new Transform({
        transform(chunk, _enc, cb) {
          scanner.write(chunk);
          cb(null, chunk);
        },
      }),
      fs.createWriteStream(tmpFile),
    );
  } catch (error) {
    fs.rmSync(tmpFile, { force: true });
    return { ok: false, status: 0, reason: `stream error: ${error.cause?.code ?? error.message}` };
  }
  const scan = scanner.finish();
  if (scan.localhost) {
    fs.rmSync(tmpFile, { force: true });
    return { ok: false, status, localhostLeak: true, reason: 'absolute localhost URL found in output' };
  }
  return { ok: true, status, contentType, tmpFile, size: scan.size, sha256: scan.sha256, scan };
}

/**
 * Fetch one URL from the local Next server and stream it into tmpDir.
 * Only responses with the expected status (200 by default) and content type are
 * kept; redirects are reported, never followed. Never throws.
 */
export async function savePage({
  baseUrl,
  path: urlPath,
  variant,
  tmpDir,
  expectStatus = 200,
  retries = 3,
  baseMs = 500,
  sleep = defaultSleep,
  fetchImpl = fetch,
  timeoutMs = 90000,
}) {
  return retry(() => attempt({ baseUrl, path: urlPath, variant, tmpDir, expectStatus, fetchImpl, timeoutMs }), {
    retries,
    baseMs,
    sleep,
    // A redirect without a usable target is treated as transient (seen while Next revalidates a page).
    shouldRetry: (r) => !r.ok && (r.status === 0 || r.status >= 500 || (r.status >= 300 && r.status < 400 && !r.location)),
  });
}
