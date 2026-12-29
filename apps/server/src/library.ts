/**
 * The board library (formulas, tables, diagrams) as AI assistants see it.
 * The packs are static files the web app serves under /library/v<n>/; they
 * are read from the site itself and kept for an hour.
 */

export const LIBRARY_VERSION = 1;
const BASE = `/library/v${LIBRARY_VERSION}`;
const KEEP_MS = 3_600_000;

export type LibraryEntry = {
  pack: string;
  packTitle: string;
  subject: string;
  id: string;
  title: string;
  keywords: string;
  width: number;
  height: number;
};

type Index = {
  packs: { id: string; title: string; subject: string; description: string }[];
};
type PackFile = {
  items: {
    id: string;
    title: string;
    keywords: string;
    width: number;
    height: number;
  }[];
};

let cached:
  { origin: string; at: number; entries: Promise<LibraryEntry[]> } | undefined;

async function json<T>(url: string) {
  const response = await fetch(url, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return (await response.json()) as T;
}

/** Every item in every pack. */
export function libraryEntries(origin: string) {
  if (cached && cached.origin === origin && Date.now() - cached.at < KEEP_MS)
    return cached.entries;
  const entries = (async () => {
    const index = await json<Index>(`${origin}${BASE}/index.json`);
    const packs = await Promise.all(
      index.packs.map(async (pack) => ({
        pack,
        file: await json<PackFile>(`${origin}${BASE}/${pack.id}/pack.json`),
      })),
    );
    return packs.flatMap(({ pack, file }) =>
      file.items.map((item) => ({
        pack: pack.id,
        packTitle: pack.title,
        subject: pack.subject,
        ...item,
      })),
    );
  })();
  cached = { origin, at: Date.now(), entries };
  // A failed read is tried again next time rather than kept.
  entries.catch(() => {
    if (cached?.entries === entries) cached = undefined;
  });
  return entries;
}

export const librarySrc = (entry: { pack: string; id: string }) =>
  `${BASE}/${entry.pack}/${entry.id}.svg`;

/** The pack and item a library image shows, from its source. */
export function libraryRef(src: string) {
  const match = /^\/library\/v\d+\/([a-z0-9-]+)\/([a-z0-9-]+)\.svg$/.exec(src);
  return match ? { pack: match[1]!, id: match[2]! } : undefined;
}

/**
 * Items matching the words, best first: a word in the title counts most,
 * then the keywords, then the pack's name and subject.
 */
export function searchLibrary(entries: LibraryEntry[], query: string) {
  const words = query
    .toLowerCase()
    .split(/[^a-z0-9θπ]+/i)
    .filter((word) => word.length > 1);
  if (!words.length) return [];
  return entries
    .map((entry) => {
      const title = entry.title.toLowerCase();
      const keywords = entry.keywords.toLowerCase();
      const pack =
        `${entry.packTitle} ${entry.subject} ${entry.pack}`.toLowerCase();
      let score = 0;
      for (const word of words) {
        if (title.includes(word)) score += 3;
        else if (keywords.includes(word)) score += 2;
        else if (pack.includes(word)) score += 1;
      }
      return { entry, score };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((item) => item.entry);
}
