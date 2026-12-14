import { getStroke } from 'perfect-freehand';
import rough from 'roughjs';
import type { Options } from 'roughjs/bin/core';
import type { BoardObject } from './api';
import { arrowHead, round, shapeOutline } from './canvas';

/** One piece of a sketched object, ready for an SVG `<path>`. */
export type SketchPath = {
  d: string;
  stroke: string;
  strokeWidth: number;
  fill: string;
};

const generator = rough.generator();

/**
 * A stable rough.js seed per object, so its wobble is the same on every
 * render and for everyone on the board.
 */
function seedOf(id: string) {
  let hash = 2166136261;
  for (let index = 0; index < id.length; index++)
    hash = Math.imul(hash ^ id.charCodeAt(index), 16777619);
  return (Math.abs(hash) % 2147483646) + 1;
}

/** Small shapes wobble less, so a tiny box still reads as a box. */
function roughness(width: number, height: number) {
  const size = Math.min(width, height);
  return size < 24 ? 0.4 : size < 60 ? 0.8 : 1.1;
}

/**
 * How a closed shape is filled: `#rrggbb00` is no fill, a solid `#rrggbb`
 * is painted over, and the default translucent tint becomes pencil hatching.
 */
function fillOptions(fill: string, strokeWidth: number): Partial<Options> {
  if (fill.length === 9 && fill.endsWith('00')) return {};
  if (fill.length === 7) return { fill, fillStyle: 'solid' };
  return {
    fill: `${fill.slice(0, 7)}66`,
    fillStyle: 'hachure',
    hachureAngle: -41,
    hachureGap: Math.max(8, strokeWidth * 4.5),
    fillWeight: Math.max(1, strokeWidth / 2),
  };
}

/** A rectangle with softly rounded corners, as path data. */
function roundedRect(width: number, height: number) {
  const r = round(Math.min(14, width / 4, height / 4));
  const [w, h] = [round(width), round(height)];
  return (
    `M${r} 0H${w - r}Q${w} 0 ${w} ${r}V${h - r}Q${w} ${h} ${w - r} ${h}` +
    `H${r}Q0 ${h} 0 ${h - r}V${r}Q0 0 ${r} 0Z`
  );
}

function paths(drawables: ReturnType<typeof generator.path>[]) {
  return drawables.flatMap((drawable) =>
    generator.toPaths(drawable).map((info) => ({
      d: info.d,
      stroke: info.stroke,
      strokeWidth: info.strokeWidth,
      fill: info.fill ?? 'none',
    })),
  );
}

/**
 * A hand-drawn rendering of a shape, line or arrow: doubled, slightly
 * wobbly strokes and hatched fills, drawn in the object's own coordinates.
 */
export function sketchShape(
  item: BoardObject,
  width: number,
  height: number,
  fill: string,
): SketchPath[] {
  const base: Options = {
    ...generator.defaultOptions,
    seed: seedOf(item.id),
    stroke: item.color,
    strokeWidth: item.strokeWidth,
    roughness: roughness(width, height),
    bowing: 0.8,
    preserveVertices: true,
  };
  switch (item.kind) {
    case 'line':
    case 'arrow': {
      const [x1 = 0, y1 = 0, x2 = width, y2 = height] = item.points ?? [];
      const length = Math.hypot(x2 - x1, y2 - y1);
      const options = { ...base, roughness: roughness(length, length) };
      const shaft = generator.line(x1, y1, x2, y2, options);
      if (item.kind === 'line') return paths([shaft]);
      // An open, hand-drawn arrowhead: two strokes back from the tip.
      const [, left, right] = arrowHead(item.points ?? [], item.strokeWidth)
        .split(' ')
        .map((pair) => pair.split(',').map(Number) as [number, number]);
      const head = { ...options, roughness: Math.min(0.6, options.roughness) };
      return paths([
        shaft,
        generator.line(x2, y2, left![0], left![1], head),
        generator.line(x2, y2, right![0], right![1], head),
      ]);
    }
    case 'rect':
      return paths([
        generator.path(roundedRect(width, height), {
          ...base,
          ...fillOptions(fill, item.strokeWidth),
        }),
      ]);
    case 'ellipse':
      return paths([
        generator.ellipse(width / 2, height / 2, width, height, {
          ...base,
          ...fillOptions(fill, item.strokeWidth),
        }),
      ]);
    default: {
      const outline = shapeOutline(item.kind, width, height);
      if (!outline) return [];
      const drawables = [
        generator.path(outline.d, {
          ...base,
          ...fillOptions(fill, item.strokeWidth),
        }),
      ];
      if (outline.detail) drawables.push(generator.path(outline.detail, base));
      return paths(drawables);
    }
  }
}

/**
 * A pen stroke as a filled outline that swells and tapers like ink.
 * Marker strokes (translucent colours) keep an even width.
 */
export function inkPath(
  points: readonly number[],
  strokeWidth: number,
  marker: boolean,
) {
  const input: [number, number][] = [];
  for (let index = 0; index < points.length - 1; index += 2)
    input.push([points[index]!, points[index + 1]!]);
  if (!input.length) return '';
  const outline = getStroke(input, {
    size: strokeWidth * (marker ? 1 : 1.5),
    thinning: marker ? 0 : 0.55,
    smoothing: 0.6,
    streamline: 0.45,
    simulatePressure: !marker,
    last: true,
  });
  if (outline.length < 2) return '';
  const [first, ...rest] = outline;
  let d = `M${round(first![0])} ${round(first![1])}Q`;
  for (let index = 0; index < rest.length; index++) {
    const [x0, y0] = rest[index]!;
    const [x1, y1] = rest[(index + 1) % rest.length]!;
    d += `${round(x0)} ${round(y0)} ${round((x0 + x1) / 2)} ${round((y0 + y1) / 2)} `;
  }
  return `${d}Z`;
}
