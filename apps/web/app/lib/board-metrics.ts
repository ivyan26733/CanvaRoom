'use client';

import { useEffect, useEffectEvent, useRef } from 'react';
import type { ConnectionStats, RealtimeClient } from './realtime';

/**
 * How an open board is performing for this person, summarised once a minute
 * (and when they leave) and kept for the admin console's Performance page,
 * which also logs the poor ones. Only numbers about the session are sent:
 * nothing that's drawn, typed or said on the board.
 *
 * Minutes are saved on the device and sent in batches, so the server is woken
 * about once an hour per person rather than once a minute: when a board
 * session ends (if an hour has passed since the last batch), or during a long
 * session once the oldest saved minute is two hours old. Minutes left behind
 * by a closed tab go with the next batch.
 */

const REPORT_EVERY_MS = 60_000;
/** Batches go no more often than this. */
const SEND_GAP_MS = 60 * 60_000;
/** A saved minute this old is sent even while the session goes on. */
const SEND_WHEN_OLDEST_MS = 2 * 60 * 60_000;
/** Saved minutes beyond this are dropped, oldest first. */
const MAX_SAVED = 240;
/** Minutes per request; the server takes up to 120. */
const BATCH_SIZE = 100;
/** sendBeacon refuses bigger bodies; larger batches wait for the next visit. */
const BEACON_MAX_BYTES = 60_000;
const OUTBOX_KEY = 'canvaroom.board-reports';

/** Fired after each report with the minute's visible time and connection. */
export const BOARD_TIME_EVENT = 'canvaroom:board-time';
export type BoardTimeDetail = {
  visibleMs: number;
  rttMedian: number | null;
  slowFrameMs: number;
  reconnects: number;
  boardId: string;
};

const median = (values: number[]) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
};
/** Minutes with less visible time than this aren't worth a report. */
const MIN_VISIBLE_MS = 10_000;

/** A frame that kept the page busy this long feels like a stutter. */
const SLOW_FRAME_MS = 50;

export type BoardReport = {
  boardId: string;
  /** When the minute ended (ms since 1970), as it's sent later. */
  at: number;
  /** The build this page runs (commit), so fixes can be judged per version. */
  version: string;
  visibleMs: number;
  rtt: number[];
  saves: number[];
  reconnects: number;
  rejected: number;
  offlineMs: number;
  slowFrames: number;
  slowFrameMs: number;
  worstFrameMs: number;
  errors: number;
  firstError?: string;
  objects: number;
  zoom: number;
  device: {
    mobile: boolean;
    browser: string;
    os: string;
    cores?: number;
    memoryGb?: number;
    network?: string;
    screen: string;
    pixelRatio: number;
  };
};

function describeDevice(): BoardReport['device'] {
  const ua = navigator.userAgent;
  const browser = /Edg\//.test(ua)
    ? 'Edge'
    : /OPR\//.test(ua)
      ? 'Opera'
      : /SamsungBrowser/.test(ua)
        ? 'Samsung Internet'
        : /Firefox\//.test(ua)
          ? 'Firefox'
          : /Chrome\//.test(ua)
            ? 'Chrome'
            : /Safari\//.test(ua)
              ? 'Safari'
              : 'Other';
  const os = /iPhone|iPad|iPod/.test(ua)
    ? 'iOS'
    : /Android/.test(ua)
      ? 'Android'
      : /Mac OS X/.test(ua)
        ? 'macOS'
        : /Windows/.test(ua)
          ? 'Windows'
          : /CrOS/.test(ua)
            ? 'ChromeOS'
            : /Linux/.test(ua)
              ? 'Linux'
              : 'Other';
  const nav = navigator as Navigator & {
    deviceMemory?: number;
    connection?: { effectiveType?: string };
    userAgentData?: { mobile?: boolean };
  };
  return {
    mobile: nav.userAgentData?.mobile ?? /Mobi|Android|iPhone|iPad/.test(ua),
    browser,
    os,
    ...(nav.hardwareConcurrency ? { cores: nav.hardwareConcurrency } : {}),
    ...(nav.deviceMemory ? { memoryGb: nav.deviceMemory } : {}),
    ...(nav.connection?.effectiveType
      ? { network: nav.connection.effectiveType }
      : {}),
    screen: `${screen.width}x${screen.height}`,
    pixelRatio: Math.round(devicePixelRatio * 100) / 100,
  };
}

