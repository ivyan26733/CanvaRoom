import { memo, useMemo } from 'react';
import type { BoardObject } from '../../lib/api';
import {
  defaultFontSize,
  BOX_SHAPES,
  FONT_FAMILY,
  layoutText,
  LINE_HEIGHT,
  objectBounds,
  shapeOutline,
  STICKY_PADDING,
  stickyInk,
  tint,
} from '../../lib/canvas';
import { inkPath, sketchShape } from '../../lib/sketch';

export const RESIZABLE = new Set<BoardObject['kind']>([
  ...BOX_SHAPES,
  'image',
  'sticky',
]);
const SELECTION = '#2d5bff';

function textLines(lines: string[], fontSize: number, x: number) {
  const lineHeight = fontSize * LINE_HEIGHT;
  // Matches the textarea editor: glyphs sit centred in each line box.
  const baseline = fontSize * ((LINE_HEIGHT - 1) / 2 + 0.8);
  return lines.map((line, index) => (
    <tspan key={index} x={x} y={baseline + index * lineHeight}>
      {line || ' '}
    </tspan>
  ));
}

/**
 * The invisible touch target around a line or pen stroke: a fixed width on
 * screen (the board sets `--hit-width` from its zoom), never thinner than
 * the stroke itself. A width in board units grew with zoom until clicks
 * beside a stroke picked it instead of the shape under the pointer.
 */
const hitWidth = (item: BoardObject) => ({
  strokeWidth: `max(${item.strokeWidth + 4}px, var(--hit-width, 14px))`,
});

const PENCIL = 'url(#pencil)';

/**
 * Pencil on paper: a fine noise roughens the edges of a stroke and lets the
 * paper show through it as grain. Render it once in every SVG that shows
 * board objects; it sits in the objects layer so exports carry it too.
 */
export function PencilFilter() {
  return (
    <defs data-pencil="">
      <filter
        id="pencil"
        filterUnits="userSpaceOnUse"
        x="-100000"
        y="-100000"
        width="200000"
        height="200000"
      >
        <feTurbulence
          type="fractalNoise"
          baseFrequency="1.2"
          numOctaves="2"
          seed="3"
          result="noise"
        />
        <feDisplacementMap
          in="SourceGraphic"
          in2="noise"
          scale="1.8"
          xChannelSelector="R"
          yChannelSelector="G"
          result="rough"
        />
        <feTurbulence
          type="fractalNoise"
          baseFrequency="2.2"
          numOctaves="1"
          seed="7"
          result="fine"
        />
        <feColorMatrix
          in="fine"
          type="matrix"
          values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 -2.2 1.75"
          result="grain"
        />
        <feComposite in="rough" in2="grain" operator="in" />
      </filter>
    </defs>
  );
}

