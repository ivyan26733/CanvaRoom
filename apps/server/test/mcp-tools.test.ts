// The MCP connector's pages, library, tables and drawings, and how it keeps
// what an assistant adds from landing on top of what is there. Runs on the
// in-memory store; the library's files are stand-ins (fetch is replaced).
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, describe, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

process.env.DATABASE_URL = '';
process.env.REDIS_URL = '';
process.env.KV_URL = '';
const { buildServer } = await import('../src/mcp.js');
const { newBoardMeta } = await import('../src/boards.js');
const { store } = await import('../src/store.js');
const { objectSchema } = await import('../src/schemas.js');
const { svgProblem, svgSrc } = await import('../src/svg.js');
type BoardObject = import('../src/models.js').BoardObject;
type User = import('../src/models.js').User;

const ORIGIN = 'https://example.test';
const user = {
  id: 'tools-tester',
  name: 'Tester',
  email: 'tools@example.com',
  color: '#2d5bff',
  createdAt: new Date().toISOString(),
} as unknown as User;

const LIBRARY: Record<string, unknown> = {
  '/library/v1/index.json': {
    version: 1,
    packs: [
      {
        id: 'trigonometry',
        title: 'Trigonometry',
        subject: 'Maths',
        description: '',
      },
      {
        id: 'algebra',
        title: 'Algebra essentials',
        subject: 'Maths',
        description: '',
      },
    ],
  },
  '/library/v1/trigonometry/pack.json': {
    items: [
      {
        id: 'unit-circle',
        title: 'Unit circle',
        keywords: 'radians angles',
        width: 804,
        height: 834,
      },
      {
        id: 'standard-angles',
        title: 'Standard angle values',
        keywords: 'sin cos table',
        width: 395,
        height: 406,
      },
    ],
  },
  '/library/v1/algebra/pack.json': {
    items: [
      {
        id: 'quadratic-formula',
        title: 'Quadratic formula',
        keywords: 'roots discriminant',
        width: 420,
        height: 160,
      },
    ],
  },
};
const realFetch = globalThis.fetch;
before(() => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    const body = url.origin === ORIGIN ? LIBRARY[url.pathname] : undefined;
    return body
      ? new Response(JSON.stringify(body), { status: 200 })
      : new Response('not found', { status: 404 });
  }) as typeof fetch;
});
after(() => {
  globalThis.fetch = realFetch;
});

/**
 * A client for a new person each time: the free plan keeps only a person's
 * first board editable, and each test makes its own.
 */
let owner = user;
async function connect() {
  owner = { ...user, id: `tools-${randomUUID()}` };
  const server = buildServer({ user: owner, writable: true, origin: ORIGIN });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(b);
  return client;
}

