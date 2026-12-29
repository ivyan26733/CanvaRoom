import { randomUUID } from 'node:crypto';
import { metric } from '@vercel/functions';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { publicUser } from './auth.js';
import {
  boardSlotFor,
  canEdit,
  editBlockedReason,
  MAX_PAGES,
  newBoardMeta,
} from './boards.js';
import {
  pageOf,
  type BoardMeta,
  type BoardObject,
  type Operation,
  type Page,
  type Role,
  type User,
} from './models.js';
import {
  bearerGrant,
  canWrite,
  originOf,
  resourceMetadataUrl,
} from './oauth.js';
import { oauthStore, type BoardScope } from './oauth-store.js';
import {
  clearOf,
  LABEL_FONT_SIZE,
  edgePoint as shapeEdge,
  fitLabel,
  layeredLayout,
  textSize,
  wrapText,
} from './diagram.js';
import {
  libraryEntries,
  libraryRef,
  librarySrc,
  searchLibrary,
} from './library.js';
import { broadcast, broadcastBoard } from './realtime.js';
import { objectSchema } from './schemas.js';
import { store } from './store.js';
import { svgProblem, svgSize, svgSrc, tableSvg } from './svg.js';
import { TEMPLATES, templateObjects } from './templates.js';

/**
 * CanvaRoom as an MCP server: AI assistants (Claude, ChatGPT, Cursor…) read
 * and edit the boards of the person who connected them. Every edit goes
 * through the same storage and live broadcast as an edit made on the board,
 * so anyone looking at the board sees it appear.
 */

const INK: Record<string, string> = {
  black: '#1b1b1b',
  red: '#ff4f1f',
  orange: '#ff4f1f',
  yellow: '#f5a623',
  green: '#12a150',
  blue: '#2d5bff',
  purple: '#7c4dff',
  pink: '#e8458b',
  gray: '#8a877f',
  grey: '#8a877f',
};
const NOTE: Record<string, string> = {
  yellow: '#ffe45c',
  pink: '#ffb4a2',
  red: '#ffb4a2',
  orange: '#ffb4a2',
  green: '#9be7c4',
  blue: '#a5c8ff',
  purple: '#d7b8ff',
};
const HEX = /^#[0-9a-fA-F]{6}$/;
const nameOf = (palette: Record<string, string>, hex: string) =>
  Object.entries(palette).find(([, value]) => value === hex.slice(0, 7))?.[0];

const SHAPE_KINDS = [
  'rect',
  'ellipse',
  'diamond',
  'triangle',
  'right-triangle',
  'parallelogram',
  'trapezoid',
  'pentagon',
  'hexagon',
  'star',
  'cylinder',
  'bubble',
] as const;
const SHAPE_NAMES: Record<string, string> = {
  rect: 'rectangle',
  ellipse: 'ellipse',
  diamond: 'diamond',
  triangle: 'triangle',
  'right-triangle': 'right triangle',
  parallelogram: 'parallelogram',
  trapezoid: 'trapezoid',
  pentagon: 'pentagon',
  hexagon: 'hexagon',
  star: 'star',
  cylinder: 'cylinder',
  bubble: 'speech bubble',
};
const MAX_ITEMS = 100;
const GAP = 40;
const CAPTION_FONT_SIZE = 16;

class ToolError extends Error {}

type Box = { x: number; y: number; width: number; height: number };
const round = (value: number) => Math.round(value * 10) / 10;

function boundsOf(object: BoardObject): Box {
  if (object.kind === 'text') {
    const size = textSize(object.text || ' ', object.fontSize ?? 28);
    // Centred labels are laid out across a set width.
    return {
      x: object.x,
      y: object.y,
      width: object.width ?? size.width,
      height: size.height,
    };
  }
  const points = object.points ?? [];
  if (points.length >= 2) {
    const xs = points.filter((_, index) => index % 2 === 0);
    const ys = points.filter((_, index) => index % 2 === 1);
    const [minX, minY] = [Math.min(...xs), Math.min(...ys)];
    return {
      x: object.x + minX,
      y: object.y + minY,
      width: Math.max(...xs) - minX,
      height: Math.max(...ys) - minY,
    };
  }
  return {
    x: object.x,
    y: object.y,
    width: object.width ?? 1,
    height: object.height ?? 1,
  };
}

const centre = (box: Box) => ({
  x: box.x + box.width / 2,
  y: box.y + box.height / 2,
});
const contains = (box: Box, point: { x: number; y: number }, pad = 0) =>
  point.x >= box.x - pad &&
  point.x <= box.x + box.width + pad &&
  point.y >= box.y - pad &&
  point.y <= box.y + box.height + pad;

