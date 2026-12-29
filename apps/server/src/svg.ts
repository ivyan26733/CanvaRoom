// SVG pictures on boards: drawings an AI assistant writes, and the tables it
// adds. They are stored inline as data URLs and shown as images, where a
// browser never runs scripts or loads anything else, and they are checked
// here as well, so a board only ever holds plain, self-contained markup.

export const MAX_SVG_BYTES = 300_000;
const SVG_PREFIX = 'data:image/svg+xml;base64,';
export const SVG_SRC = /^data:image\/svg\+xml;base64,[A-Za-z0-9+/=]+$/;

/** Markup an image never needs: scripts, other documents, outside links. */
const FORBIDDEN = [
  /<\s*script/i,
  /<\s*foreignObject/i,
  /<\s*(?:iframe|object|embed|audio|video|animate\w*|set)\b/i,
  /<!\s*(?:DOCTYPE|ENTITY)/i,
  /\son[a-z]+\s*=/i,
  /javascript\s*:/i,
  /@import/i,
];
// Links may only point inside the drawing (gradients, markers, <use>).
const LINK = /(?:xlink:)?href\s*=\s*["']\s*([^"']*)["']/gi;
const URL_REF = /url\(\s*['"]?\s*([^)'"\s]*)/gi;

const escapeXml = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** Why this markup can't go on a board, or undefined when it can. */
export function svgProblem(svg: string) {
  if (Buffer.byteLength(svg) > MAX_SVG_BYTES)
    return `The drawing is too large: keep it under ${MAX_SVG_BYTES / 1000} KB.`;
  if (!/^\s*(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/i.test(svg))
    return 'The drawing must be one <svg> element.';
  if (FORBIDDEN.some((pattern) => pattern.test(svg)))
    return 'Drawings can’t contain scripts, event handlers, embedded pages or animation.';
  for (const pattern of [LINK, URL_REF])
    for (const [, target = ''] of svg.matchAll(pattern))
      if (target && !target.startsWith('#'))
        return 'Drawings must be self-contained: links and url() may only point at ids inside the drawing (like #arrowhead).';
  return undefined;
}

/** Whether a stored image source is an SVG data URL that passes the checks. */
export function safeSvgSrc(src: string) {
  if (!src.startsWith(SVG_PREFIX)) return true;
  if (!SVG_SRC.test(src)) return false;
  const svg = Buffer.from(src.slice(SVG_PREFIX.length), 'base64').toString();
  return !svgProblem(svg);
}

/** The drawing's natural size, from its viewBox or width and height. */
export function svgSize(svg: string) {
  const root = /<svg\b[^>]*>/i.exec(svg)?.[0] ?? '';
  const box =
    /viewBox\s*=\s*["']\s*([-\d.eE]+)[\s,]+([-\d.eE]+)[\s,]+([\d.eE]+)[\s,]+([\d.eE]+)/i.exec(
      root,
    );
  const attr = (name: string) =>
    Number(
      new RegExp(
        `\\s${name}\\s*=\\s*["']\\s*([\\d.]+)(?:px)?\\s*["']`,
        'i',
      ).exec(root)?.[1],
    );
  const width = box ? Number(box[3]) : attr('width');
  const height = box ? Number(box[4]) : attr('height');
  return width > 0 && height > 0 ? { width, height } : undefined;
}

/**
 * The markup as a board image source. A drawing without the SVG namespace
 * would show as nothing, so it is added when missing.
 */
export function svgSrc(svg: string) {
  let markup = svg.trim();
  if (!/<svg\b[^>]*\sxmlns\s*=/i.test(markup))
    markup = markup.replace(
      /<svg\b/i,
      '<svg xmlns="http://www.w3.org/2000/svg"',
    );
  return `${SVG_PREFIX}${Buffer.from(markup).toString('base64')}`;
}

// ---- Tables ----

const FONT = 'system-ui, -apple-system, Segoe UI, Helvetica, Arial, sans-serif';
const FONT_SIZE = 16;
// Average glyph width of a system sans-serif, a little generous.
const CHAR = 0.52 * FONT_SIZE;
const LINE = Math.round(FONT_SIZE * 1.35);
const PAD_X = 14;
const PAD_Y = 10;
const MIN_COL = 64;
const MAX_COL = 300;

function wrap(text: string, width: number) {
  const perLine = Math.max(3, Math.floor((width - PAD_X * 2) / CHAR));
  const lines: string[] = [];
  for (const paragraph of text.split('\n')) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean))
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
    lines.push(line);
  }
  return lines;
}

