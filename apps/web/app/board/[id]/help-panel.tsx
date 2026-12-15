'use client';

import { useMemo, useState } from 'react';
import { ConnectAI } from '../../components/connect-ai';
import { Icon, type IconName } from '../../components/icons';
import { Modal } from '../../components/modal';

export type HelpTab = 'features' | 'shortcuts' | 'ai';
type ToolInfo = { tool: string; icon: IconName; label: string; key?: string };

type Feature = {
  icon: IconName;
  title: string;
  body: string;
  keys?: string;
  premium?: boolean;
  /** Extra words people might search for. */
  tags?: string;
};

/** What the board can do and where to find it, in plain words. */
const FEATURES: Feature[] = [
  {
    icon: 'sparkle',
    title: 'Ask Claude or ChatGPT about your board',
    body: 'Connect an AI assistant once, then ask it to summarise a board, make a quiz from your notes, or draw a mind map for you. Open the “Connect AI” tab above.',
    tags: 'ai mcp claude chatgpt cursor assistant connector quiz summary',
  },
  {
    icon: 'pen',
    title: 'Draw with the pen',
    body: 'Pick the pen in the toolbar at the bottom and draw. Lines taper like pencil on paper. Choose a colour and thickness in the panel above the toolbar.',
    keys: 'P',
    tags: 'draw write handwriting stylus ink pencil',
  },
  {
    icon: 'pen',
    title: 'Write on an iPad or tablet with a stylus',
    body: 'As soon as you use an Apple Pencil or other stylus, pen mode turns on: only the pen draws, so your hand can rest on the screen. One finger moves the board and two fingers zoom. To draw with a finger again, turn off “Pen mode” in the zoom menu (click the zoom percentage, bottom left).',
    tags: 'palm rejection ipad apple pencil stylus tablet finger touch hand resting',
  },
  {
    icon: 'marker',
    title: 'Highlight with the marker',
    body: 'A wide, see-through marker for highlighting work without hiding it.',
    keys: 'K',
    tags: 'highlighter highlight',
  },
  {
    icon: 'eraser',
    title: 'Erase',
    body: 'Drag the eraser over anything to remove it. Undo brings it back.',
    keys: 'E',
    tags: 'delete remove rub',
  },
  {
    icon: 'rect',
    title: 'Shapes',
    body: 'Rectangle (R), ellipse (O) and diamond (D) are in the toolbar; press S for triangles, stars, cylinders, speech bubbles and more. Hold Shift for a perfect square or circle. Shapes are drawn in a hand-drawn style.',
    keys: 'S',
    tags: 'rectangle circle ellipse diamond triangle star hexagon cylinder bubble square',
  },
  {
    icon: 'arrow',
    title: 'Lines and arrows',
    body: 'Drag to draw a line (L) or an arrow (A). Hold Shift to snap to 45°.',
    keys: 'L · A',
    tags: 'connector line arrow',
  },
  {
    icon: 'text',
    title: 'Text',
    body: 'Click anywhere with the text tool and type. Double-click text to edit it. Make it bigger or smaller with Ctrl/⌘ Shift > and <.',
    keys: 'T',
    tags: 'type write heading title font size',
  },
  {
    icon: 'sticky',
    title: 'Sticky notes',
    body: 'Click to place a note and start typing. Pick its colour before or after. Great for ideas, questions and to-dos.',
    keys: 'N',
    tags: 'note post-it idea',
  },
  {
    icon: 'select',
    title: 'Select, move and style',
    body: 'Click to select, drag a box to select several, or Shift-click to add. Drag to move, use the corner handle to resize, and change colour, fill and opacity in the panel that appears. Flip with Shift H / Shift V.',
    keys: 'V',
    tags: 'move resize colour color fill opacity flip copy paste duplicate nudge',
  },
  {
    icon: 'hand',
    title: 'Move around the board',
    body: 'Hold Space and drag, use the hand tool, or scroll. Zoom with Ctrl/⌘ + scroll or pinch. Shift 1 fits everything on screen.',
    keys: 'H · Space',
    tags: 'pan zoom scroll fit navigate',
  },
  {
    icon: 'map',
    title: 'Minimap',
    body: 'A small map of the whole page in the bottom-right corner. Click it to jump anywhere. Turn it on or off from the zoom menu (the % button).',
    tags: 'overview map navigate',
  },
  {
    icon: 'undo',
    title: 'Undo and redo',
    body: 'The arrows at the bottom left, or Ctrl/⌘ Z and Ctrl/⌘ Shift Z.',
    keys: 'Ctrl/⌘ Z',
    tags: 'undo redo mistake back',
  },
  {
    icon: 'pages',
    title: 'Pages',
    body: 'Keep one board for a whole topic with a page per lesson. Open Pages at the top left to add, rename, duplicate or reorder them. Page Up / Page Down flips between pages.',
    keys: 'PgUp · PgDn',
    tags: 'page slide lesson chapter',
  },
  {
    icon: 'library',
    title: 'Library',
    body: 'Ready-made maths formulas, tables, diagrams and more to drop onto the board. Open it from the toolbar or press B.',
    keys: 'B',
    tags: 'formula maths math science diagram table multiplication template',
  },
  {
    icon: 'image',
    title: 'Images',
    body: 'Add a PNG, JPEG or WebP picture from the image button in the toolbar.',
    premium: true,
    tags: 'picture photo upload paste',
  },
  {
    icon: 'share',
    title: 'Invite your class or group',
    body: 'Press Share at the top right to copy an invite link or show a QR code. People can join as guests with just a name. Owners choose who can edit and who can only view.',
    tags: 'share invite link qr code students join guest viewer editor permission',
  },
  {
    icon: 'lock',
    title: 'Pause editing for everyone',
    body: 'Board owners can pause editing from the ⋯ menu, so everyone can look but not change anything — handy while you explain.',
    tags: 'lock freeze read only teacher',
  },
  {
    icon: 'mic',
    title: 'Voice call',
    body: 'Join the call at the top right to talk while you draw. Press M to mute or unmute.',
    keys: 'M',
    tags: 'audio voice call talk microphone mute',
  },
  {
    icon: 'chat',
    title: 'Chat',
    body: 'Send messages to everyone on the board from the chat button at the top right.',
    tags: 'message text chat',
  },
  {
    icon: 'users',
    title: 'Follow whoever is writing',
    body: 'When someone else writes, your view follows them so you always see their work. Pan or zoom yourself to pause it for a moment, or stop following from the chip that appears.',
    tags: 'follow teacher presenter view',
  },
  {
    icon: 'record',
    title: 'Record a lesson',
    body: 'Record the board with your voice and the call, then download the video. Find Record at the top right.',
    premium: true,
    tags: 'record video lesson screen recording',
  },
  {
    icon: 'history',
    title: 'Versions',
    body: 'Save a version from the ⋯ menu before a big change, and go back to it from Version history.',
    tags: 'version history snapshot backup restore save',
  },
  {
    icon: 'download',
    title: 'Export',
    body: 'Download the board as a PNG image, SVG or PDF from the ⋯ menu.',
    premium: true,
    tags: 'export download pdf png svg print',
  },
  {
    icon: 'moon',
    title: 'Dark mode',
    body: 'Switch between light, dark and your device’s setting from the ⋯ menu. Black ink turns white on a dark board.',
    tags: 'dark light theme night',
  },
];

