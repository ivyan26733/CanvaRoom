// Layout for diagrams drawn by AI assistants: shapes sized to fit their
// labels, labels wrapped to fit their shapes, and connected shapes arranged
// in tidy layers so nothing lands on anything else.

export type Size = { width: number; height: number };
export type Point = { x: number; y: number };
export type Box = Point & Size;

/** Board text is handwritten (Kalam); this is its average glyph width. */
const CHAR_WIDTH = 0.56;
const LINE_HEIGHT = 1.3;
/** Room kept between a label and its shape's outline. */
const PADDING = 18;
/** The widest a label line gets before it wraps. */
const MAX_LABEL_WIDTH = 220;

export const LABEL_FONT_SIZE = 20;

export function textSize(text: string, fontSize: number): Size {
  const lines = text.split('\n');
  const longest = Math.max(1, ...lines.map((line) => line.length));
  return {
    width: longest * fontSize * CHAR_WIDTH,
    height: lines.length * fontSize * LINE_HEIGHT,
  };
}

/** Wraps text into lines of at most `maxWidth`, breaking between words. */
export function wrapText(text: string, fontSize: number, maxWidth: number) {
  const perLine = Math.max(4, Math.floor(maxWidth / (fontSize * CHAR_WIDTH)));
  const lines: string[] = [];
  for (const paragraph of text.trim().split('\n')) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      // A word longer than a whole line is split across lines.
      for (let rest = word; rest;) {
        const room = perLine - (line ? line.length + 1 : 0);
        if (rest.length <= room) {
          line = line ? `${line} ${rest}` : rest;
          rest = '';
        } else if (line) {
          lines.push(line);
          line = '';
        } else {
          lines.push(rest.slice(0, perLine));
          rest = rest.slice(perLine);
        }
      }
    }
    lines.push(line);
  }
  return lines.join('\n');
}

/**
 * How much bigger than its label each shape must be for the label to sit
 * inside its outline (a diamond's inner box is half its width and height),
 * and where in the shape the label's centre goes (0–1 of the height).
 */
const FIT: Record<string, { grow: [number, number]; middle: number }> = {
  rect: { grow: [1, 1], middle: 0.5 },
  ellipse: { grow: [1.42, 1.42], middle: 0.5 },
  diamond: { grow: [2, 2], middle: 0.5 },
  triangle: { grow: [2, 1.7], middle: 0.64 },
  'right-triangle': { grow: [2, 2], middle: 0.68 },
  parallelogram: { grow: [1.45, 1], middle: 0.5 },
  trapezoid: { grow: [1.45, 1], middle: 0.5 },
  pentagon: { grow: [1.45, 1.4], middle: 0.55 },
  hexagon: { grow: [1.35, 1.15], middle: 0.5 },
  star: { grow: [2.6, 2.6], middle: 0.55 },
  cylinder: { grow: [1, 1.35], middle: 0.56 },
  bubble: { grow: [1, 1.4], middle: 0.4 },
};

/**
 * A shape's size and label, fitted together: the label wraps to a sensible
 * width and the shape grows (never shrinks below what was asked) to hold it.
 * Returns the wrapped label and where its box sits inside the shape.
 */
export function fitLabel(
  kind: string,
  label: string,
  requested: { width?: number | undefined; height?: number | undefined },
  fontSize = LABEL_FONT_SIZE,
) {
  const fit = FIT[kind] ?? FIT.rect!;
  // Wrap to the room the requested width leaves, but never narrower than a
  // few words, so a small shape grows rather than stacking one word a line.
  // Diamonds and stars double their label's size, so their labels wrap
  // narrower to keep the shape compact.
  const widest = fit.grow[0] >= 2 ? 150 : MAX_LABEL_WIDTH;
  const room = requested.width
    ? requested.width / fit.grow[0] - PADDING * 2
    : widest;
  const text = wrapText(label, fontSize, Math.max(120, room));
  const size = textSize(text, fontSize);
  const width = Math.max(
    requested.width ?? 0,
    Math.ceil((size.width + PADDING * 2) * fit.grow[0]),
    kind === 'rect' ? 160 : 120,
  );
  const height = Math.max(
    requested.height ?? 0,
    Math.ceil((size.height + PADDING * 2) * fit.grow[1]),
    kind === 'rect' ? 72 : 80,
  );
  return {
    text,
    width,
    height,
    label: {
      x: width / 2 - size.width / 2,
      y: height * fit.middle - size.height / 2,
      ...size,
    },
  };
}

/** Where the line from a shape's centre toward `toward` crosses its outline. */
export function edgePoint(
  kind: string,
  box: Box,
  toward: Point,
  gap: number,
): Point {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const dx = toward.x - cx;
  const dy = toward.y - cy;
  if (!dx && !dy) return { x: cx, y: cy };
  const [rx, ry] = [box.width / 2, box.height / 2];
  const t =
    kind === 'ellipse'
      ? 1 / Math.hypot(dx / rx, dy / ry)
      : kind === 'diamond'
        ? 1 / (Math.abs(dx) / rx + Math.abs(dy) / ry)
        : Math.min(
            dx ? rx / Math.abs(dx) : Infinity,
            dy ? ry / Math.abs(dy) : Infinity,
          );
  const out = t + gap / Math.hypot(dx, dy);
  return { x: cx + dx * out, y: cy + dy * out };
}

