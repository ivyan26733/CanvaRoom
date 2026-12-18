import { mkdir, readFile, rm, writeFile, cp } from 'node:fs/promises';
import { resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { copy, del, get, list, put } from '@vercel/blob';
import { AwsClient } from 'aws4fetch';
import { config } from './config.js';
import type { BoardObject } from './models.js';

/**
 * Board images live in a private Cloudflare R2 bucket under
 * `boards/{boardId}/`. Images uploaded before R2 stay in the private Vercel
 * Blob store, under the same names, and are read from there when R2 does not
 * have them; nothing is moved or deleted from Blob. Boards refer to images by
 * an app path, `/api/boards/{boardId}/images/{name}`, which only the board's
 * members can open, so where the bytes live never shows on a board. Without
 * either store (local development) they are written to `data/images`.
 */

const TYPES = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
} as const;
export type ImageType = keyof typeof TYPES;

const CONTENT_TYPES: Record<string, ImageType> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  webp: 'image/webp',
};

export const MAX_IMAGE_BYTES = 1_500_000;
export const IMAGE_NAME = /^[0-9a-f-]{36}\.(?:png|jpg|webp)$/;
const PATH =
  /^\/api\/boards\/([A-Za-z0-9_-]{1,64})\/images\/([0-9a-f-]{36}\.(?:png|jpg|webp))$/;

/**
 * Vercel Blob's free monthly allowance of writes (put, copy, list, delete)
 * ran out in December 2026, used up by another site on the same account.
 * Until it resets, nothing writes to Blob; reading images keeps working.
 * With R2 set up, uploads go there and nothing pauses.
 */
const WRITES_PAUSED_UNTIL = Date.parse('2027-01-01T08:00:00Z');
const blobWritesPaused = () =>
  config.blobEnabled && Date.now() < WRITES_PAUSED_UNTIL;
export const uploadsPaused = () => !config.r2 && blobWritesPaused();
export const UPLOADS_PAUSED_MESSAGE =
  'Adding new images is paused until 1 January for maintenance. Images already on your boards still show.';

const localRoot = resolve(process.cwd(), 'data/images');
const blobPath = (boardId: string, name: string) => `boards/${boardId}/${name}`;
export const imageSrc = (boardId: string, name: string) =>
  `/api/boards/${boardId}/images/${name}`;

/** The image type from its first bytes, so the declared type is not trusted. */
export function sniffImage(bytes: Buffer): ImageType | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')))
    return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return 'image/jpeg';
  if (
    bytes.subarray(0, 4).toString('latin1') === 'RIFF' &&
    bytes.subarray(8, 12).toString('latin1') === 'WEBP'
  )
    return 'image/webp';
}

function storageAvailable() {
  if (config.r2 || config.blobEnabled || !process.env.VERCEL) return;
  throw new Error('Image storage is not configured.');
}

// ---- Cloudflare R2, through its S3-compatible API ----

let r2Client: AwsClient | undefined;
function r2(key: string, init: RequestInit = {}, query = '') {
  const r2 = config.r2!;
  r2Client ??= new AwsClient({
    accessKeyId: r2.accessKeyId,
    secretAccessKey: r2.secretAccessKey,
    service: 's3',
    region: 'auto',
  });
  const path = key.split('/').map(encodeURIComponent).join('/');
  return r2Client.fetch(`${r2.endpoint}/${path}${query}`, {
    ...init,
    signal: AbortSignal.timeout(15_000),
  });
}

async function r2Put(key: string, bytes: Buffer, type: ImageType) {
  const response = await r2(key, {
    method: 'PUT',
    body: new Uint8Array(bytes),
    headers: { 'Content-Type': type },
  });
  if (!response.ok)
    throw new Error(`R2 did not store ${key} (${response.status})`);
}

async function r2Get(key: string) {
  const response = await r2(key);
  if (response.status === 404) return;
  if (!response.ok)
    throw new Error(`R2 did not return ${key} (${response.status})`);
  return Buffer.from(await response.arrayBuffer());
}

/** Every key under `prefix`, a page of up to 1,000 at a time. */
async function r2Keys(prefix: string) {
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const query = new URLSearchParams({ 'list-type': '2', prefix });
    if (token) query.set('continuation-token', token);
    const response = await r2('', {}, `?${query}`);
    if (!response.ok)
      throw new Error(`R2 did not list ${prefix} (${response.status})`);
    const xml = await response.text();
    for (const [, key] of xml.matchAll(/<Key>([^<]+)<\/Key>/g))
      keys.push(key!.replace(/&amp;/g, '&'));
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
      ? /<NextContinuationToken>([^<]+)</.exec(xml)?.[1]
      : undefined;
  } while (token);
  return keys;
}

