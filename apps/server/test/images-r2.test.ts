// Board images in R2: stored, read, copied with a duplicated board and
// deleted with the board, against a stand-in for R2's S3 API.
import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';

process.env.BLOB_READ_WRITE_TOKEN = '';
process.env.R2_ACCOUNT_ID = 'test-account';
process.env.R2_ACCESS_KEY_ID = 'test-key';
process.env.R2_SECRET_ACCESS_KEY = 'test-secret';
process.env.R2_BUCKET = 'canvaroom-images';

// The bucket, keyed by object key, and every signed request R2 received.
const bucket = new Map<string, Buffer>();
const seen: { method: string; signed: boolean }[] = [];
const base = 'https://test-account.r2.cloudflarestorage.com/canvaroom-images/';
// Lists come back two keys a page, so paging is exercised.
const PAGE = 2;
// The next request with this method gets this status instead.
let fail: { method: string; status: number } | undefined;
globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  assert.ok(request.url.startsWith(base), `unexpected request ${request.url}`);
  seen.push({
    method: request.method,
    signed: Boolean(request.headers.get('authorization')),
  });
  if (fail?.method === request.method) {
    const { status } = fail;
    fail = undefined;
    return new Response('error', { status });
  }
  const url = new URL(request.url);
  const key = decodeURIComponent(
    url.pathname.slice(new URL(base).pathname.length),
  );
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
    const start = Number(url.searchParams.get('continuation-token') ?? 0);
    const page = keys.slice(start, start + PAGE);
    const more = start + PAGE < keys.length;
    return new Response(
      `<ListBucketResult>${page.map((name) => `<Contents><Key>${name}</Key></Contents>`).join('')}<IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${start + PAGE}</NextContinuationToken>` : ''}</ListBucketResult>`,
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
      {
        id: 'o1',
        kind: 'image',
        x: 0,
        y: 0,
        color: '#000',
        strokeWidth: 1,
        src,
      },
    ]);
    assert.equal(objects[0]!.src, `/api/boards/board-c/images/${name}`);
    assert.deepEqual(bucket.get(`boards/board-c/${name}`), png);

    await images.deleteImages('board-b');
    assert.equal(bucket.has(`boards/board-b/${name}`), false);
    // The copy is untouched.
    assert.deepEqual((await images.readImage('board-c', name))?.body, png);
  });
});

afterEach(() => {
  fail = undefined;
});

const jpeg = Buffer.from('ffd8ffe000104a464946', 'hex');
const webp = Buffer.concat([
  Buffer.from('RIFF'),
  Buffer.alloc(4),
  Buffer.from('WEBPVP8 '),
]);
const image = (id: string, src?: string) => ({
  id,
  kind: 'image' as const,
  x: 0,
  y: 0,
  color: '#000',
  strokeWidth: 1,
  ...(src ? { src } : {}),
});

describe('image types', () => {
  test('the type comes from the bytes, not the declared type', () => {
    assert.equal(images.sniffImage(png), 'image/png');
    assert.equal(images.sniffImage(jpeg), 'image/jpeg');
    assert.equal(images.sniffImage(webp), 'image/webp');
  });

  test('other or truncated files are not images', () => {
    assert.equal(images.sniffImage(Buffer.alloc(0)), undefined);
    assert.equal(images.sniffImage(png.subarray(0, 7)), undefined);
    assert.equal(images.sniffImage(Buffer.from('GIF89a')), undefined);
    assert.equal(images.sniffImage(Buffer.from('<svg></svg>')), undefined);
    // A RIFF file that is not WebP, such as a WAV.
    const wav = Buffer.concat([
      Buffer.from('RIFF'),
      Buffer.alloc(4),
      Buffer.from('WAVE'),
    ]);
    assert.equal(images.sniffImage(wav), undefined);
  });

  test('JPEG and WebP uploads keep their extension and content type', async () => {
    for (const [bytes, type, ext] of [
      [jpeg, 'image/jpeg', 'jpg'],
      [webp, 'image/webp', 'webp'],
    ] as const) {
      const src = await images.saveImage('board-types', bytes, type);
      const name = src.split('/').pop()!;
      assert.ok(name.endsWith(`.${ext}`));
      const read = await images.readImage('board-types', name);
      assert.equal(read?.contentType, type);
      assert.deepEqual(read?.body, bytes);
    }
  });
});

describe('image names', () => {
  test('names that are not uploaded images are refused without asking R2', async () => {
    const before = seen.length;
    const uuid = crypto.randomUUID();
    for (const name of [
      '../board-a/x.png',
      `${uuid}.gif`,
      `${uuid}.png/../../secret`,
      `${uuid.toUpperCase()}.png`,
      `${uuid}.PNG`,
      `${uuid}.png.exe`,
      '',
    ])
      assert.equal(await images.readImage('board-a', name), undefined, name);
    assert.equal(seen.length, before);
  });

  test('only this board’s image paths count as its uploads', () => {
    const a = `${crypto.randomUUID()}.png`;
    const b = `${crypto.randomUUID()}.jpg`;
    const names = images.uploadedImages('board-x', [
      image('1', images.imageSrc('board-x', a)),
      image('2', images.imageSrc('board-x', a)),
      image('3', images.imageSrc('board-x', b)),
      image('4', images.imageSrc('board-y', `${crypto.randomUUID()}.png`)),
      image('5', `https://example.com/api/boards/board-x/images/${a}`),
      image('6', `${images.imageSrc('board-x', a)}?download=1`),
      image('7', `/api/boards/board-x/images/../${a}`),
      image('8'),
    ]);
    assert.deepEqual([...names].sort(), [a, b].sort());
  });
});

