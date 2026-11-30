import test from 'node:test';
import assert from 'node:assert/strict';
import { parseArgs, UsageError } from '../lib/args.mjs';

test('defaults', () => {
  const o = parseArgs([], {});
  assert.equal(o.concurrency, 4);
  assert.equal(o.country, null);
  assert.equal(o.limit, null);
  assert.equal(o.incremental, false);
  assert.equal(o.sitemapIndexes, false);
  assert.equal(o.out, 'dist');
  assert.equal(o.api, 'https://api.emisoraslatinas.online/api');
});

test('parses valued flags in both forms', () => {
  const o = parseArgs(['--country=GT,co', '--concurrency', '2', '--limit=40', '--incremental', '--sitemap-indexes', '--out=build/x'], { NEXT_PUBLIC_API_URL: 'https://x.test/api' });
  assert.deepEqual(o.country, ['gt', 'co']);
  assert.equal(o.concurrency, 2);
  assert.equal(o.limit, 40);
  assert.equal(o.incremental, true);
  assert.equal(o.sitemapIndexes, true);
  assert.equal(o.out, 'build/x');
  assert.equal(o.api, 'https://x.test/api');
});

test('rejects bad input with UsageError', () => {
  for (const argv of [['--nope'], ['--limit=0'], ['--limit=abc'], ['--country=gtt'], ['--concurrency=99'], ['stray'], ['--incremental=1']]) {
    assert.throws(() => parseArgs(argv, {}), UsageError, argv.join(' '));
  }
});
