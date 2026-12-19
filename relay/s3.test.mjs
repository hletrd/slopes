import assert from 'node:assert/strict';
import { test } from 'node:test';
import { S3Bucket, signRequest } from './s3.mjs';
import { S3Backend, TimelapseStore } from './timelapse.mjs';

// The examples in https://docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html
const credentials = { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' };
const now = new Date('2013-05-24T00:00:00Z');
const signature = headers => /Signature=([0-9a-f]+)/.exec(headers.authorization)[1];

test('requests are signed as in the AWS SigV4 examples', () => {
  const getObject = signRequest({ method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt',
    headers: { Range: 'bytes=0-9' }, region: 'us-east-1', credentials, now });
  assert.equal(signature(getObject), 'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  assert.match(getObject.authorization, /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date,/);
  assert.equal(getObject['x-amz-date'], '20130524T000000Z');
  assert.equal(getObject.host, undefined);

  const listObjects = signRequest({ method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/',
    query: { 'max-keys': '2', prefix: 'J' }, region: 'us-east-1', credentials, now });
  assert.equal(signature(listObjects), '34b48302e7b5fa45bde8084f4b7868a86f0a534bc59db6670ed5711ef69dc6f7');
});

function fakeS3() {
  const objects = new Map();
  const calls = [];
  const fetchImpl = async (url, { method, headers, body }) => {
    const { pathname, searchParams } = new URL(url);
    calls.push({ method, pathname, search: searchParams.toString(), headers });
    const key = decodeURIComponent(pathname.slice(1));
    if (method === 'PUT') { objects.set(key, { body, type: headers['content-type'], cache: headers['cache-control'] }); return new Response(''); }
    if (method === 'POST' && searchParams.has('delete')) {
      for (const match of body.matchAll(/<Key>(.*?)<\/Key>/g)) objects.delete(match[1]);
      return new Response('<DeleteResult></DeleteResult>');
    }
    if (method === 'GET' && searchParams.get('list-type') === '2') {
      const prefix = searchParams.get('prefix') || '';
      const keys = [...objects.keys()].filter(name => name.startsWith(prefix)).sort();
      const start = Number(searchParams.get('continuation-token') || 0);
      const page = keys.slice(start, start + 2);   // Tiny pages, so continuation is exercised.
      const more = start + 2 < keys.length;
      return new Response(`<ListBucketResult>${page.map(name => `<Contents><Key>${name}</Key><Size>${objects.get(name).body.length}</Size></Contents>`).join('')}`
        + `<IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${start + 2}</NextContinuationToken>` : ''}</ListBucketResult>`);
    }
    return new Response('<Error><Code>NotImplemented</Code></Error>', { status: 501 });
  };
  return { objects, calls, bucket: new S3Bucket({ bucket: 'b', region: 'ap-northeast-2', credentials, fetchImpl, retries: 0 }) };
}

test('the bucket puts, lists across pages and deletes in batches', async () => {
  const { objects, calls, bucket } = fakeS3();
  for (const name of ['a/1', 'a/2', 'a/3', 'b/1']) await bucket.put(name, 'xy', { contentType: 'text/plain', cacheControl: 'no-cache' });
  assert.equal(calls[0].pathname, '/a/1');
  assert.equal(calls[0].headers['content-type'], 'text/plain');
  assert.match(calls[0].headers.authorization, /^AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE\/\d{8}\/ap-northeast-2\/s3\/aws4_request/);
  const listed = [];
  for await (const object of bucket.list('a/')) listed.push(object);
  assert.deepEqual(listed, [{ key: 'a/1', size: 2 }, { key: 'a/2', size: 2 }, { key: 'a/3', size: 2 }]);
  await bucket.deleteMany(['a/1', 'a/3']);
  assert.deepEqual([...objects.keys()].sort(), ['a/2', 'b/1']);
  assert.ok(calls.at(-1).headers['content-md5']);
});

test('the bucket gives up at once on client errors and retries server errors', async () => {
  let attempts = 0;
  const failing = status => new S3Bucket({ bucket: 'b', region: 'r', credentials, retries: 2,
    fetchImpl: async () => { attempts++; return new Response('<Error><Code>X</Code></Error>', { status }); } });
  await assert.rejects(failing(403).put('k', 'v'), /403 X/);
  assert.equal(attempts, 1);
  attempts = 0;
  const bucket = failing(503);
  await assert.rejects(bucket.put('k', 'v'), /503 X/);
  assert.equal(attempts, 3);
});

test('the timelapse store keeps frames and indexes in S3 and reloads them from a listing', async () => {
  const { objects, bucket } = fakeS3();
  const store = new TimelapseStore({ backend: new S3Backend(bucket), keepDays: 2 });
  const camera = { key: 'konjiam/0a1b2c3d', name: 'Cam' };
  const day1 = Date.UTC(2026, 11, 17, 1, 0);   // 10:00 KST
  await store.save(camera, day1, Buffer.from('jpeg1'));
  await store.save(camera, day1 + 600000, Buffer.from('jpeg2'));
  await store.publish(day1);
  const frame = objects.get('timelapse/konjiam/0a1b2c3d/20261217/1000.jpg');
  assert.equal(frame.type, 'image/jpeg');
  assert.equal(frame.cache, 'public, max-age=604800, immutable');
  const index = objects.get('timelapse/konjiam/0a1b2c3d/index.json');
  assert.equal(index.cache, 'public, max-age=60, must-revalidate');
  assert.deepEqual(JSON.parse(index.body).frames, ['20261217/1000', '20261217/1010']);
  assert.equal(JSON.parse(objects.get('timelapse/index.json').body).cameras['konjiam/0a1b2c3d'].frames, 2);

  const again = new TimelapseStore({ backend: new S3Backend(bucket), keepDays: 2 });
  await again.load();
  assert.deepEqual(again.frames('konjiam/0a1b2c3d'), ['20261217/1000', '20261217/1010']);
  assert.equal(again.bytes, 10);

  const day3 = day1 + 2 * 24 * 3600 * 1000;
  await again.save(camera, day3, Buffer.from('jpeg3'));
  await again.enforce(day3);
  await again.publish(day3);
  assert.ok(!objects.has('timelapse/konjiam/0a1b2c3d/20261217/1000.jpg'));
  assert.deepEqual(JSON.parse(objects.get('timelapse/konjiam/0a1b2c3d/index.json').body).frames, ['20261219/1000']);
});