/** The union of boxes, or undefined for none. */
function unionOf(boxes: Box[]) {
  if (!boxes.length) return undefined;
  const left = Math.min(...boxes.map((box) => box.x));
  const top = Math.min(...boxes.map((box) => box.y));
  const right = Math.max(...boxes.map((box) => box.x + box.width));
  const bottom = Math.max(...boxes.map((box) => box.y + box.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * Places items that came without coordinates in a tidy grid just below the
 * page's existing content, so nothing lands on top of anything else.
 */
function placeInGrid(
  existing: BoardObject[],
  sizes: { width: number; height: number }[],
) {
  const content = unionOf(existing.map(boundsOf));
  const columns = Math.max(1, Math.ceil(Math.sqrt(sizes.length)));
  const cellWidth = Math.max(...sizes.map((size) => size.width)) + GAP;
  const cellHeight = Math.max(...sizes.map((size) => size.height)) + GAP;
  const startX = content ? content.x : 0;
  const startY = content ? content.y + content.height + GAP * 3 : 0;
  return sizes.map((_, index) => ({
    x: round(startX + (index % columns) * cellWidth),
    y: round(startY + Math.floor(index / columns) * cellHeight),
  }));
}

/**
 * Places items one after another without overlaps: each goes where it was
 * asked to, or below the page's content, and is moved down past anything
 * it would cover (what was already there, and what this call placed).
 */
function placer(existing: BoardObject[]) {
  const taken = existing.map(boundsOf);
  const content = unionOf(taken);
  const left = content ? content.x : 0;
  let nextY = content ? content.y + content.height + GAP * 3 : 0;
  return (
    size: { width: number; height: number },
    at: { x?: number | undefined; y?: number | undefined } = {},
  ) => {
    const box = clearOf(
      { x: at.x ?? left, y: at.y ?? nextY, ...size },
      taken,
      GAP / 2,
    );
    taken.push(box);
    if (at.y === undefined) nextY = Math.max(nextY, box.y + box.height + GAP);
    return { x: round(box.x), y: round(box.y) };
  };
}

/** Fits a picture's natural size into `width` (default: at most 900px wide). */
function displaySize(
  natural: { width: number; height: number },
  width?: number,
) {
  const shown = width ?? Math.min(natural.width, 900);
  return {
    width: round(shown),
    height: round((natural.height * shown) / natural.width),
  };
}

const colorSchema = z
  .string()
  .max(20)
  .describe(
    'A colour name (black, red, yellow, green, blue, purple, pink, gray) or a hex colour like #2d5bff.',
  );
const pageSchema = z
  .string()
  .max(80)
  .optional()
  .describe(
    'The page name or page id to use. Leave out for the first page of the board.',
  );
const boardIdSchema = z
  .string()
  .min(1)
  .max(100)
  .describe('The board id, from list_boards or search_boards.');
const coordinate = z.number().min(-1_000_000).max(1_000_000);
const refSchema = z
  .string()
  .max(40)
  .optional()
  .describe(
    'Your own short name for this item (like "root" or "idea-1") so arrows in add_shapes can point at it in the same or a later call.',
  );

function inkColor(value: string | undefined, fallback = INK.black!) {
  if (!value) return fallback;
  const named = INK[value.trim().toLowerCase()];
  if (named) return named;
  if (HEX.test(value)) return value.toLowerCase();
  throw new ToolError(
    `"${value}" isn't a colour I know. Use a name like blue or a hex colour like #2d5bff.`,
  );
}
function noteColor(value: string | undefined) {
  if (!value) return NOTE.yellow!;
  const named = NOTE[value.trim().toLowerCase()];
  if (named) return named;
  if (HEX.test(value)) return value.toLowerCase();
  throw new ToolError(
    `"${value}" isn't a sticky note colour. Use yellow, pink, green, blue or purple.`,
  );
}

const text = (value: string) => ({
  content: [{ type: 'text' as const, text: value }],
});

export type Context = {
  user: User;
  writable: boolean;
  origin: string;
  /** Which boards this connection may use. Every board when left out. */
  boards?: BoardScope;
  /** The connection itself, so boards it creates can join its list. */
  grantId?: string;
};

/** Whether this connection may use a board at all (membership aside). */
const inScope = (context: Context, boardId: string) =>
  !context.boards || context.boards.all || context.boards.ids.includes(boardId);

async function access(context: Context, boardId: string) {
  const board = inScope(context, boardId)
    ? await store.getMeta(boardId)
    : undefined;
  const member = board?.members[context.user.id];
  if (!board || !member)
    throw new ToolError(
      inScope(context, boardId)
        ? 'I could not find that board, or you are not a member of it. Use list_boards to see your boards.'
        : 'This connection is not allowed to use that board. The person can choose which boards I may use in their CanvaRoom profile, under Connected AI apps.',
    );
  return { board, role: member.role };
}

async function editable(context: Context, boardId: string) {
  if (!context.writable)
    throw new ToolError(
      'This connection is read-only, so I can read boards but not change them.',
    );
  const found = await access(context, boardId);
  if (!canEdit(found.role, found.board))
    throw new ToolError(editBlockedReason(found.role, found.board));
  return found;
}

function findPage(board: BoardMeta, page: string | undefined): Page {
  if (!page) return board.pages[0]!;
  const wanted = page.trim().toLowerCase();
  const match = board.pages.find(
    (item) => item.id === page || item.name.trim().toLowerCase() === wanted,
  );
  if (!match)
    throw new ToolError(
      `This board has no page called "${page}". Its pages are: ${board.pages.map((item) => item.name).join(', ')}.`,
    );
  return match;
}

const boardLink = (context: Context, boardId: string) =>
  `${context.origin}/board/${boardId}`;

/** Saves new objects and shows them to everyone on the board right away. */
async function apply(boardId: string, operations: Operation[]) {
  for (const op of operations) {
    if (op.object && !objectSchema.safeParse(op.object).success)
      throw new ToolError('One of the items has values the board can’t use.');
  }
  for (let index = 0; index < operations.length; index += 25)
    await Promise.all(
      operations.slice(index, index + 25).map(async (op) => {
        await store.applyOperation(boardId, op);
        broadcast(boardId, { t: 'op', op, by: 'server' });
      }),
    );
}
const create = (object: BoardObject): Operation => ({
  id: randomUUID(),
  type: 'create',
  objectId: object.id,
  object,
});

/** Board-wide references: the ids of objects, plus refs given earlier. */
const REF_PREFIX = 'ai-';
const idFor = (ref: string | undefined) =>
  ref
    ? `${REF_PREFIX}${ref.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40)}-${randomUUID().slice(0, 8)}`
    : randomUUID();

function resolveTarget(
  target: string,
  objects: BoardObject[],
  refs: Map<string, BoardObject>,
) {
  return (
    refs.get(target) ??
    objects.find((object) => object.id === target) ??
    // A ref given in an earlier call is part of the object's id.
    objects.find((object) =>
      object.id.startsWith(
        `${REF_PREFIX}${target.replace(/[^A-Za-z0-9_-]/g, '-')}-`,
      ),
    )
  );
}

// ---- Describing a board for the assistant ----

function describeObject(object: BoardObject) {
  const at = `at (${Math.round(object.x)}, ${Math.round(object.y)})`;
  const size =
    object.width && object.height
      ? ` ${Math.round(object.width)}×${Math.round(object.height)}`
      : '';
  switch (object.kind) {
    case 'sticky': {
      const colour = nameOf(NOTE, object.color) ?? object.color;
      return `[${object.id}] ${colour} sticky note ${at}${size}: "${(object.text ?? '').trim()}"`;
    }
    case 'text': {
      const colour = nameOf(INK, object.color);
      return `[${object.id}] text ${at}${colour && colour !== 'black' ? `, ${colour}` : ''}: "${(object.text ?? '').trim()}"`;
    }
    case 'image': {
      const item = object.src ? libraryRef(object.src) : undefined;
      const what = item
        ? `library item ${item.pack}/${item.id}`
        : object.src?.startsWith('data:image/svg+xml')
          ? 'drawing'
          : 'image';
      const about = (object.text ?? '').trim();
      return `[${object.id}] ${what} ${at}${size}${about ? `: "${about.length > 300 ? `${about.slice(0, 300)}…` : about}"` : ''}`;
    }
    default: {
      const colour = nameOf(INK, object.color) ?? object.color;
      return `[${object.id}] ${colour} ${SHAPE_NAMES[object.kind] ?? object.kind} ${at}${size}`;
    }
  }
}

function describePage(page: Page, objects: BoardObject[]) {
  const lines: string[] = [];
  const notes = objects.filter((object) => object.kind === 'sticky');
  const texts = objects.filter((object) => object.kind === 'text');
  const shapes = objects.filter((object) =>
    (SHAPE_KINDS as readonly string[]).includes(object.kind),
  );
  const arrows = objects.filter(
    (object) => object.kind === 'arrow' || object.kind === 'line',
  );
  const drawings = objects.filter((object) => object.kind === 'path').length;
  const images = objects.filter((object) => object.kind === 'image');
  const byPosition = (a: BoardObject, b: BoardObject) =>
    Math.round(a.y / 80) - Math.round(b.y / 80) || a.x - b.x;
  const boxes = new Map(objects.map((object) => [object.id, boundsOf(object)]));

  lines.push(
    `## Page "${page.name}" (id ${page.id}) — ${objects.length} items`,
  );
  if (!objects.length) lines.push('This page is empty.');
  if (notes.length) {
    lines.push(`\nSticky notes (${notes.length}):`);
    for (const note of notes.sort(byPosition).slice(0, 300))
      lines.push(`- ${describeObject(note)}`);
  }
  if (shapes.length) {
    lines.push(`\nShapes (${shapes.length}):`);
    for (const shape of shapes.sort(byPosition).slice(0, 300)) {
      const box = boxes.get(shape.id)!;
      const inside = texts
        .filter((item) => contains(box, centre(boxes.get(item.id)!)))
        .map((item) => `"${(item.text ?? '').trim()}"`);
      lines.push(
        `- ${describeObject(shape)}${inside.length ? ` containing ${inside.join(', ')}` : ''}`,
      );
    }
  }
  if (texts.length) {
    lines.push(`\nText (${texts.length}):`);
    for (const item of texts.sort(byPosition).slice(0, 300))
      lines.push(`- ${describeObject(item)}`);
  }
  if (arrows.length) {
    lines.push(`\nArrows and lines (${arrows.length}):`);
    const ends = (object: BoardObject) => {
      const [x1 = 0, y1 = 0, x2 = 0, y2 = 0] = object.points ?? [];
      return [
        { x: object.x + x1, y: object.y + y1 },
        { x: object.x + x2, y: object.y + y2 },
      ] as const;
    };
    const near = (point: { x: number; y: number }) => {
      const hit = objects.find(
        (object) =>
          object.kind !== 'arrow' &&
          object.kind !== 'line' &&
          object.kind !== 'path' &&
          contains(boxes.get(object.id)!, point, 30),
      );
      if (!hit) return undefined;
      return hit.text?.trim()
        ? `"${hit.text.trim().slice(0, 40)}" [${hit.id}]`
        : `[${hit.id}]`;
    };
    for (const arrow of arrows.slice(0, 300)) {
      const [start, end] = ends(arrow);
      const from = near(start);
      const to = near(end);
      lines.push(
        `- [${arrow.id}] ${arrow.kind}${from || to ? ` from ${from ?? `(${Math.round(start.x)}, ${Math.round(start.y)})`} to ${to ?? `(${Math.round(end.x)}, ${Math.round(end.y)})`}` : ` from (${Math.round(start.x)}, ${Math.round(start.y)}) to (${Math.round(end.x)}, ${Math.round(end.y)})`}`,
      );
    }
  }
  if (drawings) lines.push(`\nFreehand drawings (pen or marker): ${drawings}`);
  if (images.length) {
    lines.push(`\nImages, drawings and tables (${images.length}):`);
    for (const image of images.sort(byPosition).slice(0, 300))
      lines.push(`- ${describeObject(image)}`);
  }
  const content = unionOf([...boxes.values()]);
  if (content)
    lines.push(
      `\nContent spans x ${Math.round(content.x)} to ${Math.round(content.x + content.width)}, y ${Math.round(content.y)} to ${Math.round(content.y + content.height)}.`,
    );
  return lines.join('\n');
}

const ROLE_WORDS: Record<Role, string> = {
  owner: 'you own it',
  editor: 'you can edit it',
  viewer: 'you can only view it',
};

// ---- The server ----

const INSTRUCTIONS = `CanvaRoom is an online whiteboard used by students and teachers. These tools read and edit the boards of the person who connected you. Everyone on the board sees your changes live, so make every page look clean and deliberate.

Getting started
- Find the board with list_boards or search_boards, then read it with get_board before adding anything, so you know what is already there and where.
- Boards have pages, like slides. For a new lesson, topic or section, call add_page and pass its name as "page" to every add_ tool, rather than piling it onto a page that already has content.

Choosing the right tool
- Boxes joined by arrows (flowcharts, processes, cycles, mind maps, timelines, hierarchies, decision trees): add_shapes, with every shape and arrow in ONE call and no x/y, so CanvaRoom sizes and lays them out. Join things with arrows ("from"/"to"); never fake a connection with text or a drawing.
- Pictures and labelled illustrations (the heart, a cell, the eye, the water cycle, a circuit, a map, apparatus, a geometry figure): add_drawing, with an SVG you write.
- Tables (comparisons, data, timetables, summaries): add_table.
- Standard formulas, identities, times tables, the periodic table, the unit circle and similar: search_library, then add_from_library. They are typeset properly, so prefer them to writing formulas out.
- Ideas, questions and short points: add_sticky_notes. Titles, headings and explanations: add_text.

Layout rules
- Nothing may overlap: no text over shapes, no note on a note, no label over a line.
- Leave out x/y unless you are composing a layout. Items without x/y go below what is already on the page, and anything that would overlap is moved down.
- When you do set x/y, work from the positions and sizes get_board reports, keep at least 40px between items, and line things up in clear columns or rows.
- Build each page from top to bottom: a title (add_text, size "title"), then the main diagram or drawing, then notes, a table or a summary beside or below it.
- Keep shape labels to a few words; put longer explanations in text or sticky notes next to the diagram. Use colour sparingly and consistently, one colour per meaning.
- After adding several things, read the page with get_board and fix anything crowded with update_object.

Drawing with add_drawing
- One <svg> with a viewBox such as "0 0 900 650", self-contained: no scripts, links, external images or web fonts. Write all text with font-family="sans-serif".
- Draw clean, recognisable figures: smooth Bézier paths for organic shapes, realistic colours, a darker outline, and gradients if they help.
- Labels: place them outside the figure in a column on the left and a column on the right, each joined to its part by a thin leader line ending in a small dot. Space labels at least 30px apart vertically, use font-size 16 to 20, and never let a label cross the figure or another label.
- Keep a 24px margin inside the viewBox so nothing is clipped, and add a title at the top when it helps.

When you finish, tell the person what you added and on which page, and share the board link.`;

export function buildServer(context: Context) {
  const server = new McpServer(
    { name: 'canvaroom', title: 'CanvaRoom', version: '1.0.0' },
    { instructions: INSTRUCTIONS },
  );

  /** The person's boards that this connection may use. */
  const visibleBoards = async () =>
    (await store.listBoards(context.user.id)).filter((board) =>
      inScope(context, board.id),
    );

  /** Wraps a tool: friendly errors, plus outcome and latency metrics. */
  function tool<Shape extends z.ZodRawShape>(
    name: string,
    config: {
      title: string;
      description: string;
      inputSchema: Shape;
      annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
      };
    },
    run: (args: z.infer<z.ZodObject<Shape>>) => Promise<string>,
  ) {
    server.registerTool(
      name,
      {
        ...config,
        annotations: { openWorldHint: false, ...config.annotations },
      },
      // The SDK's generic callback type does not follow the wrapper's shape.
      (async (args: z.infer<z.ZodObject<Shape>>) => {
        const started = performance.now();
        let outcome = 'ok';
        try {
          return text(await run(args));
        } catch (error) {
          outcome = error instanceof ToolError ? 'refused' : 'error';
          if (outcome === 'error')
            console.error(`MCP tool ${name} failed`, error);
          return {
            ...text(
              error instanceof ToolError
                ? error.message
                : 'Something went wrong on CanvaRoom. Please try again.',
            ),
            isError: true,
          };
        } finally {
          metric('mcp.tool_call', 1, { tool: name, outcome });
          metric('mcp.tool_latency_ms', performance.now() - started, {
            tool: name,
          });
        }
      }) as never,
    );
  }

  tool(
    'list_boards',
    {
      title: 'List boards',
      description:
        "Lists the person's CanvaRoom boards (their own and ones shared with them), newest first, with each board's id, title, their role, how many items it has and a link.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const boards = await visibleBoards();
      if (!boards.length)
        return context.boards && !context.boards.all
          ? 'This connection has no boards to use yet. The person can choose boards in their CanvaRoom profile, under Connected AI apps.'
          : 'You have no boards yet. Use create_board to make one.';
      const sorted = [...boards].sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt),
      );
      return [
        `${boards.length} boards:`,
        ...sorted.map(
          (board) =>
            `- "${board.title}" — id ${board.id}; ${ROLE_WORDS[board.role]}${board.locked ? ' (editing paused)' : ''}; ${board.objectCount} items; updated ${board.updatedAt.slice(0, 10)}; ${boardLink(context, board.id)}`,
        ),
      ].join('\n');
    },
  );

  tool(
    'search_boards',
    {
      title: 'Search boards',
      description:
        'Finds boards whose title, sticky notes or text contain the words given (not case-sensitive). Use it when the person names a topic ("my Biology notes") rather than a board.',
      inputSchema: {
        query: z.string().trim().min(1).max(100).describe('Words to look for.'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query }) => {
      const words = query.toLowerCase().split(/\s+/).filter(Boolean);
      const matches = (value: string) => {
        const lower = value.toLowerCase();
        return words.every((word) => lower.includes(word));
      };
      const boards = (await visibleBoards())
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 40);
      const results: string[] = [];
      for (const board of boards) {
        const objects = await store.getObjects(board.id);
        const hits = objects.filter(
          (object) => object.text && matches(object.text),
        );
        if (!matches(board.title) && !hits.length) continue;
        results.push(
          `- "${board.title}" — id ${board.id}; ${boardLink(context, board.id)}${
            hits.length
              ? `\n  ${hits.length} matching items, e.g. ${hits
                  .slice(0, 3)
                  .map((hit) => `"${hit.text!.trim().slice(0, 80)}"`)
                  .join(', ')}`
              : ''
          }`,
        );
      }
      return results.length
        ? `Boards matching "${query}":\n${results.join('\n')}`
        : `No boards mention "${query}". Use list_boards to see them all.`;
    },
  );

  tool(
    'get_board',
    {
      title: 'Read a board',
      description:
        'Reads a board: its pages, and on each page the sticky notes, text, shapes (with any text inside them) and arrows (with what they connect), each with its id and position. Use the ids with update_object or delete_objects.',
      inputSchema: {
        board_id: boardIdSchema,
        page: pageSchema.describe(
          'Only read this page (name or id). Leave out to read every page.',
        ),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ board_id, page }) => {
      const { board, role } = await access(context, board_id);
      const objects = await store.getObjects(board_id);
      const pages = page ? [findPage(board, page)] : board.pages;
      const editNote = canEdit(role, board)
        ? context.writable
          ? 'You can add and change items on it.'
          : 'This connection is read-only, so you can read it but not change it.'
        : `You can't change it: ${editBlockedReason(role, board)}`;
      return [
        `# Board "${board.title}" (id ${board.id})`,
        `${ROLE_WORDS[role]}. ${editNote} Link: ${boardLink(context, board.id)}`,
        `Pages: ${board.pages.map((item, index) => `${index + 1}. ${item.name}`).join(', ')}`,
        '',
        ...pages.map((item) =>
          describePage(
            item,
            objects.filter((object) => pageOf(object, board.pages) === item.id),
          ),
        ),
      ].join('\n');
    },
  );

  if (!context.writable) return server;

  tool(
    'create_board',
    {
      title: 'Create a board',
      description:
        'Creates a new board owned by the person and returns its id and link. Optionally starts from a template: brainstorm, flowchart, kanban or retro.',
      inputSchema: {
        title: z.string().trim().min(1).max(80).describe('The board name.'),
        template: z
          .enum(TEMPLATES)
          .optional()
          .describe('Start from a template. Leave out for a blank board.'),
      },
    },
    async ({ title, template }) => {
      if (context.user.guest)
        throw new ToolError('Guests cannot create boards.');
      const scope = context.boards;
      if (scope && !scope.all && !scope.allowCreated)
        throw new ToolError(
          'This connection may only use the boards the person chose, so I can’t create new ones. They can allow new boards in their CanvaRoom profile, under Connected AI apps.',
        );
      const slot = await boardSlotFor(context.user);
      if ('message' in slot) throw new ToolError(slot.message);
      const board = newBoardMeta(context.user, title, slot.owned);
      await store.createBoard(board, templateObjects(template ?? 'blank'));
      // A connection limited to chosen boards gets the boards it makes.
      if (scope && !scope.all) {
        if (context.grantId)
          await oauthStore.addBoard(context.grantId, board.id);
        scope.ids = [...scope.ids, board.id];
      }
      return `Created the board "${title}" (id ${board.id}). Open it here: ${boardLink(context, board.id)}`;
    },
  );

  tool(
    'add_sticky_notes',
    {
      title: 'Add sticky notes',
      description:
        'Adds sticky notes to a board, up to 100 at a time. Good for ideas, revision points, questions and to-dos. Without x/y they are laid out in a neat grid below what is already there.',
      inputSchema: {
        board_id: boardIdSchema,
        page: pageSchema,
        notes: z
          .array(
            z.object({
              text: z.string().max(2000).describe('What the note says.'),
              color: z
                .string()
                .max(20)
                .optional()
                .describe('yellow (default), pink, green, blue or purple.'),
              x: coordinate.optional().describe('Left edge, in board pixels.'),
              y: coordinate.optional().describe('Top edge, in board pixels.'),
              size: z
                .number()
                .min(80)
                .max(600)
                .optional()
                .describe('Width and height in pixels. Default 200.'),
              ref: refSchema,
            }),
          )
          .min(1)
          .max(MAX_ITEMS),
      },
    },
    async ({ board_id, page, notes }) => {
      const { board } = await editable(context, board_id);
      const target = findPage(board, page);
      const existing = (await store.getObjects(board_id)).filter(
        (object) => pageOf(object, board.pages) === target.id,
      );
      const sizes = notes.map((note) => ({
        width: note.size ?? 200,
        height: note.size ?? 200,
      }));
      const spots = placeInGrid(existing, sizes);
      // Notes given a spot are moved down past anything they would cover.
      const taken = existing.map(boundsOf);
      const places = notes.map((note, index) => {
        const box = clearOf(
          {
            x: note.x ?? spots[index]!.x,
            y: note.y ?? spots[index]!.y,
            ...sizes[index]!,
          },
          taken,
          GAP / 2,
        );
        taken.push(box);
        return { x: round(box.x), y: round(box.y) };
      });
      const made = notes.map((note, index): BoardObject => ({
        id: idFor(note.ref),
        kind: 'sticky',
        ...places[index]!,
        width: sizes[index]!.width,
        height: sizes[index]!.height,
        text: note.text,
        color: noteColor(note.color),
        strokeWidth: 1,
        fontSize: 18,
        page: target.id,
      }));
      await apply(board_id, made.map(create));
      return `Added ${made.length} sticky notes to "${board.title}" (page ${target.name}). Ids: ${made.map((item) => item.id).join(', ')}. ${boardLink(context, board_id)}`;
    },
  );

  tool(
    'add_text',
    {
      title: 'Add text',
      description:
        'Adds text to a board: titles, headings, labels or paragraphs. Use \\n for new lines. Without x/y it goes below what is already there.',
      inputSchema: {
        board_id: boardIdSchema,
        page: pageSchema,
        items: z
          .array(
            z.object({
              text: z.string().min(1).max(5000),
              size: z
                .enum(['small', 'normal', 'heading', 'title'])
                .optional()
                .describe(
                  'small 18px, normal 28px (default), heading 40px, title 56px.',
                ),
              color: colorSchema.optional(),
              x: coordinate.optional().describe('Left edge, in board pixels.'),
              y: coordinate.optional().describe('Top edge, in board pixels.'),
              width: z
                .number()
                .min(120)
                .max(3000)
                .optional()
                .describe(
                  'Longest line, in pixels; longer lines wrap. Default 800 (1200 for headings and titles).',
                ),
              ref: refSchema,
            }),
          )
          .min(1)
          .max(MAX_ITEMS),
      },
    },
    async ({ board_id, page, items }) => {
      const { board } = await editable(context, board_id);
      const target = findPage(board, page);
      const existing = (await store.getObjects(board_id)).filter(
        (object) => pageOf(object, board.pages) === target.id,
      );
      const fontSizes = items.map(
        (item) =>
          ({ small: 18, normal: 28, heading: 40, title: 56 })[
            item.size ?? 'normal'
          ],
      );
      // Text without a position stacks downward in one column, and nothing
      // lands on what is already there.
      const place = placer(existing);
      const made = items.map((item, index): BoardObject => {
        const fontSize = fontSizes[index]!;
        const wrapped = wrapText(
          item.text,
          fontSize,
          item.width ?? (fontSize >= 40 ? 1200 : 800),
        );
        const spot = place(textSize(wrapped, fontSize), item);
        return {
          id: idFor(item.ref),
          kind: 'text',
          ...spot,
          text: wrapped,
          color: inkColor(item.color),
          strokeWidth: 2,
          fontSize,
          page: target.id,
        };
      });
      await apply(board_id, made.map(create));
      return `Added ${made.length} text items to "${board.title}" (page ${target.name}). Ids: ${made.map((item) => item.id).join(', ')}. ${boardLink(context, board_id)}`;
    },
  );

  tool(
    'add_shapes',
    {
      title: 'Add shapes and arrows',
      description:
        'Adds shapes (rectangles, ellipses, diamonds, stars and more), each with optional text inside, and arrows or lines. An arrow can connect two items by id or ref ("from"/"to"), and it then runs neatly between their edges; or give it x1/y1/x2/y2. Shapes and arrows are drawn in a hand-drawn style. Use this for mind maps, flowcharts, cycles, timelines and other box-and-arrow diagrams; send every shape and arrow in one call. For pictures and labelled illustrations use add_drawing instead.',
      inputSchema: {
        board_id: boardIdSchema,
        page: pageSchema,
        shapes: z
          .array(
            z.object({
              kind: z
                .enum([...SHAPE_KINDS, 'arrow', 'line'])
                .describe(
                  'rect, ellipse, diamond, triangle, right-triangle, parallelogram, trapezoid, pentagon, hexagon, star, cylinder, bubble (speech bubble), arrow or line.',
                ),
              label: z
                .string()
                .max(500)
                .optional()
                .describe(
                  'Shape: text written inside it; keep it short (a few words). The shape grows to fit and the text wraps. Arrow: a small caption beside it, such as "Yes" or "No".',
                ),
              x: coordinate
                .optional()
                .describe('Shape: left edge in board pixels.'),
              y: coordinate
                .optional()
                .describe('Shape: top edge in board pixels.'),
              width: z
                .number()
                .min(10)
                .max(4000)
                .optional()
                .describe('Default 200.'),
              height: z
                .number()
                .min(10)
                .max(4000)
                .optional()
                .describe('Default 120.'),
              color: colorSchema
                .optional()
                .describe('Outline colour. Default black.'),
              fill: z
                .enum(['none', 'light', 'solid'])
                .optional()
                .describe(
                  'Shape fill: none (default for shapes with a label), light hatching (default for empty shapes), or solid colour.',
                ),
              from: z
                .string()
                .max(100)
                .optional()
                .describe(
                  'Arrow/line: the id or ref of the item it starts at.',
                ),
              to: z
                .string()
                .max(100)
                .optional()
                .describe(
                  'Arrow/line: the id or ref of the item it points to.',
                ),
              x1: coordinate.optional(),
              y1: coordinate.optional(),
              x2: coordinate.optional(),
              y2: coordinate.optional(),
              ref: refSchema,
            }),
          )
          .min(1)
          .max(MAX_ITEMS),
        layout: z
          .enum(['auto', 'flow-down', 'flow-right', 'manual'])
          .optional()
          .describe(
            'auto (default): shapes joined by arrows in this call are arranged as a tidy flowchart, top to bottom, below what is already on the page, and any x/y you gave them is ignored; other shapes keep their x/y or go in a grid. flow-down / flow-right: always arrange as a flowchart in that direction. manual: use your x/y exactly (shapes are still nudged down if they would overlap).',
          ),
      },
    },
    async ({ board_id, page, shapes, layout = 'auto' }) => {
      const { board } = await editable(context, board_id);
      const target = findPage(board, page);
      const objects = await store.getObjects(board_id);
      const existing = objects.filter(
        (object) => pageOf(object, board.pages) === target.id,
      );
      const isLink = (shape: (typeof shapes)[number]) =>
        shape.kind === 'arrow' || shape.kind === 'line';
      const boxes = shapes.filter((shape) => !isLink(shape));
      // Each shape sized to hold its label, the label wrapped to fit.
      const fitted = boxes.map((shape) =>
        shape.label?.trim()
          ? fitLabel(shape.kind, shape.label, shape)
          : {
              text: '',
              width: shape.width ?? 200,
              height: shape.height ?? 120,
              label: undefined,
            },
      );
      // Arrows between shapes of this call decide the flowchart's layers.
      const indexOf = new Map(
        boxes.flatMap((shape, index) =>
          shape.ref ? [[shape.ref, index]] : [],
        ),
      );
      const edges = shapes.flatMap((shape): [number, number][] => {
        if (!isLink(shape) || !shape.from || !shape.to) return [];
        const [from, to] = [indexOf.get(shape.from), indexOf.get(shape.to)];
        return from === undefined || to === undefined ? [] : [[from, to]];
      });
      const flow =
        layout === 'flow-down' || layout === 'flow-right'
          ? layout
          : layout === 'auto' && edges.length
            ? 'flow-down'
            : null;
      const content = unionOf(existing.map(boundsOf));
      const below = content
        ? { x: content.x, y: content.y + content.height + GAP * 3 }
        : { x: 0, y: 0 };
      const taken = existing.map(boundsOf);
      let places: { x: number; y: number }[];
      if (flow) {
        const relative = layeredLayout(
          fitted,
          edges,
          flow === 'flow-down' ? 'down' : 'right',
        );
        places = relative.map((point) => ({
          x: round(below.x + point.x),
          y: round(below.y + point.y),
        }));
      } else {
        const grid = placeInGrid(existing, fitted);
        places = fitted.map((size, index) => {
          const shape = boxes[index]!;
          const wanted = {
            x: shape.x ?? grid[index]!.x,
            y: shape.y ?? grid[index]!.y,
            ...size,
          };
          const box = clearOf(wanted, taken, GAP / 2);
          taken.push(box);
          return { x: round(box.x), y: round(box.y) };
        });
      }

      const refs = new Map<string, BoardObject>();
      const made: BoardObject[] = [];
      // Shapes first, so arrows in the same call can point at them.
      boxes.forEach((shape, index) => {
        const { width, height, text, label } = fitted[index]!;
        const color = inkColor(shape.color);
        const object: BoardObject = {
          id: idFor(shape.ref),
          kind: shape.kind as BoardObject['kind'],
          ...places[index]!,
          width,
          height,
          color,
          strokeWidth: 2,
          // Labelled shapes default to no fill, so their text reads clearly;
          // empty ones keep the light hatching.
          ...((shape.fill ?? (label ? 'none' : 'light')) === 'none'
            ? { fillColor: '#ffffff00' }
            : shape.fill === 'solid'
              ? { fillColor: color }
              : {}),
          page: target.id,
        };
        made.push(object);
        if (shape.ref) refs.set(shape.ref, object);
        if (label)
          made.push({
            id: randomUUID(),
            kind: 'text',
            x: round(object.x + label.x),
            y: round(object.y + label.y),
            width: round(label.width),
            align: 'center',
            text,
            color: shape.fill === 'solid' ? '#ffffff' : '#1b1b1b',
            strokeWidth: 2,
            fontSize: LABEL_FONT_SIZE,
            page: target.id,
          });
      });
      // Arrows that run back against the flow (a "try again" loop) go round
      // the outside of the diagram instead of cutting across it.
      const diagram = unionOf(
        made.filter((object) => object.kind !== 'text').map(boundsOf),
      );
      let loops = 0;
      for (const shape of shapes) {
        if (!isLink(shape)) continue;
        const from = flow && shape.from ? refs.get(shape.from) : undefined;
        const to = flow && shape.to ? refs.get(shape.to) : undefined;
        if (from && to && diagram) {
          const [a, b] = [boundsOf(from), boundsOf(to)];
          const down = flow === 'flow-down';
          const backward = down
            ? centre(b).y <= centre(a).y + 1
            : centre(b).x <= centre(a).x + 1;
          if (backward) {
            const lane =
              (down ? diagram.x + diagram.width : diagram.y + diagram.height) +
              GAP +
              loops++ * 28;
            // Out of the side facing the lane, along it, and back in.
            const start = down
              ? { x: a.x + a.width + 8, y: centre(a).y }
              : { x: centre(a).x, y: a.y + a.height + 8 };
            const end = down
              ? { x: b.x + b.width + 8, y: centre(b).y }
              : { x: centre(b).x, y: b.y + b.height + 8 };
            const turn1 = down
              ? { x: lane, y: start.y }
              : { x: start.x, y: lane };
            const turn2 = down ? { x: lane, y: end.y } : { x: end.x, y: lane };
            const segment = (
              kind: 'line' | 'arrow',
              p: { x: number; y: number },
              q: { x: number; y: number },
              id: string = randomUUID(),
            ): BoardObject => ({
              id,
              kind,
              x: round(p.x),
              y: round(p.y),
              points: [0, 0, round(q.x - p.x), round(q.y - p.y)],
              color: inkColor(shape.color),
              strokeWidth: 2,
              page: target.id,
            });
            made.push(
              segment('line', start, turn1),
              segment('line', turn1, turn2),
              segment(
                shape.kind === 'arrow' ? 'arrow' : 'line',
                turn2,
                end,
                idFor(shape.ref),
              ),
            );
            if (shape.label?.trim()) {
              const text = wrapText(shape.label, CAPTION_FONT_SIZE, 140);
              const size = textSize(text, CAPTION_FONT_SIZE);
              const middle = {
                x: (turn1.x + turn2.x) / 2,
                y: (turn1.y + turn2.y) / 2,
              };
              made.push({
                id: randomUUID(),
                kind: 'text',
                x: round(down ? middle.x + 10 : middle.x - size.width / 2),
                y: round(down ? middle.y - size.height / 2 : middle.y + 8),
                width: round(size.width),
                text,
                color: '#8a877f',
                strokeWidth: 2,
                fontSize: CAPTION_FONT_SIZE,
                page: target.id,
              });
            }
            continue;
          }
        }
        let start: { x: number; y: number };
        let end: { x: number; y: number };
        if (shape.from && shape.to) {
          const from = resolveTarget(shape.from, existing, refs);
          const to = resolveTarget(shape.to, existing, refs);
          if (!from || !to)
            throw new ToolError(
              `I couldn't find "${!from ? shape.from : shape.to}" on that page. Use an id from get_board or a ref you gave a shape.`,
            );
          const [a, b] = [boundsOf(from), boundsOf(to)];
          start = shapeEdge(from.kind, a, centre(b), 8);
          end = shapeEdge(to.kind, b, centre(a), 8);
        } else if (
          shape.x1 !== undefined &&
          shape.y1 !== undefined &&
          shape.x2 !== undefined &&
          shape.y2 !== undefined
        ) {
          start = { x: shape.x1, y: shape.y1 };
          end = { x: shape.x2, y: shape.y2 };
        } else
          throw new ToolError(
            'Each arrow or line needs "from" and "to", or x1, y1, x2 and y2.',
          );
        const object: BoardObject = {
          id: idFor(shape.ref),
          kind: shape.kind as BoardObject['kind'],
          x: round(start.x),
          y: round(start.y),
          points: [0, 0, round(end.x - start.x), round(end.y - start.y)],
          color: inkColor(shape.color),
          strokeWidth: 2,
          page: target.id,
        };
        made.push(object);
        if (shape.ref) refs.set(shape.ref, object);
        if (shape.label?.trim()) {
          // A caption beside the arrow's middle, off to one side of it.
          const text = wrapText(shape.label, CAPTION_FONT_SIZE, 140);
          const size = textSize(text, CAPTION_FONT_SIZE);
          const [dx, dy] = [end.x - start.x, end.y - start.y];
          const length = Math.hypot(dx, dy) || 1;
          const normal = { x: -dy / length, y: dx / length };
          const away =
            10 +
            (Math.abs(normal.x) * size.width) / 2 +
            (Math.abs(normal.y) * size.height) / 2;
          const mid = {
            x: (start.x + end.x) / 2 + normal.x * away,
            y: (start.y + end.y) / 2 + normal.y * away,
          };
          made.push({
            id: randomUUID(),
            kind: 'text',
            x: round(mid.x - size.width / 2),
            y: round(mid.y - size.height / 2),
            width: round(size.width),
            align: 'center',
            text,
            color: '#8a877f',
            strokeWidth: 2,
            fontSize: CAPTION_FONT_SIZE,
            page: target.id,
          });
        }
      }
      await apply(board_id, made.map(create));
      return `Added ${shapes.length} shapes and arrows to "${board.title}" (page ${target.name}). Ids: ${made.map((item) => item.id).join(', ')}. ${boardLink(context, board_id)}`;
    },
  );

  tool(
    'add_page',
    {
      title: 'Add a page',
      description:
        'Adds a new page (like a new slide or sheet) to a board and returns its name and id. Use it for each new lesson, topic or section, then pass the page name to the add_ tools so the content goes there. If a page with that name already exists, it is used instead.',
      inputSchema: {
        board_id: boardIdSchema,
        name: z
          .string()
          .trim()
          .min(1)
          .max(60)
          .describe('The page name, like "Lesson 2: The heart".'),
      },
    },
    async ({ board_id, name }) => {
      const { board } = await editable(context, board_id);
      const same = board.pages.find(
        (item) => item.name.trim().toLowerCase() === name.toLowerCase(),
      );
      if (same)
        return `The board already has a page called "${same.name}" (id ${same.id}); use it with page "${same.name}".`;
      if (board.pages.length >= MAX_PAGES)
        throw new ToolError(`A board can have up to ${MAX_PAGES} pages.`);
      const added: Page = {
        id: `pg${randomUUID().replace(/-/g, '').slice(0, 10)}`,
        name,
      };
      const pages = [...board.pages, added];
      const updatedAt = new Date().toISOString();
      await store.updateMeta(board.id, { pages, updatedAt });
      broadcastBoard({ ...board, pages, updatedAt });
      return `Added page ${pages.length}, "${name}" (id ${added.id}), to "${board.title}". Pass page "${name}" to the add_ tools to put content on it. ${boardLink(context, board_id)}`;
    },
  );

  tool(
    'search_library',
    {
      title: 'Search the teaching library',
      description:
        'Searches CanvaRoom’s library of ready-made, properly typeset teaching items: maths formulas and identities (algebra, trigonometry, calculus, differential equations, statistics), multiplication tables, formula tables, geometry, physics, Greek symbols, vectors and the periodic table. Returns item names to use with add_from_library. Prefer these over writing formulas or tables yourself.',
      inputSchema: {
        query: z
          .string()
          .trim()
          .max(100)
          .describe(
            'Words to look for, like "quadratic formula", "unit circle", "times table 7" or "periodic table". Leave empty to list the packs.',
          ),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query }) => {
      const entries = await libraryEntries(context.origin).catch(() => {
        throw new ToolError(
          'The library can’t be reached right now. Please try again.',
        );
      });
      if (!query) {
        const packs = new Map<string, { title: string; count: number }>();
        for (const entry of entries) {
          const pack = packs.get(entry.pack) ?? {
            title: `${entry.packTitle} (${entry.subject})`,
            count: 0,
          };
          pack.count++;
          packs.set(entry.pack, pack);
        }
        return [
          'Library packs (search by topic to see their items):',
          ...[...packs.entries()].map(
            ([id, pack]) =>
              `- ${pack.title}: ${pack.count} items, pack "${id}"`,
          ),
        ].join('\n');
      }
      const found = searchLibrary(entries, query).slice(0, 20);
      if (!found.length)
        return `Nothing in the library matches "${query}". Search with other words, or leave the query empty to list the packs.`;
      return [
        `Library items matching "${query}" (use the name with add_from_library):`,
        ...found.map(
          (entry) =>
            `- ${entry.pack}/${entry.id}: "${entry.title}" — ${entry.packTitle}, ${entry.width}×${entry.height}`,
        ),
      ].join('\n');
    },
  );

  tool(
    'add_from_library',
    {
      title: 'Add library items',
      description:
        'Adds ready-made items from the teaching library (find them with search_library) to a board. Without x/y they go below what is already there, without overlapping anything.',
      inputSchema: {
        board_id: boardIdSchema,
        page: pageSchema,
        items: z
          .array(
            z.object({
              name: z
                .string()
                .max(120)
                .describe(
                  'The item, as search_library lists it: "pack/item", like "trigonometry/unit-circle".',
                ),
              x: coordinate.optional().describe('Left edge, in board pixels.'),
              y: coordinate.optional().describe('Top edge, in board pixels.'),
              width: z
                .number()
                .min(60)
                .max(3000)
                .optional()
                .describe(
                  'Width on the board; the height follows. Default: its own size, at most 900.',
                ),
              ref: refSchema,
            }),
          )
          .min(1)
          .max(20),
      },
    },
    async ({ board_id, page, items }) => {
      const { board } = await editable(context, board_id);
      const target = findPage(board, page);
      const entries = await libraryEntries(context.origin).catch(() => {
        throw new ToolError(
          'The library can’t be reached right now. Please try again.',
        );
      });
      const chosen = items.map((item) => {
        const name = item.name.trim().toLowerCase();
        const entry =
          entries.find((entry) => `${entry.pack}/${entry.id}` === name) ??
          entries.find((entry) => entry.id === name);
        if (!entry)
          throw new ToolError(
            `There is no library item "${item.name}". Use search_library to find the right name.`,
          );
        return { item, entry };
      });
      const existing = (await store.getObjects(board_id)).filter(
        (object) => pageOf(object, board.pages) === target.id,
      );
      const place = placer(existing);
      const made = chosen.map(({ item, entry }): BoardObject => {
        const size = displaySize(entry, item.width);
        return {
          id: idFor(item.ref),
          kind: 'image',
          ...place(size, item),
          ...size,
          src: librarySrc(entry),
          text: entry.title,
          color: '#1b1b1b',
          strokeWidth: 2,
          page: target.id,
        };
      });
      await apply(board_id, made.map(create));
      return `Added ${made.map((object) => `"${object.text}" [${object.id}] at (${object.x}, ${object.y}) ${object.width}×${object.height}`).join(', ')} to "${board.title}" (page ${target.name}). ${boardLink(context, board_id)}`;
    },
  );

  tool(
    'add_table',
    {
      title: 'Add a table',
      description:
        'Adds a neat table: columns sized to their contents, long entries wrapped, a tinted header row and banded rows. Good for comparisons, data, timetables and summaries. Without x/y it goes below what is already there.',
      inputSchema: {
        board_id: boardIdSchema,
        page: pageSchema,
        rows: z
          .array(z.array(z.string().max(300)).min(1).max(12))
          .min(1)
          .max(40)
          .describe(
            'The cells, row by row, as text. The first row is the header unless header is false.',
          ),
        header: z
          .boolean()
          .optional()
          .describe('Whether the first row is a header. Default true.'),
        title: z
          .string()
          .max(100)
          .optional()
          .describe('A caption shown above the table.'),
        color: colorSchema.optional().describe('Header colour. Default blue.'),
        x: coordinate.optional().describe('Left edge, in board pixels.'),
        y: coordinate.optional().describe('Top edge, in board pixels.'),
        ref: refSchema,
      },
    },
    async ({
      board_id,
      page,
      rows,
      header = true,
      title,
      color,
      x,
      y,
      ref,
    }) => {
      const { board } = await editable(context, board_id);
      const target = findPage(board, page);
      const table = tableSvg(rows, {
        header,
        title: title?.trim() || undefined,
        color: inkColor(color, INK.blue!),
      });
      const existing = (await store.getObjects(board_id)).filter(
        (object) => pageOf(object, board.pages) === target.id,
      );
      const size = { width: table.width, height: table.height };
      const object: BoardObject = {
        id: idFor(ref),
        kind: 'image',
        ...placer(existing)(size, { x, y }),
        ...size,
        src: svgSrc(table.svg),
        // The contents, so get_board and search can read the table back.
        text: [
          ...(title?.trim() ? [`Table: ${title.trim()}`] : ['Table']),
          ...rows.map((row) => row.join(' | ')),
        ]
          .join('\n')
          .slice(0, 20_000),
        color: '#1b1b1b',
        strokeWidth: 2,
        page: target.id,
      };
      await apply(board_id, [create(object)]);
      return `Added a ${rows.length}×${Math.max(...rows.map((row) => row.length))} table [${object.id}] at (${object.x}, ${object.y}), ${object.width}×${object.height}, to "${board.title}" (page ${target.name}). To change it, delete it and add it again. ${boardLink(context, board_id)}`;
    },
  );

  tool(
    'add_drawing',
    {
      title: 'Add a drawing',
      description:
        'Adds a picture you draw yourself as SVG: illustrations and labelled diagrams such as the heart, a plant cell, the water cycle, an electric circuit, a map, lab apparatus or a geometry figure. It appears on the board as an image. Use add_shapes instead for flowcharts and mind maps made of boxes and arrows. Rules: one <svg> with a viewBox and nothing outside it (no scripts, event handlers, links, external images or fonts); write labels as <text> with font-family="sans-serif".',
      inputSchema: {
        board_id: boardIdSchema,
        page: pageSchema,
        svg: z
          .string()
          .min(20)
          .max(300_000)
          .describe('The complete <svg>…</svg> markup, with a viewBox.'),
        title: z
          .string()
          .trim()
          .min(1)
          .max(120)
          .describe(
            'What the drawing shows, like "Labelled diagram of the human heart". Shown in get_board.',
          ),
        width: z
          .number()
          .min(60)
          .max(3000)
          .optional()
          .describe(
            'Width on the board; the height follows. Default: the viewBox width, at most 900.',
          ),
        x: coordinate.optional().describe('Left edge, in board pixels.'),
        y: coordinate.optional().describe('Top edge, in board pixels.'),
        ref: refSchema,
      },
    },
    async ({ board_id, page, svg, title, width, x, y, ref }) => {
      const { board } = await editable(context, board_id);
      const target = findPage(board, page);
      const problem = svgProblem(svg);
      if (problem) throw new ToolError(problem);
      const natural = svgSize(svg);
      if (!natural)
        throw new ToolError(
          'Give the <svg> a viewBox (like viewBox="0 0 800 600") so I know its size.',
        );
      const existing = (await store.getObjects(board_id)).filter(
        (object) => pageOf(object, board.pages) === target.id,
      );
      const size = displaySize(natural, width);
      const object: BoardObject = {
        id: idFor(ref),
        kind: 'image',
        ...placer(existing)(size, { x, y }),
        ...size,
        src: svgSrc(svg),
        text: title,
        color: '#1b1b1b',
        strokeWidth: 2,
        page: target.id,
      };
      await apply(board_id, [create(object)]);
      return `Added the drawing "${title}" [${object.id}] at (${object.x}, ${object.y}), ${object.width}×${object.height}, to "${board.title}" (page ${target.name}). To change it, delete it and add a new version. ${boardLink(context, board_id)}`;
    },
  );

  tool(
    'update_object',
    {
      title: 'Change an item',
      description:
        'Changes one item on a board: its text, position, size or colour. Only the fields given change. Get ids from get_board.',
      inputSchema: {
        board_id: boardIdSchema,
        object_id: z.string().min(1).max(100),
        text: z.string().max(5000).optional(),
        x: coordinate.optional(),
        y: coordinate.optional(),
        width: z.number().min(10).max(4000).optional(),
        height: z.number().min(10).max(4000).optional(),
        color: colorSchema.optional(),
        fill: z.enum(['none', 'light', 'solid']).optional(),
      },
    },
    async ({ board_id, object_id, ...changes }) => {
      const { board } = await editable(context, board_id);
      const object = (await store.getObjects(board_id)).find(
        (item) => item.id === object_id,
      );
      if (!object)
        throw new ToolError('That item is not on this board any more.');
      const fields: Partial<BoardObject> = {};
      if (changes.text !== undefined) {
        if (object.kind !== 'text' && object.kind !== 'sticky')
          throw new ToolError(
            'Only text and sticky notes have text. To label a shape, add text inside it with add_text.',
          );
        fields.text = changes.text;
      }
      for (const key of ['x', 'y', 'width', 'height'] as const)
        if (changes[key] !== undefined) fields[key] = changes[key];
      if (changes.color !== undefined)
        fields.color =
          object.kind === 'sticky'
            ? noteColor(changes.color)
            : inkColor(changes.color);
      if (changes.fill !== undefined)
        fields.fillColor =
          changes.fill === 'none'
            ? '#ffffff00'
            : changes.fill === 'solid'
              ? (fields.color ?? object.color).slice(0, 7)
              : `${(fields.color ?? object.color).slice(0, 7)}1f`;
      if (!Object.keys(fields).length)
        throw new ToolError('Tell me what to change.');
      if (!objectSchema.safeParse({ ...object, ...fields }).success)
        throw new ToolError('Those values are not allowed for this item.');
      const op: Operation = {
        id: randomUUID(),
        type: 'update',
        objectId: object_id,
        fields,
      };
      await store.applyOperation(board_id, op);
      broadcast(board_id, { t: 'op', op, by: 'server' });
      return `Updated ${describeObject({ ...object, ...fields })} on "${board.title}".`;
    },
  );

  tool(
    'delete_objects',
    {
      title: 'Delete items',
      description:
        'Deletes items from a board by id. Ask the person before deleting anything they made. Collaborators can bring items back with undo.',
      inputSchema: {
        board_id: boardIdSchema,
        object_ids: z.array(z.string().min(1).max(100)).min(1).max(MAX_ITEMS),
      },
      annotations: { destructiveHint: true },
    },
    async ({ board_id, object_ids }) => {
      const { board } = await editable(context, board_id);
      const present = new Set(
        (await store.getObjects(board_id)).map((object) => object.id),
      );
      const ids = object_ids.filter((id) => present.has(id));
      if (!ids.length)
        throw new ToolError('None of those items are on this board.');
      await apply(
        board_id,
        ids.map((objectId) => ({
          id: randomUUID(),
          type: 'delete',
          objectId,
        })),
      );
      return `Deleted ${ids.length} items from "${board.title}".`;
    },
  );

  return server;
}

