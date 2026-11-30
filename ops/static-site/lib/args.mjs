export class UsageError extends Error {}

function positiveInt(name, value) {
  if (!/^[1-9]\d*$/.test(value ?? '')) throw new UsageError(`--${name} needs a positive integer, got "${value ?? ''}"`);
  return Number(value);
}

/** Parse `--flag`, `--flag=value` and `--flag value` style arguments. */
export function parseArgs(argv, env = process.env) {
  const opts = {
    country: null,
    concurrency: 4,
    limit: null,
    incremental: false,
    fresh: false,
    out: 'dist',
    nextDir: '.next',
    api: env.NEXT_PUBLIC_API_URL || 'https://api.emisoraslatinas.online/api',
    baseUrl: null,
    skipAssets: false,
    sitemapIndexes: false,
    bucket: 'emisoras-web',
  };
  const valued = new Set(['country', 'concurrency', 'limit', 'out', 'next-dir', 'api', 'base-url', 'bucket']);
  const flags = new Set(['incremental', 'fresh', 'skip-assets', 'sitemap-indexes']);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new UsageError(`unexpected argument "${arg}"`);
    let [name, value] = arg.slice(2).split(/=(.*)/s, 2);
    if (flags.has(name)) {
      if (value !== undefined) throw new UsageError(`--${name} does not take a value`);
      opts[name.replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = true;
      continue;
    }
    if (!valued.has(name)) throw new UsageError(`unknown option --${name}`);
    if (value === undefined) value = argv[++i];
    switch (name) {
      case 'country': {
        const list = (value ?? '').toLowerCase().split(',').filter(Boolean);
        if (!list.length || list.some((c) => !/^[a-z]{2}$/.test(c))) throw new UsageError(`--country needs two-letter codes, got "${value ?? ''}"`);
        opts.country = [...new Set(list)];
        break;
      }
      case 'concurrency':
        opts.concurrency = positiveInt(name, value);
        if (opts.concurrency > 16) throw new UsageError('--concurrency above 16 would hammer the free backend');
        break;
      case 'limit':
        opts.limit = positiveInt(name, value);
        break;
      case 'next-dir':
        opts.nextDir = value;
        break;
      case 'base-url':
        opts.baseUrl = value.replace(/\/+$/, '');
        break;
      default:
        opts[name] = value;
    }
  }
  return opts;
}
