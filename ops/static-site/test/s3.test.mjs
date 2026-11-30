import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createS3Client, signRequest, encodeKey, S3Error } from '../lib/s3.mjs';
import { startFakeS3 } from './fixtures/fake-s3.mjs';

const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE';
const AWS_SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
const EMPTY_SHA = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const sleep = async () => {};

test('signer reproduces the published AWS SigV4 "GET Object" example (Range header)', () => {
  const signed = signRequest({
    method: 'GET',
    url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
    headers: { range: 'bytes=0-9' },
    payloadHash: EMPTY_SHA,
    accessKeyId: AWS_KEY,
    secretAccessKey: AWS_SECRET,
    region: 'us-east-1',
    date: new Date('2013-05-24T00:00:00Z'),
  });
  assert.equal(signed.signature, 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  assert.equal(
    signed.headers.authorization,
    `AWS4-HMAC-SHA256 Credential=${AWS_KEY}/20130524/us-east-1/s3/aws4_request,SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41`,
  );
});

test('signer reproduces the published AWS SigV4 "PUT Object" example (encoded key, extra signed headers)', () => {
  const signed = signRequest({
    method: 'PUT',
    url: new URL('https://examplebucket.s3.amazonaws.com/test%24file.text'),
    headers: { date: 'Fri, 24 May 2013 00:00:00 GMT', 'x-amz-storage-class': 'REDUCED_REDUNDANCY' },
    payloadHash: createHash('sha256').update('Welcome to Amazon S3.').digest('hex'),
    accessKeyId: AWS_KEY,
    secretAccessKey: AWS_SECRET,
    region: 'us-east-1',
    date: new Date('2013-05-24T00:00:00Z'),
  });
  assert.equal(signed.signature, '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd');
});

test('keys are percent-encoded once per segment; unsafe keys are refused', () => {
  assert.equal(encodeKey('html/radio/gt/radio ñandú 100%'), 'html/radio/gt/radio%20%C3%B1and%C3%BA%20100%25');
  assert.equal(encodeKey("a+b(c)!*'~_-.z"), 'a%2Bb%28c%29%21%2A%27~_-.z');
  assert.equal(encodeKey('raw/sitemaps/gt.p1'), 'raw/sitemaps/gt.p1');
  for (const bad of ['', '/x', 'x/', 'a//b', 'a/./b', 'a/../b', '..']) assert.throws(() => encodeKey(bad), /invalid object key/, bad);
});

async function withServer(fn, options) {
  const srv = await startFakeS3(options?.server);
  const client = createS3Client({ endpoint: srv.endpoint, bucket: srv.bucket, accessKeyId: srv.accessKeyId, secretAccessKey: srv.secretAccessKey, sleep, ...options?.client });
  try {
    return await fn({ srv, client });
  } finally {
    srv.close();
  }
}

test('put, get and delete round trip with correct signatures for awkward keys', async () => {
  await withServer(async ({ srv, client }) => {
    const keys = ['html/radio/gt/radio ñandú 100%', "html/radio/gt/a+b(c)!*'~", 'raw/sitemaps/gt.p1', 'html', 'state/manifest.jsonl.gz', 'html/radio/gt/%E2%82%AC'];
    for (const key of keys) await client.putObject(key, Buffer.from(`body of ${key}`), { contentType: 'text/html; charset=utf-8' });
    assert.deepEqual(srv.authFailures, []);
    assert.deepEqual([...srv.objects.keys()].sort(), [...keys].sort());
    assert.equal(srv.objects.get('raw/sitemaps/gt.p1').contentType, 'text/html; charset=utf-8');
    const got = await client.getObject('html/radio/gt/radio ñandú 100%');
    assert.equal(got.body.toString(), 'body of html/radio/gt/radio ñandú 100%');
    assert.equal(got.contentType, 'text/html; charset=utf-8');
    await client.deleteObject('raw/sitemaps/gt.p1');
    assert.equal(srv.objects.has('raw/sitemaps/gt.p1'), false);
    await client.deleteObject('raw/sitemaps/gt.p1'); // deleting a missing object is fine
    assert.deepEqual(srv.authFailures, []);
  });
});

test('string bodies are hashed and stored; the declared payload hash is never UNSIGNED-PAYLOAD', async () => {
  await withServer(async ({ srv, client }) => {
    await client.putObject('meta/not-found.html', 'plain string', { contentType: 'text/html' });
    assert.equal(srv.objects.get('meta/not-found.html').body.toString(), 'plain string');
    assert.deepEqual(srv.authFailures, []);
  });
});

test('getObject returns null for a missing key', async () => {
  await withServer(async ({ client }) => {
    assert.equal(await client.getObject('state/manifest.jsonl.gz'), null);
  });
});

test('429 and 5xx are retried with backoff, then succeed', async () => {
  const sleeps = [];
  await withServer(
    async ({ srv, client }) => {
      await client.putObject('html/x', 'v', { contentType: 'text/html' });
      assert.equal(srv.objects.get('html/x').body.toString(), 'v');
      assert.deepEqual(srv.log.map((e) => e.status), [429, 503, 200]);
      assert.equal(sleeps.length, 2);
      assert.ok(sleeps[1] > sleeps[0]);
    },
    { server: { intercept: ({ method, attempt }) => (method === 'PUT' ? [429, 503][attempt - 1] : undefined) }, client: { sleep: async (ms) => sleeps.push(ms) } },
  );
});

test('a persistent 5xx gives up after the retries with an S3Error', async () => {
  await withServer(
    async ({ srv, client }) => {
      await assert.rejects(
        () => client.putObject('html/x', 'v', { contentType: 'text/html' }),
        (error) => error instanceof S3Error && error.status === 503 && /PUT html\/x/.test(error.message),
      );
      assert.equal(srv.log.length, 3);
    },
    { server: { intercept: () => 503 }, client: { retries: 2 } },
  );
});

test('4xx other than 429 is not retried and never leaks credentials or signed headers', async () => {
  const srv = await startFakeS3();
  const client = createS3Client({ endpoint: srv.endpoint, bucket: srv.bucket, accessKeyId: srv.accessKeyId, secretAccessKey: 'wrong-secret-value-123456', sleep });
  try {
    await assert.rejects(
      () => client.putObject('html/x', 'v', { contentType: 'text/html' }),
      (error) => {
        const text = `${error.message} ${error.stack}`;
        assert.equal(error.status, 403);
        assert.match(error.message, /SignatureDoesNotMatch/);
        for (const secret of [srv.accessKeyId, 'wrong-secret-value-123456', srv.secretAccessKey, 'Signature=', 'AWS4-HMAC-SHA256', 'x-amz-content-sha256']) {
          assert.equal(text.includes(secret), false, `leaked ${secret}`);
        }
        return true;
      },
    );
    assert.equal(srv.authFailures.length, 1);
  } finally {
    srv.close();
  }
});

test('network errors are retried and finally reported without the endpoint credentials', async () => {
  const srv = await startFakeS3();
  const endpoint = srv.endpoint;
  srv.close(); // nothing listens any more
  const sleeps = [];
  const client = createS3Client({ endpoint, bucket: srv.bucket, accessKeyId: srv.accessKeyId, secretAccessKey: srv.secretAccessKey, retries: 2, sleep: async (ms) => sleeps.push(ms) });
  await assert.rejects(
    () => client.getObject('html/x'),
    (error) => error instanceof S3Error && /network/i.test(error.message) && !error.message.includes(srv.secretAccessKey),
  );
  assert.equal(sleeps.length, 2);
});

test('a request that never answers is aborted by the timeout', async () => {
  await withServer(
    async ({ client }) => {
      const started = Date.now();
      await assert.rejects(() => client.getObject('html/x'), /timed out|timeout|aborted/i);
      assert.ok(Date.now() - started < 3000);
    },
    { server: { intercept: () => 'hang' }, client: { timeoutMs: 100, retries: 1 } },
  );
});