/** The hand-drawn strokes and fills of a shape, line or arrow. */
function Sketch({ item, fill }: { item: BoardObject; fill: string }) {
  const width = Math.max(1, item.width ?? 1);
  const height = Math.max(1, item.height ?? 1);
  const parts = useMemo(
    () => sketchShape(item, width, height, fill),
    [item, width, height, fill],
  );
  return (
    <g filter={PENCIL} pointerEvents="none">
      {parts.map((part, index) => (
        <path
          key={index}
          d={part.d}
          fill={part.fill}
          stroke={part.stroke}
          strokeWidth={part.strokeWidth}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
    </g>
  );
}

function Shape({ item }: { item: BoardObject }) {
  const stroke = item.color;
  const width = Math.max(1, item.width ?? 1);
  const height = Math.max(1, item.height ?? 1);
  const fill = item.fillColor ?? tint(stroke, '1f');
  const ink = useMemo(
    () =>
      item.kind === 'path'
        ? inkPath(item.points ?? [], item.strokeWidth, item.color.length === 9)
        : '',
    [item.kind, item.points, item.strokeWidth, item.color],
  );
  switch (item.kind) {
    case 'path': {
      const points = item.points ?? [];
      // The hit target follows the raw samples; the ink is drawn over it.
      const hit = points.length
        ? `M${points.slice(0, 2).join(' ')}${points.length > 2 ? `L${points.slice(2).join(' ')}` : 'l0.01 0'}`
        : '';
      return (
        <>
          <path
            d={hit}
            fill="none"
            stroke="transparent"
            style={hitWidth(item)}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {/* Pens are pencil; markers stay smooth. */}
          <path
            d={ink}
            fill={stroke}
            filter={item.color.length === 9 ? undefined : PENCIL}
            pointerEvents="none"
          />
        </>
      );
    }
    case 'line':
    case 'arrow': {
      const points = item.points ?? [0, 0, width, height];
      return (
        <>
          <path
            d={`M${points[0]} ${points[1]}L${points[2]} ${points[3]}`}
            stroke="transparent"
            style={hitWidth(item)}
            strokeLinecap="round"
          />
          <Sketch item={item} fill="none" />
        </>
      );
    }
    case 'rect':
    case 'ellipse':
    case 'diamond':
    case 'triangle':
    case 'right-triangle':
    case 'parallelogram':
    case 'trapezoid':
    case 'pentagon':
    case 'hexagon':
    case 'star':
    case 'cylinder':
    case 'bubble': {
      // A clean, invisible outline keeps the whole shape clickable, even
      // between the hatching lines.
      const hit =
        item.kind === 'rect'
          ? `M0 0H${width}V${height}H0Z`
          : item.kind === 'ellipse'
            ? `M0 ${height / 2}A${width / 2} ${height / 2} 0 1 0 ${width} ${height / 2}A${width / 2} ${height / 2} 0 1 0 0 ${height / 2}Z`
            : shapeOutline(item.kind, width, height)!.d;
      return (
        <>
          <path
            d={hit}
            fill="transparent"
            stroke="transparent"
            strokeWidth={item.strokeWidth}
          />
          <Sketch item={item} fill={fill} />
        </>
      );
    }
    case 'sticky': {
      const note = item.fillColor ?? tint(stroke, '59');
      const fontSize = defaultFontSize(item);
      const layout = layoutText(
        item.text ?? '',
        fontSize,
        width - STICKY_PADDING * 2,
      );
      const visible = Math.max(
        1,
        Math.floor((height - STICKY_PADDING * 2) / (fontSize * LINE_HEIGHT)),
      );
      return (
        <>
          {/* A soft, lifted shadow, deeper toward the bottom like paper. */}
          <rect
            x="3"
            y="8"
            width={width - 6}
            height={height - 4}
            rx="8"
            fill="#1b1b1b0d"
          />
          <rect y="2" width={width} height={height} rx="4" fill="#1b1b1b12" />
          <rect width={width} height={height} rx="4" fill="#fffdf6" />
          <rect width={width} height={height} rx="4" fill={note} />
          {/* A faint fold shading the lower-right corner. */}
          <path
            d={`M${width} ${height - Math.min(28, height / 4)}V${height - 4}Q${width} ${height} ${width - 4} ${height}H${width - Math.min(28, width / 4)}Z`}
            fill="#1b1b1b0f"
          />
          <text
            fill={stickyInk(note)}
            fontSize={fontSize}
            fontFamily={FONT_FAMILY}
            transform={`translate(0 ${STICKY_PADDING})`}
          >
            {textLines(
              layout.lines.slice(0, visible),
              fontSize,
              STICKY_PADDING,
            )}
          </text>
        </>
      );
    }
    case 'image':
      return (
        <image
          href={item.src}
          width={width}
          height={height}
          preserveAspectRatio="xMidYMid meet"
          className={
            item.src?.startsWith('/library/') ? 'library-item' : undefined
          }
        />
      );
    case 'text': {
      const fontSize = defaultFontSize(item);
      const centred = item.align === 'center' && Boolean(item.width);
      return (
        <text
          fill={stroke}
          fontSize={fontSize}
          fontFamily={FONT_FAMILY}
          {...(centred ? { textAnchor: 'middle' } : {})}
        >
          {textLines(
            layoutText(item.text ?? '', fontSize).lines,
            fontSize,
            centred ? width / 2 : 0,
          )}
        </text>
      );
    }
  }
}

/**
 * One canvas object. Pointer handling is delegated to the stage through
 * `data-oid`, so this component only re-renders when its own object changes.
 */
export const BoardShape = memo(function BoardShape({
  item,
  selected = false,
  scale = 1,
  ghost = false,
  showHandle = false,
}: {
  item: BoardObject;
  selected?: boolean;
  /** 1 / zoom, so selection chrome keeps a constant on-screen size. */
  scale?: number;
  /** Rendered for someone else's in-progress work: not selectable. */
  ghost?: boolean;
  showHandle?: boolean;
}) {
  const bounds = selected ? objectBounds(item) : null;
  return (
    <g
      transform={`translate(${item.x} ${item.y})${item.rotation ? ` rotate(${item.rotation})` : ''}`}
      opacity={item.opacity ?? 1}
      {...(ghost
        ? { pointerEvents: 'none' }
        : { 'data-oid': item.id, className: 'canvas-object' })}
    >
      {item.flipX || item.flipY ? (
        <g
          transform={`translate(${item.flipX ? (item.width ?? 0) : 0} ${item.flipY ? (item.height ?? 0) : 0}) scale(${item.flipX ? -1 : 1} ${item.flipY ? -1 : 1})`}
        >
          <Shape item={item} />
        </g>
      ) : (
        <Shape item={item} />
      )}
      {bounds && (
        <g data-ui="selection">
          <rect
            x={bounds.x - item.x - 5 * scale}
            y={bounds.y - item.y - 5 * scale}
            width={bounds.width + 10 * scale}
            height={bounds.height + 10 * scale}
            fill="none"
            stroke={SELECTION}
            strokeWidth={1.5 * scale}
            strokeDasharray={`${5 * scale} ${4 * scale}`}
            pointerEvents="none"
          />
          {showHandle && RESIZABLE.has(item.kind) && (
            <circle
              data-handle="resize"
              cx={bounds.x - item.x + bounds.width + 5 * scale}
              cy={bounds.y - item.y + bounds.height + 5 * scale}
              r={7 * scale}
              fill="#fff"
              stroke={SELECTION}
              strokeWidth={2 * scale}
              className="resize-handle"
            />
          )}
        </g>
      )}
    </g>
  );
});