/**
 * Watches an open board and reports how it's performing. `objects` and
 * `zoom` are read when a report is sent; `client` supplies the connection's
 * own numbers.
 */
export function useBoardMetrics(options: {
  boardId: string;
  client: React.RefObject<RealtimeClient | null>;
  objects: () => number;
  zoom: () => number;
  enabled: boolean;
}) {
  const { boardId, enabled } = options;
  const frames = useRef({ count: 0, total: 0, worst: 0 });
  const errors = useRef({ count: 0, first: '' });
  const visible = useRef({ ms: 0, since: 0 });

  const report = useEffectEvent((leaving: boolean, closing = false) => {
    const now = performance.now();
    if (visible.current.since) {
      visible.current.ms += now - visible.current.since;
      visible.current.since = document.visibilityState === 'visible' ? now : 0;
    }
    const connection: ConnectionStats = options.client.current?.takeStats() ?? {
      rtt: [],
      saves: [],
      reconnects: 0,
      rejected: 0,
      offlineMs: 0,
    };
    const visibleMs = Math.round(visible.current.ms);
    const body: BoardReport = {
      boardId,
      at: Date.now(),
      version: process.env.APP_VERSION ?? 'dev',
      visibleMs,
      ...connection,
      slowFrames: frames.current.count,
      slowFrameMs: Math.round(frames.current.total),
      worstFrameMs: Math.round(frames.current.worst),
      errors: errors.current.count,
      ...(errors.current.first ? { firstError: errors.current.first } : {}),
      objects: options.objects(),
      zoom: Math.round(options.zoom() * 100) / 100,
      device: describeDevice(),
    };
    // The feedback prompt counts board time, and attaches how the board was
    // running to any feedback given soon after.
    window.dispatchEvent(
      new CustomEvent(BOARD_TIME_EVENT, {
        detail: {
          visibleMs,
          rttMedian: median(connection.rtt),
          slowFrameMs: Math.round(frames.current.total),
          reconnects: connection.reconnects,
          boardId,
        },
      }),
    );
    frames.current = { count: 0, total: 0, worst: 0 };
    errors.current = { count: 0, first: '' };
    visible.current.ms = 0;
    // A minute spent mostly in another tab says nothing about the board.
    if (visibleMs < MIN_VISIBLE_MS && !body.errors && !body.reconnects) {
      if (leaving) sendSaved({ closing });
      return;
    }
    try {
      save(body);
      if (leaving) sendSaved({ closing });
      else sendSaved({ onlyIfOlderThan: SEND_WHEN_OLDEST_MS });
    } catch {
      // Reporting must never get in the way of the board.
    }
  });

  useEffect(() => {
    if (!enabled) return;
    // Minutes a closed tab couldn't send.
    sendSaved({});
    visible.current = {
      ms: 0,
      since: document.visibilityState === 'visible' ? performance.now() : 0,
    };
    const onVisibility = () => {
      const now = performance.now();
      if (document.visibilityState === 'visible') visible.current.since = now;
      else if (visible.current.since) {
        visible.current.ms += now - visible.current.since;
        visible.current.since = 0;
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    // Long animation frames (Chrome) say how long the page froze; older
    // browsers only have long tasks, a close stand-in.
    let observer: PerformanceObserver | undefined;
    const note = (duration: number) => {
      if (duration < SLOW_FRAME_MS) return;
      frames.current.count++;
      frames.current.total += duration;
      frames.current.worst = Math.max(frames.current.worst, duration);
    };
    try {
      const types = PerformanceObserver.supportedEntryTypes ?? [];
      const type = types.includes('long-animation-frame')
        ? 'long-animation-frame'
        : types.includes('longtask')
          ? 'longtask'
          : undefined;
      if (type) {
        observer = new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) note(entry.duration);
        });
        observer.observe({ type, buffered: false });
      }
    } catch {
      observer = undefined;
    }

    const onError = (event: ErrorEvent | PromiseRejectionEvent) => {
      errors.current.count++;
      if (!errors.current.first) {
        const reason =
          'reason' in event
            ? event.reason instanceof Error
              ? event.reason.message
              : String(event.reason)
            : event.message;
        errors.current.first = String(reason).slice(0, 200);
      }
    };
    window.addEventListener('error', onError);
    window.addEventListener('unhandledrejection', onError);

    const timer = window.setInterval(() => report(false), REPORT_EVERY_MS);
    const onLeave = () => report(true, true);
    window.addEventListener('pagehide', onLeave);
    return () => {
      // Leaving the board inside the app sends what's left.
      report(true);
      window.clearInterval(timer);
      window.removeEventListener('pagehide', onLeave);
      window.removeEventListener('error', onError);
      window.removeEventListener('unhandledrejection', onError);
      document.removeEventListener('visibilitychange', onVisibility);
      observer?.disconnect();
    };
  }, [enabled, boardId]);
}