const EXTRA_SHORTCUTS: [string, string][] = [
  ['Shapes menu (triangles, star, more)', 'S'],
  ['Library of formulas and diagrams', 'B'],
  ['Help (this panel)', '?'],
  ['Pan the canvas', 'Space + drag · scroll'],
  ['Zoom', 'Ctrl/⌘ + scroll · pinch'],
  ['Zoom in / out', 'Ctrl/⌘ + / −'],
  ['Reset zoom', 'Ctrl/⌘ 0'],
  ['Zoom to fit', 'Shift 1'],
  ['Zoom to selection', 'Shift 2'],
  ['Next / previous page', 'Page Down / Page Up'],
  ['Undo / redo', 'Ctrl/⌘ Z · Ctrl/⌘ Shift Z'],
  ['Copy / paste / duplicate', 'Ctrl/⌘ C · V · D'],
  ['Delete selection', 'Delete'],
  ['Nudge selection', 'Arrows (Shift ×10)'],
  ['Flip horizontal / vertical', 'Shift H · Shift V'],
  ['Bigger / smaller text while typing', 'Ctrl/⌘ Shift > · <'],
  ['Mute in a call', 'M'],
  ['Finish text', 'Esc · Ctrl/⌘ Enter'],
];

const TABS: { id: HelpTab; label: string }[] = [
  { id: 'features', label: 'How to' },
  { id: 'shortcuts', label: 'Shortcuts' },
  { id: 'ai', label: 'Connect AI' },
];

