// Board images in R2: stored, read, copied with a duplicated board and
// deleted with the board, against a stand-in for R2's S3 API.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

process.env.BLOB_READ_WRITE_TOKEN = '';
process.env.R2_ACCOUNT_ID = 'test-account';
process.env.R2_ACCESS_KEY_ID = 'test-key';
process.env.R2_SECRET_ACCESS_KEY = 'test-secret';
process.env.R2_BUCKET = 'canvaroom-images';

// The bucket, keyed by object key, and every signed request R2 received.
const bucket = new Map<string, Buffer>();
const seen: { method: string; signed: boolean }[] = [];
const base = 'https://test-account.r2.cloudflarestorage.com/canvaroom-images/';
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  assert.ok(request.url.startsWith(base), `unexpected request ${request.url}`);
  seen.push({
    method: request.method,
    signed: Boolean(request.headers.get('authorization')),
  });
  const url = new URL(request.url);
  const key = decodeURIComponent(url.pathname.slice(new URL(base).pathname.length));
  if (request.method === 'PUT') {
    bucket.set(key, Buffer.from(await request.arrayBuffer()));
    return new Response(null, { status: 200 });
  }
  if (request.method === 'DELETE') {
    bucket.delete(key);
    return new Response(null, { status: 204 });
  }
  if (url.searchParams.get('list-type') === '2') {
    const prefix = url.searchParams.get('prefix') ?? '';
    const keys = [...bucket.keys()].filter((name) => name.startsWith(prefix));
    return new Response(
      `<ListBucketResult>${keys.map((name) => `<Contents><Key>${name}</Key></Contents>`).join('')}<IsTruncated>false</IsTruncated></ListBucketResult>`,
    );
  }
  const body = bucket.get(key);
  return body
    ? new Response(new Uint8Array(body))
    : new Response('NoSuchKey', { status: 404 });
};

const images = await import('../src/images.js');
const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

describe('board images in R2', () => {
  test('an upload is stored in R2 and read back', async () => {
    assert.equal(images.uploadsPaused(), false);
    const src = await images.saveImage('board-a', png, 'image/png');
    const name = src.split('/').pop()!;
    assert.match(src, /^\/api\/boards\/board-a\/images\/[0-9a-f-]{36}\.png$/);
    assert.ok(bucket.has(`boards/board-a/${name}`));
    const image = await images.readImage('board-a', name);
    assert.equal(image?.contentType, 'image/png');
    assert.deepEqual(image?.body, png);
    assert.ok(seen.every((request) => request.signed));
  });

  test('a missing image reads as not found', async () => {
    assert.equal(
      await images.readImage('board-a', `${crypto.randomUUID()}.png`),
      undefined,
    );
  });

  test('a duplicated board gets its own copies, and deleting removes them', async () => {
    const src = await images.saveImage('board-b', png, 'image/png');
    const name = src.split('/').pop()!;
    const objects = await images.copyImages('board-b', 'board-c', [
      { id: 'o1', kind: 'image', x: 0, y: 0, color: '#000', strokeWidth: 1, src },
    ]);
    assert.equal(objects[0]!.src, `/api/boards/board-c/images/${name}`);
    assert.deepEqual(bucket.get(`boards/board-c/${name}`), png);

    await images.deleteImages('board-b');
    assert.equal(bucket.has(`boards/board-b/${name}`), false);
    // The copy is untouched.
    assert.deepEqual((await images.readImage('board-c', name))?.body, png);
  });
});
