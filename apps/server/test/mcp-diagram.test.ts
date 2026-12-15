// Diagrams drawn through the MCP connector: shapes fit their labels and
// nothing overlaps, whether CanvaRoom lays the diagram out or the assistant
// picks positions itself. Runs on the in-memory store.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { describe, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

process.env.DATABASE_URL = '';
process.env.REDIS_URL = '';
process.env.KV_URL = '';
const { buildServer } = await import('../src/mcp.js');
const { newBoardMeta } = await import('../src/boards.js');
const { store } = await import('../src/store.js');
const { fitLabel, layeredLayout, wrapText, textSize } =
  await import('../src/diagram.js');
type BoardObject = import('../src/models.js').BoardObject;
type User = import('../src/models.js').User;

const user = {
  id: 'diagram-tester',
  name: 'Tester',
  email: 'tester@example.com',
  color: '#2d5bff',
  createdAt: new Date().toISOString(),
} as unknown as User;

async function connect() {
  const server = buildServer({
    user,
    writable: true,
    origin: 'https://example.test',
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(b);
  return client;
}

async function newBoard() {
  const meta = newBoardMeta(user, 'Diagram test', 0);
  await store.createBoard(meta, []);
  return meta.id;
}

type Box = { x: number; y: number; width: number; height: number };
const box = (object: BoardObject): Box => ({
  x: object.x,
  y: object.y,
  width: object.width ?? 0,
  height: object.height ?? 0,
});
const overlap = (a: Box, b: Box) =>
  a.x < b.x + b.width &&
  b.x < a.x + a.width &&
  a.y < b.y + b.height &&
  b.y < a.y + a.height;
const inside = (inner: Box, outer: Box) =>
  inner.x >= outer.x - 0.5 &&
  inner.y >= outer.y - 0.5 &&
  inner.x + inner.width <= outer.x + outer.width + 0.5 &&
  inner.y + inner.height <= outer.y + outer.height + 0.5;

const LOGIN = [
  { kind: 'ellipse', ref: 'start', label: 'Start' },
  {
    kind: 'parallelogram',
    ref: 'enter',
    label: 'User enters email and password',
  },
  { kind: 'diamond', ref: 'valid', label: 'Are the credentials valid?' },
  { kind: 'rect', ref: 'session', label: 'Create a session and set a cookie' },
  { kind: 'ellipse', ref: 'dash', label: 'Show the dashboard' },
  {
    kind: 'rect',
    ref: 'error',
    label: 'Show "Invalid email or password" and count the failed attempt',
  },
  { kind: 'diamond', ref: 'locked', label: 'Too many failed attempts?' },
  { kind: 'rect', ref: 'lock', label: 'Lock the account for 15 minutes' },
  { kind: 'arrow', from: 'start', to: 'enter' },
  { kind: 'arrow', from: 'enter', to: 'valid' },
  { kind: 'arrow', from: 'valid', to: 'session', label: 'Yes' },
  { kind: 'arrow', from: 'session', to: 'dash' },
  { kind: 'arrow', from: 'valid', to: 'error', label: 'No' },
  { kind: 'arrow', from: 'error', to: 'locked' },
  { kind: 'arrow', from: 'locked', to: 'lock', label: 'Yes' },
  { kind: 'arrow', from: 'locked', to: 'enter', label: 'No, try again' },
];

describe('diagram layout', () => {
  test('labels wrap and shapes grow to hold them', () => {
    const fitted = fitLabel(
      'diamond',
      'Are the credentials valid for this account?',
      { width: 200, height: 120 },
    );
    assert.ok(fitted.text.includes('\n'), 'long label wraps');
    assert.ok(fitted.width >= 200 && fitted.height >= 120);
    // The label's box sits inside the diamond's inner box (half its size).
    assert.ok(fitted.label.width <= fitted.width / 2 + 1);
    assert.ok(fitted.label.height <= fitted.height / 2 + 1);
    assert.equal(wrapText('a b c', 20, 400), 'a b c');
    assert.ok(textSize('hello', 20).width > 0);
  });

  test('layers follow the arrows and keep shapes apart', () => {
    const sizes = [0, 1, 2, 3].map(() => ({ width: 100, height: 60 }));
    const at = layeredLayout(sizes, [
      [0, 1],
      [0, 2],
      [1, 3],
      [2, 3],
      [3, 0], // a loop back to the start is drawn but not ranked
    ]);
    assert.ok(at[1]!.y > at[0]!.y && at[3]!.y > at[1]!.y);
    assert.equal(at[1]!.y, at[2]!.y);
    assert.ok(
      !overlap({ ...at[1]!, ...sizes[1]! }, { ...at[2]!, ...sizes[2]! }),
    );
  });

  test('a login flowchart from Claude comes out tidy', async () => {
    const client = await connect();
    const board = await newBoard();
    const result = await client.callTool({
      name: 'add_shapes',
      arguments: { board_id: board, shapes: LOGIN },
    });
    assert.ok(!result.isError, JSON.stringify(result.content));
    const objects = await store.getObjects(board);
    if (process.env.DIAGRAM_DUMP)
      writeFileSync(process.env.DIAGRAM_DUMP, JSON.stringify(objects));
    const shapes = objects.filter(
      (object) => object.width && object.kind !== 'text',
    );
    assert.equal(shapes.length, 8);
    for (const [index, a] of shapes.entries())
      for (const b of shapes.slice(index + 1))
        assert.ok(!overlap(box(a), box(b)), `${a.id} overlaps ${b.id}`);
    // Every label sits inside its own shape and is centred.
    const labels = objects.filter(
      (object) => object.kind === 'text' && object.fontSize === 20,
    );
    assert.equal(labels.length, 8);
    for (const label of labels) {
      assert.equal(label.align, 'center');
      const size = textSize(label.text!, 20);
      const glyphs = {
        x: label.x,
        y: label.y,
        width: label.width!,
        height: size.height,
      };
      assert.ok(
        shapes.some((shape) => inside(glyphs, box(shape))),
        `label "${label.text}" is outside its shape`,
      );
    }
  });

  test('positions an assistant picks are nudged apart', async () => {
    const client = await connect();
    const board = await newBoard();
    await client.callTool({
      name: 'add_shapes',
      arguments: {
        board_id: board,
        layout: 'manual',
        shapes: [
          { kind: 'rect', label: 'Login page', x: 100, y: 100 },
          { kind: 'rect', label: 'Check password', x: 120, y: 130 },
          { kind: 'ellipse', label: 'Done', x: 110, y: 110 },
        ],
      },
    });
    const shapes = (await store.getObjects(board)).filter(
      (object) => object.kind !== 'text',
    );
    for (const [index, a] of shapes.entries())
      for (const b of shapes.slice(index + 1))
        assert.ok(!overlap(box(a), box(b)), `${a.id} overlaps ${b.id}`);
  });
});