async function newBoard() {
  const meta = newBoardMeta(owner, 'Tools test', 0);
  await store.createBoard(meta, []);
  return meta.id;
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
) {
  const result = (await client.callTool({ name, arguments: args })) as {
    content: { text: string }[];
    isError?: boolean;
  };
  return { text: result.content[0]!.text, isError: Boolean(result.isError) };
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

const HEART = `<svg viewBox="0 0 800 600">
  <defs><linearGradient id="g"><stop offset="0" stop-color="#c0392b"/><stop offset="1" stop-color="#8e1b10"/></linearGradient></defs>
  <path d="M400 520 C 200 400 150 220 300 160 C 360 140 390 180 400 210 C 410 180 440 140 500 160 C 650 220 600 400 400 520 Z" fill="url(#g)" stroke="#5a0f08" stroke-width="3"/>
  <line x1="320" y1="200" x2="120" y2="120" stroke="#333"/><circle cx="320" cy="200" r="4"/>
  <text x="40" y="115" font-family="sans-serif" font-size="18">Right atrium</text>
</svg>`;

describe('MCP pages', () => {
  test('a new page is added once and content goes on it', async () => {
    const client = await connect();
    const board = await newBoard();
    const added = await call(client, 'add_page', {
      board_id: board,
      name: 'Lesson 2: The heart',
    });
    assert.ok(!added.isError, added.text);
    const meta = (await store.getMeta(board))!;
    assert.deepEqual(
      meta.pages.map((page) => page.name),
      ['Page 1', 'Lesson 2: The heart'],
    );
    const again = await call(client, 'add_page', {
      board_id: board,
      name: 'lesson 2: the heart',
    });
    assert.match(again.text, /already has a page/);
    assert.equal((await store.getMeta(board))!.pages.length, 2);

    await call(client, 'add_text', {
      board_id: board,
      page: 'Lesson 2: The heart',
      items: [{ text: 'The heart', size: 'title' }],
    });
    const [title] = await store.getObjects(board);
    assert.equal(title!.page, meta.pages[1]!.id);
  });
});

describe('MCP library', () => {
  test('search finds items by title and keywords', async () => {
    const client = await connect();
    const found = await call(client, 'search_library', {
      query: 'quadratic roots',
    });
    assert.match(found.text, /algebra\/quadratic-formula/);
    const packs = await call(client, 'search_library', { query: '' });
    assert.match(packs.text, /Trigonometry \(Maths\): 2 items/);
  });

  test('items are placed at their size without overlapping', async () => {
    const client = await connect();
    const board = await newBoard();
    await call(client, 'add_sticky_notes', {
      board_id: board,
      notes: [{ text: 'Already here', x: 0, y: 0 }],
    });
    const added = await call(client, 'add_from_library', {
      board_id: board,
      items: [
        { name: 'trigonometry/unit-circle', x: 0, y: 0 },
        { name: 'quadratic-formula' },
      ],
    });
    assert.ok(!added.isError, added.text);
    const objects = await store.getObjects(board);
    const images = objects.filter((object) => object.kind === 'image');
    assert.deepEqual(
      images.map((image) => image.src),
      [
        '/library/v1/trigonometry/unit-circle.svg',
        '/library/v1/algebra/quadratic-formula.svg',
      ],
    );
    // Its own size, as it is narrower than the 900px limit.
    assert.equal(images[0]!.width, 804);
    for (const [index, a] of objects.entries())
      for (const b of objects.slice(index + 1))
        assert.ok(!overlap(box(a), box(b)), `${a.id} overlaps ${b.id}`);
    for (const image of images)
      assert.ok(objectSchema.safeParse(image).success);

    const missing = await call(client, 'add_from_library', {
      board_id: board,
      items: [{ name: 'trigonometry/nope' }],
    });
    assert.ok(missing.isError);
  });
});

describe('MCP tables and drawings', () => {
  test('a table is drawn to fit, readable back, and valid', async () => {
    const client = await connect();
    const board = await newBoard();
    const added = await call(client, 'add_table', {
      board_id: board,
      title: 'Chambers of the heart',
      rows: [
        ['Chamber', 'Receives blood from', 'Pumps blood to'],
        ['Right atrium', 'The body (vena cava)', 'Right ventricle'],
        ['Left ventricle', 'Left atrium', 'The whole body through the aorta'],
      ],
    });
    assert.ok(!added.isError, added.text);
    const [table] = await store.getObjects(board);
    assert.equal(table!.kind, 'image');
    assert.ok(objectSchema.safeParse(table).success);
    const svg = Buffer.from(table!.src!.split(',')[1]!, 'base64').toString();
    assert.match(svg, /Right atrium/);
    assert.equal(svgProblem(svg), undefined);
    const read = await call(client, 'get_board', { board_id: board });
    assert.match(read.text, /drawing .*Table: Chambers of the heart/);
    assert.match(read.text, /Right atrium \| The body/);
  });

  test('table text is escaped', async () => {
    const client = await connect();
    const board = await newBoard();
    await call(client, 'add_table', {
      board_id: board,
      rows: [['a < b', '<script>alert(1)</script>']],
    });
    const [table] = await store.getObjects(board);
    const svg = Buffer.from(table!.src!.split(',')[1]!, 'base64').toString();
    assert.doesNotMatch(svg, /<script/);
    assert.match(svg, /a &lt; b/);
  });

  test('a drawing goes below existing content at its viewBox size', async () => {
    const client = await connect();
    const board = await newBoard();
    await call(client, 'add_text', {
      board_id: board,
      items: [{ text: 'The human heart', size: 'title', x: 0, y: 0 }],
    });
    const added = await call(client, 'add_drawing', {
      board_id: board,
      svg: HEART,
      title: 'Labelled diagram of the heart',
    });
    assert.ok(!added.isError, added.text);
    const objects = await store.getObjects(board);
    const drawing = objects.find((object) => object.kind === 'image')!;
    assert.equal(drawing.width, 800);
    assert.equal(drawing.height, 600);
    assert.ok(drawing.y > 0);
    assert.ok(!overlap(box(drawing), { x: 0, y: 0, width: 500, height: 70 }));
    assert.ok(objectSchema.safeParse(drawing).success);
    // The namespace a bare <svg> needs to show at all is added.
    const svg = Buffer.from(drawing.src!.split(',')[1]!, 'base64').toString();
    assert.match(svg, /xmlns="http:\/\/www.w3.org\/2000\/svg"/);
  });

  test('unsafe or unsized drawings are refused', async () => {
    const client = await connect();
    const board = await newBoard();
    for (const svg of [
      '<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>',
      '<svg viewBox="0 0 10 10"><rect onclick="x()" width="5" height="5"/></svg>',
      '<svg viewBox="0 0 10 10"><image href="https://evil.test/x.png"/></svg>',
      '<svg viewBox="0 0 10 10"><rect fill="url(https://evil.test/a)"/></svg>',
      '<svg viewBox="0 0 10 10"><foreignObject><div/></foreignObject></svg>',
      '<html><svg viewBox="0 0 10 10"/></html>',
      '<svg><rect width="5" height="5"/></svg>',
    ]) {
      const result = await call(client, 'add_drawing', {
        board_id: board,
        svg,
        title: 'Test',
      });
      assert.ok(result.isError, svg);
    }
    assert.equal((await store.getObjects(board)).length, 0);
  });

  test('a board only stores SVG that passes the checks', () => {
    const object = {
      id: 'svg-check',
      kind: 'image',
      x: 0,
      y: 0,
      width: 10,
      height: 10,
      color: '#1b1b1b',
      strokeWidth: 2,
    };
    assert.ok(
      objectSchema.safeParse({
        ...object,
        src: svgSrc('<svg viewBox="0 0 10 10"><circle r="4"/></svg>'),
      }).success,
    );
    assert.ok(
      !objectSchema.safeParse({
        ...object,
        src: svgSrc('<svg viewBox="0 0 10 10"><script>alert(1)</script></svg>'),
      }).success,
    );
  });
});

describe('MCP placement', () => {
  test('notes and text given the same spot are moved apart', async () => {
    const client = await connect();
    const board = await newBoard();
    await call(client, 'add_sticky_notes', {
      board_id: board,
      notes: [
        { text: 'One', x: 100, y: 100 },
        { text: 'Two', x: 120, y: 120 },
      ],
    });
    await call(client, 'add_text', {
      board_id: board,
      items: [{ text: 'A heading', size: 'heading', x: 110, y: 110 }],
    });
    const objects = await store.getObjects(board);
    for (const [index, a] of objects.entries())
      for (const b of objects.slice(index + 1)) {
        const size = (object: BoardObject) =>
          object.kind === 'text'
            ? { ...box(object), width: 200, height: 52 }
            : box(object);
        assert.ok(!overlap(size(a), size(b)), `${a.text} overlaps ${b.text}`);
      }
  });

  test('long text wraps instead of running across the board', async () => {
    const client = await connect();
    const board = await newBoard();
    await call(client, 'add_text', {
      board_id: board,
      items: [{ text: 'word '.repeat(200) }],
    });
    const [text] = await store.getObjects(board);
    const longest = Math.max(
      ...text!.text!.split('\n').map((line) => line.length),
    );
    assert.ok(longest * 28 * 0.56 <= 800, `a line is ${longest} characters`);
  });
});
