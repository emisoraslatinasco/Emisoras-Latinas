import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseRequestPath,
  classify,
  objectKey,
  parsePageParam,
  canonicalPath,
  NOT_FOUND_KEY,
} from '../lib/paths.mjs';

test('root path has no segments', () => {
  assert.deepEqual(parseRequestPath('/'), { ok: true, segments: [], trailingSlash: false });
});

test('plain path is split and flags the trailing slash', () => {
  assert.deepEqual(parseRequestPath('/radio/gt'), { ok: true, segments: ['radio', 'gt'], trailingSlash: false });
  assert.deepEqual(parseRequestPath('/radio/gt/'), { ok: true, segments: ['radio', 'gt'], trailingSlash: true });
});

test('percent-encoded unicode is decoded once', () => {
  const p = parseRequestPath('/radio/co/%C3%B1and%C3%BA');
  assert.equal(p.ok, true);
  assert.deepEqual(p.segments, ['radio', 'co', 'ñandú']);
});

test('malicious or malformed paths are rejected, never thrown', () => {
  const bad = [
    '/radio/%2e%2e/etc',
    '/radio/../etc',
    '/radio/%2E%2E',
    '/radio/a%2Fb',
    '/radio/a%2fb',
    '/radio/a%5Cb',
    '/radio/a%5cb',
    '/radio/%E0%A4%A',
    '/radio/%',
    '/radio/%zz',
    '/radio/a%00b',
    '/radio/a%0Ab',
    '/radio//gt',
    '//radio',
    '/radio/./gt',
    '/radio/a\\b',
    '/' + 'a'.repeat(1100),
    'radio/gt',
    '',
  ];
  for (const raw of bad) {
    assert.doesNotThrow(() => parseRequestPath(raw), raw);
    assert.equal(parseRequestPath(raw).ok, false, raw);
  }
});

test('classify separates raw files from html routes', () => {
  assert.equal(classify([]), 'html');
  assert.equal(classify(['radio', 'gt']), 'html');
  assert.equal(classify(['radio', 'co', 'radio-89.7']), 'html');
  for (const f of ['sitemap.xml', 'llms.txt', 'robots.txt', 'icon.jpg']) assert.equal(classify([f]), 'raw', f);
  assert.equal(classify(['sitemaps', 'co']), 'raw');
  assert.equal(classify(['sitemaps', 'co-index']), 'raw');
  assert.equal(classify(['sitemaps']), 'html');
});

test('object keys keep html, rsc and raw namespaces apart', () => {
  assert.equal(objectKey('html', []), 'html');
  assert.equal(objectKey('rsc', []), 'rsc');
  assert.equal(objectKey('html', ['radio', 'gt']), 'html/radio/gt');
  assert.equal(objectKey('rsc', ['radio', 'gt']), 'rsc/radio/gt');
  assert.equal(objectKey('raw', ['llms.txt']), 'raw/llms.txt');
  assert.equal(objectKey('raw', ['sitemaps', 'co']), 'raw/sitemaps/co');
  assert.equal(objectKey('raw', ['sitemaps', 'co'], 2), 'raw/sitemaps/co.p2');
  assert.equal(NOT_FOUND_KEY, 'meta/not-found.html');
});

test('sitemap page param is strict', () => {
  assert.equal(parsePageParam(''), undefined);
  assert.equal(parsePageParam('?x=1'), undefined);
  assert.equal(parsePageParam('?page=3'), 3);
  assert.equal(parsePageParam('?page=1'), 1);
  for (const s of ['?page=0', '?page=-1', '?page=abc', '?page=1.5', '?page=', '?page=9999999', '?page=01', '?page=2&page=3']) {
    assert.equal(parsePageParam(s), null, s);
  }
});

test('canonicalPath re-encodes segments', () => {
  assert.equal(canonicalPath(['radio', 'co', 'ñandú']), '/radio/co/%C3%B1and%C3%BA');
  assert.equal(canonicalPath([]), '/');
});