/**
 * Everything the board can do, searchable, right on the board: how-tos,
 * keyboard shortcuts, and how to connect Claude or ChatGPT.
 */
export function HelpPanel({
  tools,
  initialTab = 'features',
  onClose,
}: {
  tools: ToolInfo[];
  initialTab?: HelpTab;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<HelpTab>(initialTab);
  const [query, setQuery] = useState('');
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const matches = (...fields: (string | undefined)[]) => {
    const haystack = fields.join(' ').toLowerCase();
    return words.every((word) => haystack.includes(word));
  };
  const shortcuts = useMemo(
    () => [
      ...tools
        .filter((item) => item.key)
        .map((item): [string, string] => [item.label, item.key!]),
      ...EXTRA_SHORTCUTS,
    ],
    [tools],
  );
  const features = FEATURES.filter((item) =>
    matches(item.title, item.body, item.tags, item.keys),
  );
  const keys = shortcuts.filter(([label, key]) => matches(label, key));

  return (
    <Modal onClose={onClose} className="help-panel">
      <div>
        <p className="kicker">Help</p>
        <h2>What you can do here</h2>
      </div>
      <div className="segmented wide">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            aria-pressed={tab === item.id}
            onClick={() => setTab(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>
      {tab !== 'ai' && (
        <label className="help-search">
          <Icon name="search" size={16} />
          <input
            type="search"
            placeholder={
              tab === 'features'
                ? 'Search, e.g. “invite”, “record”, “pages”'
                : 'Search shortcuts'
            }
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            aria-label="Search help"
          />
        </label>
      )}
      <div className="help-panel-body">
        {tab === 'features' &&
          (features.length ? (
            <ul className="help-features">
              {features.map((item) => (
                <li key={item.title} className="help-feature">
                  <span className="help-feature-icon">
                    <Icon name={item.icon} size={18} />
                  </span>
                  <h3>
                    {item.title}
                    {item.keys && <kbd>{item.keys}</kbd>}
                    {item.premium && <span className="help-tag">Premium</span>}
                  </h3>
                  <p>{item.body}</p>
                  {item.icon === 'sparkle' && (
                    <button
                      type="button"
                      className="button ghost small"
                      onClick={() => setTab('ai')}
                    >
                      Connect AI
                    </button>
                  )}
                </li>
              ))}
            </ul>
          ) : (
            <p className="help-empty">
              Nothing matches “{query}”. Try another word.
            </p>
          ))}
        {tab === 'shortcuts' &&
          (keys.length ? (
            <dl className="shortcut-list">
              {keys.map(([label, key]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>
                    <kbd>{key}</kbd>
                  </dd>
                </div>
              ))}
            </dl>
          ) : (
            <p className="help-empty">No shortcut matches “{query}”.</p>
          ))}
        {tab === 'ai' && <ConnectAI />}
      </div>
    </Modal>
  );
}
