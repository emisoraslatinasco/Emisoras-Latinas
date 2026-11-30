// Preload for `next start` (NODE_OPTIONS=--import=<file URL of this module>).
//
// Wraps globalThis.fetch BEFORE Next patches it, and adds `_pub=$PUBLISH_TOKEN` to GET requests whose URL
// is under $PUBLISH_API_BASE. The edge caches API responses for 24 h and ignores nothing it has not seen:
// an unknown query parameter makes it fetch from the origin, so a daily render sees fresh data. Next
// patches fetch on top of this wrapper, so its data cache keys keep the original URL.
// Without both variables the module does nothing.

function trimBase(base) {
  return String(base).replace(/\/+$/, '');
}

function isUnder(url, base) {
  return url === base || url.startsWith(`${base}/`) || url.startsWith(`${base}?`);
}

function withToken(rawUrl, token) {
  const url = new URL(rawUrl);
  if (url.searchParams.has('_pub')) return null;
  url.searchParams.append('_pub', token);
  return url.href;
}

/** Returns a fetch that behaves like `original` except for GETs under `base`. */
export function createBustFetch(original, { base, token }) {
  const prefix = trimBase(base);
  return function bustFetch(input, init) {
    let rawUrl;
    let method;
    if (typeof Request !== 'undefined' && input instanceof Request) {
      rawUrl = input.url;
      method = init?.method ?? input.method;
    } else {
      rawUrl = input instanceof URL ? input.href : String(input);
      method = init?.method;
    }
    if (String(method ?? 'GET').toUpperCase() !== 'GET' || !isUnder(rawUrl, prefix)) return original(input, init);

    let busted;
    try {
      busted = withToken(rawUrl, token);
    } catch {
      return original(input, init); // not a parseable absolute URL: leave it to fetch to complain
    }
    if (busted === null) return original(input, init);
    if (typeof Request !== 'undefined' && input instanceof Request) return original(new Request(busted, input), init);
    return original(busted, init);
  };
}

/** Patches `target.fetch` when the environment asks for it. Returns whether it did. */
export function installBustFetch({ env = process.env, target = globalThis } = {}) {
  const base = env.PUBLISH_API_BASE;
  const token = env.PUBLISH_TOKEN;
  if (!base || !token || typeof target.fetch !== 'function') return false;
  target.fetch = createBustFetch(target.fetch.bind(target), { base, token });
  return true;
}

installBustFetch();