function unauthorized(request: FastifyRequest, reply: FastifyReply) {
  return reply
    .code(401)
    .header(
      'WWW-Authenticate',
      `Bearer resource_metadata="${resourceMetadataUrl(request)}"`,
    )
    .send({
      error: 'invalid_token',
      error_description: 'Connect your CanvaRoom account to continue.',
    });
}

export function registerMcp(
  app: FastifyInstance,
  allow: (
    reply: FastifyReply,
    key: string,
    limit: number,
    windowSeconds: number,
  ) => Promise<boolean>,
  clientIp: (request: FastifyRequest) => string,
) {
  app.post('/mcp', async (request, reply) => {
    // Every request costs a token lookup, so callers are limited by address
    // before that, and by account after it.
    if (!(await allow(reply, `mcp-ip:${clientIp(request)}`, 600, 60))) return;
    const grant = await bearerGrant(request);
    if (!grant) return unauthorized(request, reply);
    if (!(await allow(reply, `mcp:${grant.userId}`, 240, 60))) return;
    const account = await store.getAccount(grant.userId);
    if (!account) return unauthorized(request, reply);
    const user = publicUser(account);
    if (user.guest) return unauthorized(request, reply);
    const server = buildServer({
      user,
      writable: canWrite(grant),
      origin: originOf(request),
      boards: structuredClone(grant.boards),
      grantId: grant.id,
    });
    // Stateless (no session id generator): a fresh server and transport
    // answer each request.
    const transport = new StreamableHTTPServerTransport({
      enableJsonResponse: true,
    });
    // The transport writes the response itself; keep the headers set so far.
    for (const [name, value] of Object.entries(reply.getHeaders()))
      if (value !== undefined) reply.raw.setHeader(name, value);
    reply.hijack();
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(request.raw, reply.raw, request.body);
  });

  // Server-sent streams and sessions are not used.
  const notAllowed = async (_request: FastifyRequest, reply: FastifyReply) =>
    reply
      .code(405)
      .header('Allow', 'POST, OPTIONS')
      .send({ error: 'Use POST for MCP requests.' });
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);
}