/**
 * Arranges connected shapes in layers, like a flowchart: each shape goes one
 * layer past everything that points to it, shapes in a layer are ordered to
 * keep arrows short and uncrossed, and every layer is centred. Positions are
 * top-left corners relative to (0, 0).
 */
export function layeredLayout(
  sizes: Size[],
  edges: [number, number][],
  direction: 'down' | 'right' = 'down',
  gaps = { layer: 90, sibling: 60 },
): Point[] {
  const count = sizes.length;
  const children: number[][] = sizes.map(() => []);
  const parents: number[][] = sizes.map(() => []);
  // Drop arrows that close a loop (a "try again" back to an earlier step),
  // so layers are well defined; they are still drawn, just not ranked.
  const state = new Array<0 | 1 | 2>(count).fill(0);
  const forward: [number, number][] = [];
  const visit = (node: number) => {
    state[node] = 1;
    for (const [from, to] of edges)
      if (from === node && from !== to) {
        if (state[to] === 1) continue;
        forward.push([from, to]);
        if (state[to] === 0) visit(to);
      }
    state[node] = 2;
  };
  const roots = sizes
    .map((_, index) => index)
    .filter((index) => !edges.some(([, to]) => to === index));
  for (const node of [...roots, ...sizes.keys()])
    if (state[node] === 0) visit(node);
  const seen = new Set<string>();
  for (const [from, to] of forward) {
    if (seen.has(`${from}>${to}`)) continue;
    seen.add(`${from}>${to}`);
    children[from]!.push(to);
    parents[to]!.push(from);
  }

  // Longest path from a root: a shape sits below all of its parents.
  const layer = new Array<number>(count).fill(0);
  const order: number[] = [];
  const indegree = parents.map((list) => list.length);
  const queue = sizes.map((_, index) => index).filter((i) => !indegree[i]);
  while (queue.length) {
    const node = queue.shift()!;
    order.push(node);
    for (const child of children[node]!) {
      layer[child] = Math.max(layer[child]!, layer[node]! + 1);
      if (--indegree[child]! === 0) queue.push(child);
    }
  }
  const layers: number[][] = [];
  for (let node = 0; node < count; node++)
    (layers[layer[node]!] ??= []).push(node);

  // Order each layer by where its parents sit, then by where its children
  // sit, which untangles most crossings in a couple of passes.
  const position = new Array<number>(count).fill(0);
  const index = () =>
    layers.forEach((nodes) => nodes.forEach((node, i) => (position[node] = i)));
  index();
  const mean = (list: number[], fallback: number) =>
    list.length
      ? list.reduce((sum, node) => sum + position[node]!, 0) / list.length
      : fallback;
  for (let pass = 0; pass < 3; pass++) {
    for (const nodes of layers.slice(1))
      nodes.sort(
        (a, b) =>
          mean(parents[a]!, position[a]!) - mean(parents[b]!, position[b]!),
      );
    index();
    for (const nodes of layers.slice(0, -1).reverse())
      nodes.sort(
        (a, b) =>
          mean(children[a]!, position[a]!) - mean(children[b]!, position[b]!),
      );
    index();
  }

  // Lay out: layers along the flow, siblings across it, each layer centred.
  const along = (size: Size) =>
    direction === 'down' ? size.height : size.width;
  const across = (size: Size) =>
    direction === 'down' ? size.width : size.height;
  const spans = layers.map(
    (nodes) =>
      nodes.reduce((sum, node) => sum + across(sizes[node]!), 0) +
      gaps.sibling * (nodes.length - 1),
  );
  const widest = Math.max(0, ...spans);
  const result: Point[] = sizes.map(() => ({ x: 0, y: 0 }));
  let offset = 0;
  layers.forEach((nodes, depth) => {
    const thickness = Math.max(...nodes.map((node) => along(sizes[node]!)));
    let cursor = (widest - spans[depth]!) / 2;
    for (const node of nodes) {
      const size = sizes[node]!;
      // Centre each shape on its layer's line so arrows run straight.
      const inLayer = offset + (thickness - along(size)) / 2;
      result[node] =
        direction === 'down'
          ? { x: cursor, y: inLayer }
          : { x: inLayer, y: cursor };
      cursor += across(size) + gaps.sibling;
    }
    offset += thickness + gaps.layer;
  });
  return result;
}

const overlaps = (a: Box, b: Box, gap: number) =>
  a.x < b.x + b.width + gap &&
  b.x < a.x + a.width + gap &&
  a.y < b.y + b.height + gap &&
  b.y < a.y + a.height + gap;

/**
 * Moves a box straight down until it clears every box in `taken`, keeping
 * `gap` between them. Used when an assistant picks positions itself.
 */
export function clearOf(box: Box, taken: Box[], gap: number): Box {
  const next = { ...box };
  for (let tries = 0; tries < 200; tries++) {
    const hit = taken.find((other) => overlaps(next, other, gap));
    if (!hit) return next;
    next.y = hit.y + hit.height + gap;
  }
  return next;
}