async function blobGet(boardId: string, name: string) {
  const result = await get(blobPath(boardId, name), { access: 'private' });
  if (!result || result.statusCode !== 200) return;
  return Buffer.from(await new Response(result.stream).arrayBuffer());
}

export async function saveImage(
  boardId: string,
  bytes: Buffer,
  type: ImageType,
) {
  storageAvailable();
  const name = `${randomUUID()}.${TYPES[type]}`;
  if (config.r2) await r2Put(blobPath(boardId, name), bytes, type);
  else if (config.blobEnabled)
    await put(blobPath(boardId, name), bytes, {
      access: 'private',
      contentType: type,
      addRandomSuffix: false,
    });
  else {
    await mkdir(resolve(localRoot, boardId), { recursive: true });
    await writeFile(resolve(localRoot, boardId, name), bytes);
  }
  return imageSrc(boardId, name);
}

export async function readImage(boardId: string, name: string) {
  if (!IMAGE_NAME.test(name)) return;
  const contentType = CONTENT_TYPES[name.split('.').pop()!]!;
  if (config.r2 || config.blobEnabled) {
    // New images are in R2; ones uploaded before it are still in Blob.
    const body =
      (config.r2 ? await r2Get(blobPath(boardId, name)) : undefined) ??
      (config.blobEnabled ? await blobGet(boardId, name) : undefined);
    return body && { contentType, body };
  }
  try {
    return {
      contentType,
      body: await readFile(resolve(localRoot, boardId, name)),
    };
  } catch {
    return;
  }
}

/**
 * Copies one older image from Blob into R2, leaving the Blob copy in place.
 * Used once by scripts/copy-images-to-r2.ts; safe to run again.
 */
export async function copyBlobImageToR2(boardId: string, name: string) {
  if (!config.r2 || !config.blobEnabled || !IMAGE_NAME.test(name))
    return 'skipped';
  if (await r2Get(blobPath(boardId, name))) return 'already in R2';
  const body = await blobGet(boardId, name);
  if (!body) return 'not in Blob';
  await r2Put(
    blobPath(boardId, name),
    body,
    CONTENT_TYPES[name.split('.').pop()!]!,
  );
  return 'copied';
}

/**
 * Gives a duplicated board its own copies of the source board's images, so
 * deleting either board leaves the other intact.
 */
/** The names of the images uploaded to this board that its objects show. */
export function uploadedImages(boardId: string, objects: BoardObject[]) {
  const names = new Set<string>();
  for (const object of objects) {
    const match = object.src && PATH.exec(object.src);
    if (match?.[1] === boardId) names.add(match[2]!);
  }
  return names;
}

export async function copyImages(
  fromBoard: string,
  toBoard: string,
  objects: BoardObject[],
) {
  const names = uploadedImages(fromBoard, objects);
  if (names.size) {
    storageAvailable();
    if (config.r2)
      // The copy goes to R2 wherever the original lives, so duplicating a
      // board with older images moves those copies out of Blob too.
      await Promise.all(
        [...names].map(async (name) => {
          const image = await readImage(fromBoard, name);
          if (image)
            await r2Put(
              blobPath(toBoard, name),
              image.body,
              image.contentType,
            );
        }),
      );
    else if (config.blobEnabled)
      await Promise.all(
        [...names].map((name) =>
          copy(blobPath(fromBoard, name), blobPath(toBoard, name), {
            access: 'private',
            contentType: CONTENT_TYPES[name.split('.').pop()!]!,
            addRandomSuffix: false,
          }),
        ),
      );
    else
      await cp(resolve(localRoot, fromBoard), resolve(localRoot, toBoard), {
        recursive: true,
      }).catch(() => undefined);
  }
  return objects.map((object) => {
    const match = object.src && PATH.exec(object.src);
    return match?.[1] === fromBoard
      ? { ...object, src: imageSrc(toBoard, match[2]!) }
      : object;
  });
}

export async function deleteImages(boardId: string) {
  if (!config.r2 && !config.blobEnabled) {
    if (!process.env.VERCEL)
      await rm(resolve(localRoot, boardId), { recursive: true, force: true });
    return;
  }
  if (config.r2)
    for (const key of await r2Keys(`boards/${boardId}/`)) {
      const response = await r2(key, { method: 'DELETE' });
      if (!response.ok && response.status !== 404)
        throw new Error(`R2 did not delete ${key} (${response.status})`);
    }
  // Older images in Blob go too, once Blob takes writes again.
  if (!config.blobEnabled || blobWritesPaused()) return;
  let cursor: string | undefined;
  do {
    const page = await list({
      prefix: `boards/${boardId}/`,
      ...(cursor ? { cursor } : {}),
    });
    if (page.blobs.length) await del(page.blobs.map((blob) => blob.url));
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
}