type Outbox = {
  reports: BoardReport[];
  /** When a batch was last sent or tried (ms since 1970). */
  sentAt: number;
};

function readOutbox(): Outbox {
  try {
    const saved = JSON.parse(localStorage.getItem(OUTBOX_KEY) ?? '{}');
    return {
      reports: Array.isArray(saved.reports) ? saved.reports : [],
      sentAt: Number(saved.sentAt) || 0,
    };
  } catch {
    return { reports: [], sentAt: 0 };
  }
}

function writeOutbox(outbox: Outbox) {
  try {
    localStorage.setItem(OUTBOX_KEY, JSON.stringify(outbox));
  } catch {
    // Storage full or blocked: these minutes are simply not reported.
  }
}

function save(report: BoardReport) {
  const outbox = readOutbox();
  outbox.reports = [...outbox.reports, report].slice(-MAX_SAVED);
  writeOutbox(outbox);
}

/**
 * Sends the saved minutes if it's time: an hour since the last batch, and,
 * with `onlyIfOlderThan`, the oldest minute at least that old. A closing tab
 * uses sendBeacon, which outlives the page.
 */
function sendSaved(options: { closing?: boolean; onlyIfOlderThan?: number }) {
  const outbox = readOutbox();
  const now = Date.now();
  if (!outbox.reports.length || now - outbox.sentAt < SEND_GAP_MS) return;
  const oldest = outbox.reports[0]!.at || now;
  if (options.onlyIfOlderThan && now - oldest < options.onlyIfOlderThan) return;

  const batches: BoardReport[][] = [];
  for (let start = 0; start < outbox.reports.length; start += BATCH_SIZE)
    batches.push(outbox.reports.slice(start, start + BATCH_SIZE));
  const bodies = batches.map((reports) => JSON.stringify({ reports }));

  if (options.closing) {
    // A closing tab can only send a small body; the rest waits.
    if (
      !navigator.sendBeacon ||
      bodies.some((body) => body.length > BEACON_MAX_BYTES)
    )
      return;
    const sent = bodies.every((body) =>
      navigator.sendBeacon(
        '/api/telemetry',
        new Blob([body], { type: 'application/json' }),
      ),
    );
    if (sent) writeOutbox({ reports: [], sentAt: now });
    return;
  }

  // Taken out first, so another tab doesn't send the same minutes.
  writeOutbox({ reports: [], sentAt: now });
  void Promise.all(
    bodies.map((body) =>
      fetch('/api/telemetry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        credentials: 'same-origin',
      }).then((response) => {
        // Signed out: nobody to report these minutes for.
        if (!response.ok && response.status !== 401 && response.status !== 403)
          throw new Error(`Report not saved (${response.status})`);
      }),
    ),
  ).catch(() => {
    // Kept for the next batch, an hour on.
    const current = readOutbox();
    writeOutbox({
      reports: [...outbox.reports, ...current.reports].slice(-MAX_SAVED),
      sentAt: now,
    });
  });
}
