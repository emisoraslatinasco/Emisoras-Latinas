// Shared by the Worker and the renderer so both sides agree on R2 object keys.
//
// Key layout (all keys are UTF-8, decoded paths):
//   html            home page
//   html/<path>     any other html route
//   rsc, rsc/<path> full React Server Components payload for the same routes
//   raw/<path>      route handlers and files: llms.txt, sitemap.xml, robots.txt,
//                   icon.jpg and sitemaps/<x> (sitemaps/<x>?page=N -> raw/sitemaps/<x>.pN)
//   meta/not-found.html  body served with a 404 for unknown html paths

export const NOT_FOUND_KEY = 'meta/not-found.html';
// Content type that marks an html key as a stored redirect; the body is the target path.
export const REDIRECT_CONTENT_TYPE = 'application/x-emisoras-redirect';

const RAW_EXACT = new Set(['sitemap.xml', 'llms.txt', 'robots.txt', 'icon.jpg']);
const MAX_PATH_BYTES = 900; // R2 keys are limited to 1024 bytes; leave room for prefixes.
const FORBIDDEN_ENCODED = /%2f|%5c/i;
const CONTROL_CHARS = /[\u0000-\u001f\u007f\\/]/;

/**
 * Parse a raw URL pathname (as in `new URL(...).pathname`).
 * Never throws: malformed, traversal and oversized inputs return { ok: false }.
 */
export function parseRequestPath(rawPathname) {
  if (typeof rawPathname !== 'string' || !rawPathname.startsWith('/')) return { ok: false };
  if (rawPathname === '/') return { ok: true, segments: [], trailingSlash: false };

  let parts = rawPathname.slice(1).split('/');
  let trailingSlash = false;
  if (parts[parts.length - 1] === '') {
    trailingSlash = true;
    parts = parts.slice(0, -1);
  }

  const segments = [];
  let bytes = 0;
  for (const part of parts) {
    if (part === '' || FORBIDDEN_ENCODED.test(part)) return { ok: false };
    let decoded;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return { ok: false };
    }
    if (decoded === '.' || decoded === '..' || decoded === '' || CONTROL_CHARS.test(decoded)) return { ok: false };
    bytes += new TextEncoder().encode(decoded).length + 1;
    if (bytes > MAX_PATH_BYTES) return { ok: false };
    segments.push(decoded);
  }
  return { ok: true, segments, trailingSlash };
}

/** 'raw' for stored files and sitemaps, 'html' for everything else. */
export function classify(segments) {
  if (segments.length === 1 && RAW_EXACT.has(segments[0])) return 'raw';
  if (segments.length === 2 && segments[0] === 'sitemaps') return 'raw';
  return 'html';
}

/**
 * Strict ?page=N reader for sitemap routes.
 * undefined: no page param. null: present but invalid. number: 1..999999.
 */
export function parsePageParam(search) {
  const params = new URLSearchParams(search);
  const all = params.getAll('page');
  if (all.length === 0) return undefined;
  if (all.length > 1) return null;
  return /^[1-9]\d{0,5}$/.test(all[0]) ? Number(all[0]) : null;
}

export function objectKey(kind, segments, page) {
  const path = segments.join('/');
  if (kind === 'raw') return `raw/${path}${page ? `.p${page}` : ''}`;
  return path ? `${kind}/${path}` : kind;
}

/** Re-encode decoded segments into a safe URL path (used for Location headers). */
export function canonicalPath(segments) {
  return segments.length ? `/${segments.map(encodeURIComponent).join('/')}` : '/';
}
