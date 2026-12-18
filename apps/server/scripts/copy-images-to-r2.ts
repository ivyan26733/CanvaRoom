// Copies board images uploaded before R2 from Vercel Blob into R2. The Blob
// copies stay where they are, so nothing can be lost; running it again skips
// images R2 already has. Finds images through the boards in Postgres rather
// than by listing Blob, which would use Blob's metered write allowance.
import pg from 'pg';
import { copyBlobImageToR2 } from '../src/images.js';

const url = process.env.DATABASE_URL;
if (!url) throw new Error('Set DATABASE_URL.');
const client = new pg.Client({ connectionString: url });
await client.connect();
const { rows } = await client.query<{ board_id: string; name: string }>(
  `SELECT DISTINCT board_id, split_part(data->>'src', '/', 6) AS name
   FROM board_objects
   WHERE data->>'kind' = 'image'
     AND data->>'src' LIKE '/api/boards/' || board_id || '/images/%'`,
);
await client.end();

const tally: Record<string, number> = {};
for (const { board_id: boardId, name } of rows) {
  const outcome = await copyBlobImageToR2(boardId, name);
  tally[outcome] = (tally[outcome] ?? 0) + 1;
  console.log(`${outcome}: boards/${boardId}/${name}`);
}
console.log(tally);