/**
 * A table drawn as a tidy SVG: columns as wide as their longest entry (up to
 * a limit, then wrapped), a tinted header row and light banding.
 */
export function tableSvg(
  rows: string[][],
  options: { header: boolean; title?: string | undefined; color: string },
) {
  const columns = Math.max(...rows.map((row) => row.length));
  const cell = (row: string[], index: number) => (row[index] ?? '').trim();
  const widths = Array.from({ length: columns }, (_, index) => {
    const longest = Math.max(
      ...rows.flatMap((row) =>
        cell(row, index)
          .split('\n')
          .map((line) => line.length),
      ),
    );
    return Math.round(
      // One character spare, so the longest entry fits on its line.
      Math.min(MAX_COL, Math.max(MIN_COL, (longest + 1) * CHAR + PAD_X * 2)),
    );
  });
  const wrapped = rows.map((row) =>
    widths.map((width, index) => wrap(cell(row, index), width)),
  );
  const heights = wrapped.map(
    (row) => Math.max(...row.map((lines) => lines.length)) * LINE + PAD_Y * 2,
  );
  const top = options.title ? 40 : 0;
  const width = widths.reduce((sum, value) => sum + value, 0);
  const height = top + heights.reduce((sum, value) => sum + value, 0);
  const parts: string[] = [];
  if (options.title)
    parts.push(
      `<text x="0" y="24" font-size="22" font-weight="700" fill="#1b1b1b">${escapeXml(options.title)}</text>`,
    );
  // Row backgrounds, then the grid, then the text on top.
  let y = top;
  wrapped.forEach((_, rowIndex) => {
    const header = options.header && rowIndex === 0;
    const fill = header
      ? `${options.color}26`
      : rowIndex % 2 === (options.header ? 0 : 1)
        ? '#f6f4ee'
        : '#ffffff';
    parts.push(
      `<rect x="0" y="${y}" width="${width}" height="${heights[rowIndex]}" fill="${fill}"/>`,
    );
    y += heights[rowIndex]!;
  });
  y = top;
  wrapped.forEach((row, rowIndex) => {
    const header = options.header && rowIndex === 0;
    let x = 0;
    row.forEach((lines, columnIndex) => {
      lines.forEach((line, lineIndex) => {
        if (!line) return;
        parts.push(
          `<text x="${x + PAD_X}" y="${y + PAD_Y + FONT_SIZE + lineIndex * LINE - 3}" font-size="${FONT_SIZE}"${header ? ' font-weight="700"' : ''} fill="#1b1b1b">${escapeXml(line)}</text>`,
        );
      });
      x += widths[columnIndex]!;
    });
    y += heights[rowIndex]!;
    if (rowIndex < wrapped.length - 1)
      parts.push(
        `<line x1="0" y1="${y}" x2="${width}" y2="${y}" stroke="${header ? options.color : '#d9d4c7'}" stroke-width="${header ? 2 : 1}"/>`,
      );
  });
  let x = 0;
  for (const columnWidth of widths.slice(0, -1)) {
    x += columnWidth;
    parts.push(
      `<line x1="${x}" y1="${top}" x2="${x}" y2="${height}" stroke="#d9d4c7" stroke-width="1"/>`,
    );
  }
  parts.push(
    `<rect x="1" y="${top + 1}" width="${width - 2}" height="${height - top - 2}" rx="8" fill="none" stroke="#8a877f" stroke-width="1.5"/>`,
  );
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="${FONT}">${parts.join('')}</svg>`;
  return { svg, width, height };
}