describe('duplicating boards', () => {
  test('a board without uploaded images is copied without touching R2', async () => {
    const before = seen.length;
    const external = image('e', 'https://example.com/cat.png');
    const objects = [external, image('n')];
    assert.deepEqual(
      await images.copyImages('board-p', 'board-q', objects),
      objects,
    );
    assert.equal(seen.length, before);
  });

  test('images from other boards keep pointing at those boards', async () => {
    const own = await images.saveImage('board-r', png, 'image/png');
    const other = await images.saveImage('board-s', png, 'image/png');
    const [ownCopy, otherCopy] = await images.copyImages('board-r', 'board-t', [
      image('1', own),
      image('2', other),
    ]);
    assert.equal(ownCopy!.src, own.replace('board-r', 'board-t'));
    assert.equal(otherCopy!.src, other);
    const otherName = other.split('/').pop()!;
    assert.equal(bucket.has(`boards/board-t/${otherName}`), false);
  });

  test('an image missing from storage does not stop the duplicate', async () => {
    const name = `${crypto.randomUUID()}.png`;
    const [object] = await images.copyImages('board-u', 'board-v', [
      image('1', images.imageSrc('board-u', name)),
    ]);
    assert.equal(object!.src, images.imageSrc('board-v', name));
    assert.equal(bucket.has(`boards/board-v/${name}`), false);
  });
});

describe('deleting a board’s images', () => {
  test('every page of a large board is deleted, and only that board', async () => {
    for (let i = 0; i < 5; i++)
      await images.saveImage('board-d', png, 'image/png');
    // Shares the prefix "board-d" but is a different board.
    const neighbour = await images.saveImage('board-d2', png, 'image/png');
    await images.deleteImages('board-d');
    assert.deepEqual(
      [...bucket.keys()].filter((key) => key.startsWith('boards/board-d/')),
      [],
    );
    assert.ok(bucket.has(`boards/board-d2/${neighbour.split('/').pop()}`));
  });

  test('a board with no images deletes cleanly', async () => {
    await images.deleteImages('board-empty');
  });

  test('an image R2 already lost is not an error', async () => {
    await images.saveImage('board-gone', png, 'image/png');
    fail = { method: 'DELETE', status: 404 };
    await images.deleteImages('board-gone');
  });
});

// Server errors are retried by the S3 client, so failures R2 gives up on are
// shown with refusals such as 403 (for example, a revoked key).
describe('R2 failures', () => {
  test('a passing server error is retried and the upload succeeds', async () => {
    fail = { method: 'PUT', status: 503 };
    const src = await images.saveImage('board-retry', png, 'image/png');
    assert.ok(bucket.has(`boards/board-retry/${src.split('/').pop()}`));
  });

  test('a refused upload is reported, not turned into a broken image', async () => {
    fail = { method: 'PUT', status: 403 };
    const before = bucket.size;
    await assert.rejects(
      images.saveImage('board-f', png, 'image/png'),
      /R2 did not store boards\/board-f\/.+ \(403\)/,
    );
    assert.equal(bucket.size, before);
  });

  test('a refused read is reported, not shown as a missing image', async () => {
    fail = { method: 'GET', status: 403 };
    await assert.rejects(
      images.readImage('board-f', `${crypto.randomUUID()}.png`),
      /R2 did not return .+ \(403\)/,
    );
  });

  test('a refused list stops the delete', async () => {
    fail = { method: 'GET', status: 403 };
    await assert.rejects(
      images.deleteImages('board-f'),
      /R2 did not list boards\/board-f\/ \(403\)/,
    );
  });

  test('a refused delete is reported', async () => {
    await images.saveImage('board-h', png, 'image/png');
    fail = { method: 'DELETE', status: 403 };
    await assert.rejects(
      images.deleteImages('board-h'),
      /R2 did not delete .+ \(403\)/,
    );
  });
});
