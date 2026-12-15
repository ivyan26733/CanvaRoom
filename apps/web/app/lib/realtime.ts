import {
  readOutbox,
  writeOutbox,
  type Board,
  type BoardObject,
  type ChatMessage,
  type Operation,
  type Peer,
} from './api';

export type LiveCursor = {
  x: number;
  y: number;
  page?: string;
  /** Set while this person is drawing, erasing, or typing. */
  active?: boolean;
  /** The part of the canvas they see while active: x, y, width, height. */
  view?: [number, number, number, number];
};

export type LiveMessage = {
  t: 'live';
  peerId: string;
  cursor?: LiveCursor | null;
  upsert?: BoardObject[];
  append?: { id: string; points: number[] }[];
  remove?: string[];
};

export type ServerMessage =
  | {
      t: 'welcome';
      board: Board;
      objects: BoardObject[];
      messages: ChatMessage[];
      peers: Peer[];
      self: { peerId: string; userId: string };
      iceServers: RTCIceServer[];
      /** Calls go through the server's SFU rather than peer to peer. */
      sfu?: boolean;
    }
  | { t: 'op'; op: Operation; by: string }
  | { t: 'ack'; id: string }
  | { t: 'nack'; id: string; message: string; retry?: boolean }
  | LiveMessage
  | { t: 'chat'; message: ChatMessage; clientId: string }
  | { t: 'typing'; peerId: string; name: string }
  | { t: 'presence'; peers: Peer[] }
  | { t: 'signal'; from: string; data: unknown }
  | { t: 'board'; board: Board }
  | { t: 'reset'; objects: BoardObject[] }
  | { t: 'deleted' }
  | { t: 'error'; message: string; fatal?: boolean }
  | { t: 'pong' };

/** A microphone on the SFU, with the server's proof that it is this tab's. */
export type CallAudio = { session: string; track: string; token: string };

export type ConnectionStatus = 'connecting' | 'live' | 'offline';

type Handlers = {
  onMessage: (message: ServerMessage) => void;
  onStatus: (status: ConnectionStatus) => void;
  /** Called when unsent edits change, so the UI can show a saving state. */
  onPending: (count: number) => void;
  /** True while someone is mid-gesture, so a planned reconnect waits. */
  isBusy?: () => boolean;
};

const PING_EVERY_MS = 10_000;
const DEAD_AFTER_MS = 25_000;
const LIVE_FLUSH_MS = 16;
/**
 * A pointer that is only moving, not drawing, is sent at most this often.
 * Remote cursors glide between updates over 70 ms, so it looks the same,
 * and it halves the traffic of everyone hovering over a board.
 */
const CURSOR_FLUSH_MS = 33;
/**
 * Vercel ends a WebSocket when its function reaches the maximum duration (300 s
 * on Hobby). Reconnecting a little earlier, at a moment when nobody is
 * mid-stroke, keeps that cut from interrupting anything.
 */
const ROTATE_AFTER_MS =
  Number(process.env.NEXT_PUBLIC_REALTIME_ROTATE_MS) || 265_000;
const ROTATE_DEADLINE_MS = ROTATE_AFTER_MS + 27_000;
/** Closing code that tells the server a replacement connection took over. */
const HANDED_OVER = 4001;
/** How long edits are kept to replay over a fresh board snapshot. */
const RECENT_OPS_MS = 10_000;
const RETRY_SAVE_MS = 2_000;
/** A tab hidden this long shows as away; quick tab switches don't flicker. */
const AWAY_AFTER_MS = 5_000;
/** Back from the background with nothing heard this long: the socket may be dead. */
const STALE_ON_RETURN_MS = 8_000;
/**
 * A tab hidden this long lets go of its connection, and reconnects when shown
 * again. An open WebSocket keeps a Vercel function (and its memory) running
 * the whole time, so tabs left in the background were most of the bill.
 */
const PARK_AFTER_MS = 3 * 60_000;
/** While a hidden tab can't let go yet (a call, unsaved edits), check again. */
const PARK_RETRY_MS = 60_000;
/**
 * A visible tab nobody has touched for this long lets go of its connection
 * too, when no one else is on the board to send it changes. Any key, click,
 * scroll or pointer movement reconnects it at once.
 */
const IDLE_PARK_MS = 30 * 60_000;
const IDLE_CHECK_MS = 60_000;
const INPUT_EVENTS = [
  'pointerdown',
  'pointermove',
  'keydown',
  'wheel',
] as const;
/**
 * Failed connections in a row before asking whether the person is still
 * signed in. A refused upgrade looks the same as a network error to the
 * page, so without asking, a signed-out tab retried forever.
 */
const CHECK_SESSION_AFTER = 3;

function realtimeUrl() {
  const override = process.env.NEXT_PUBLIC_REALTIME_URL;
  if (override) return override;
  // `next dev` cannot proxy WebSocket upgrades, so talk to the API directly.
  if (process.env.NODE_ENV === 'development')
    return `ws://${location.hostname}:4000/api/ws`;
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/ws`;
}

/**
 * One WebSocket per open board.
 *
 * Edits go into a persistent outbox and stay there until the server
 * acknowledges them, so nothing is lost across reconnects or reloads. Live
 * activity (cursor, in-progress strokes, moves, typing) is coalesced and sent
 * at most once per frame.
 */
/** How the connection behaved since the last report; see `takeStats`. */
export type ConnectionStats = {
  /** Ping round trips, in milliseconds. */
  rtt: number[];
  /** From sending an edit to the server confirming it was saved, in ms. */
  saves: number[];
  reconnects: number;
  /** Edits the server refused or couldn't save. */
  rejected: number;
  offlineMs: number;
};

export class RealtimeClient {
  readonly peerId = crypto.randomUUID();
  private pingSentAt = 0;
  /**
   * When the ping we're waiting on was sent (wall clock), or 0 when nothing
   * is outstanding. The connection is dead only if that ping goes unanswered.
   */
  private awaitingSince = 0;
  private savesStarted = new Map<string, number>();
  private stats: ConnectionStats = {
    rtt: [],
    saves: [],
    reconnects: 0,
    rejected: 0,
    offlineMs: 0,
  };
  private offlineSince = 0;
  status: ConnectionStatus = 'connecting';
  private socket: WebSocket | null = null;
  /** A replacement connection opened before the current one is closed. */
  private next: WebSocket | null = null;
  private outbox: Operation[];
  private recentOps: { at: number; op: Operation }[] = [];
  private closed = false;
  private retryDelay = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private rotateTimer: ReturnType<typeof setInterval> | undefined;
  private lastHeard = Date.now();
  private openedAt = 0;
  private call: { inCall: boolean; muted: boolean; audio?: CallAudio } = {
    inCall: false,
    muted: false,
  };
  private away = false;
  private recording = false;
  private awayTimer: ReturnType<typeof setTimeout> | undefined;
  /** The page is hidden in the back/forward cache, so stay disconnected. */
  private suspended = false;
  /** Hidden long enough to let go of the connection until shown again. */
  private parked = false;
  private parkTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the person last used this tab, for parking idle visible tabs. */
  private lastInput = Date.now();
  private idleTimer: ReturnType<typeof setInterval> | undefined;
  /** Other tabs on this board; an idle tab stays connected while any are. */
  private others = 0;
  /** Connections that closed before their welcome, in a row. */
  private failures = 0;
  private checkingSession = false;
  private live: {
    cursor?: LiveCursor | null;
    upsert?: BoardObject[] | undefined;
    append?: { id: string; points: number[] }[] | undefined;
    remove?: string[];
  } = {};
  private liveTimer: ReturnType<typeof setTimeout> | undefined;
  private liveDue = 0;
  private appendIndex = new Map<string, number[]>();

  constructor(
    private readonly boardId: string,
    private readonly userId: string,
    private readonly color: string,
    private readonly handlers: Handlers,
  ) {
    this.outbox = readOutbox(this.outboxKey);
    this.connect();
    window.addEventListener('online', this.reconnectNow);
    window.addEventListener('pagehide', this.onPageHide);
    window.addEventListener('pageshow', this.onPageShow);
    document.addEventListener('visibilitychange', this.onVisible);
    if (document.visibilityState === 'hidden') this.onVisible();
    for (const type of INPUT_EVENTS)
      window.addEventListener(type, this.onInput, { passive: true });
    this.idleTimer = setInterval(this.parkIfIdle, IDLE_CHECK_MS);
  }

  private onInput = () => {
    this.lastInput = Date.now();
    if (this.parked && document.visibilityState === 'visible') this.wake();
  };

  /** Parks a visible tab left untouched, when that interrupts nobody. */
  private parkIfIdle = () => {
    if (
      document.visibilityState === 'visible' &&
      !this.parked &&
      this.others === 0 &&
      Date.now() - this.lastInput > IDLE_PARK_MS
    )
      this.park(true);
  };

  /** Unsent edits belong to one person on one board. */
  private get outboxKey() {
    return `${this.userId}.${this.boardId}`;
  }

  get pendingOperations() {
    return this.outbox;
  }

  private setStatus(status: ConnectionStatus) {
    if (this.status === status) return;
    if (status === 'offline') {
      this.offlineSince = performance.now();
      this.stats.reconnects++;
    } else if (status === 'live' && this.offlineSince) {
      this.stats.offlineMs += performance.now() - this.offlineSince;
      this.offlineSince = 0;
    }
    this.status = status;
    this.handlers.onStatus(status);
  }

  /**
   * Opens a connection. With `handover`, the current one keeps carrying
   * everything until the new one is live, so planned reconnects (Vercel's
   * duration limit, a resync) never drop anyone from the room or the call.
   */
  private connect(handover = false) {
    if (this.closed || this.suspended || this.parked) return;
    clearTimeout(this.retryTimer);
    if (handover && this.socket?.readyState !== WebSocket.OPEN)
      handover = false;
    if (!handover)
      this.setStatus(this.status === 'live' ? 'connecting' : this.status);
    const socket = new WebSocket(realtimeUrl());
    if (handover) {
      this.next?.close();
      this.next = socket;
    } else {
      this.next?.close();
      this.next = null;
      const prior = this.socket;
      this.socket = socket;
      prior?.close();
    }
    let welcomed = false;
    socket.onopen = () => {
      if (!handover) this.lastHeard = Date.now();
      socket.send(
        JSON.stringify({
          t: 'hello',
          boardId: this.boardId,
          peerId: this.peerId,
          color: this.color,
          ...this.call,
          ...(this.away ? { away: true } : {}),
          ...(this.recording ? { recording: true } : {}),
        }),
      );
    };
    socket.onmessage = (event) => {
      let message: ServerMessage;
      try {
        message = JSON.parse(event.data as string) as ServerMessage;
      } catch {
        return;
      }
      if (message.t === 'welcome' || message.t === 'presence')
        this.others = message.peers.filter(
          (peer) => peer.peerId !== this.peerId,
        ).length;
      if (message.t === 'welcome') {
        welcomed = true;
        if (this.next === socket) {
          const old = this.socket;
          this.next = null;
          this.socket = socket;
          old?.close(HANDED_OVER, 'handed over');
        }
        this.lastHeard = Date.now();
        this.retryDelay = 0;
        this.failures = 0;
        this.openedAt = Date.now();
        this.setStatus('live');
        this.handlers.onMessage(message);
        // Replay anything the server has not confirmed. Operations are
        // idempotent, so a replay of an applied edit is harmless.
        for (const op of this.outbox) this.rawSend({ t: 'op', op });
        this.startPing();
        return;
      }
      if (this.socket !== socket) {
        // Before its welcome, a replacement only matters once the old
        // connection is gone; until then both carry the same messages.
        if (this.next !== socket || welcomed) return;
        if (this.socket?.readyState === WebSocket.OPEN) return;
      }
      this.lastHeard = Date.now();
      // Anything from the server proves the connection is alive.
      this.awaitingSince = 0;
      if (message.t === 'pong' && this.pingSentAt) {
        this.sample(this.stats.rtt, performance.now() - this.pingSentAt);
        this.pingSentAt = 0;
      }
      if (message.t === 'op') this.remember(message.op);
      if (message.t === 'ack' || message.t === 'nack') {
        const started = this.savesStarted.get(message.id);
        if (message.t === 'nack' && !message.retry) this.stats.rejected++;
        if (started !== undefined && message.t === 'ack') {
          this.sample(this.stats.saves, performance.now() - started);
          this.savesStarted.delete(message.id);
        }
        if (message.t === 'nack' && message.retry) {
          this.retrySoon(message.id);
          return;
        }
        const own = this.outbox.find((op) => op.id === message.id);
        if (own && message.t === 'ack') this.remember(own);
        this.outbox = this.outbox.filter((op) => op.id !== message.id);
        writeOutbox(this.outboxKey, this.outbox);
        this.handlers.onPending(this.outbox.length);
      }
      if (message.t === 'error' && message.fatal) this.closed = true;
      this.handlers.onMessage(message);
    };
    socket.onclose = () => {
      if (this.next === socket) {
        // The replacement failed; the current connection carries on, and the
        // next rotation tries again.
        this.next = null;
        if (this.socket?.readyState === WebSocket.OPEN) return;
        this.socket = null;
      } else if (this.socket !== socket) return;
      else if (this.next) {
        // The server dropped the old connection as the new one joined.
        this.socket = null;
        return;
      }
      this.socket = null;
      clearInterval(this.pingTimer);
      clearInterval(this.rotateTimer);
      if (this.closed || this.suspended || this.parked) return;
      this.setStatus('offline');
      if (!welcomed && ++this.failures >= CHECK_SESSION_AFTER)
        void this.checkSession();
      this.retryTimer = setTimeout(() => this.connect(), this.retryDelay);
      this.retryDelay = Math.min(8000, Math.max(500, this.retryDelay * 2));
    };
    socket.onerror = () => socket.close();
  }

  /**
   * Stops retrying once the server says this person is signed out, and says
   * so. A network error (or any other answer) keeps the retries going.
   * Unsent edits stay in the outbox and go out after signing back in.
   */
  private async checkSession() {
    if (this.checkingSession) return;
    this.checkingSession = true;
    try {
      const response = await fetch('/api/auth/me', {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!response.ok) return;
      const { user } = (await response.json()) as { user: unknown };
      if (user || this.closed || this.status === 'live') return;
      this.closed = true;
      clearTimeout(this.retryTimer);
      this.handlers.onMessage({
        t: 'error',
        message:
          'You were signed out, so this board stopped syncing. Sign in again to keep working; your unsaved changes will be sent then.',
        fatal: true,
      });
    } catch {
      // Offline or unreachable: keep retrying.
    } finally {
      this.checkingSession = false;
    }
  }

  private remember(op: Operation) {
    const now = Date.now();
    this.recentOps = this.recentOps.filter(
      (item) => now - item.at < RECENT_OPS_MS,
    );
    this.recentOps.push({ at: now, op });
  }

  /**
   * Edits from the last few seconds, by anyone. A board snapshot can be read
   * just before an edit that was already delivered (or confirmed) is saved,
   * so these are replayed on top of it.
   */
  get recentOperations() {
    const now = Date.now();
    return this.recentOps
      .filter((item) => now - item.at < RECENT_OPS_MS)
      .map((item) => item.op);
  }

  /** Resends an edit the server could not save, without waiting to reconnect. */
  private retrySoon(id: string) {
    setTimeout(() => {
      const op = this.outbox.find((item) => item.id === id);
      if (op) this.rawSend({ t: 'op', op });
    }, RETRY_SAVE_MS);
  }

  private startPing() {
    clearInterval(this.pingTimer);
    this.awaitingSince = 0;
    this.pingTimer = setInterval(() => {
      // Dead only when a ping we sent went unanswered. Chrome runs timers in
      // a hidden tab about once a minute; judging by the time since we last
      // heard anything, that gap alone looked like a dead connection and
      // closed healthy sockets every couple of minutes.
      if (this.awaitingSince) {
        if (Date.now() - this.awaitingSince > DEAD_AFTER_MS)
          this.socket?.close();
        return;
      }
      if (this.rawSend({ t: 'ping' })) {
        // Time a round trip only from a ping with no reply still in flight.
        const now = performance.now();
        if (!this.pingSentAt || now - this.pingSentAt > DEAD_AFTER_MS)
          this.pingSentAt = now;
        this.awaitingSince = Date.now();
      }
    }, PING_EVERY_MS);
    clearInterval(this.rotateTimer);
    this.rotateTimer = setInterval(() => {
      const age = Date.now() - this.openedAt;
      if (age < ROTATE_AFTER_MS) return;
      if (age < ROTATE_DEADLINE_MS && this.handlers.isBusy?.()) return;
      if (this.next) return;
      this.flushLive();
      this.retryDelay = 0;
      this.openedAt = Date.now();
      this.connect(true);
    }, 1_000);
  }

  private reconnectNow = () => {
    if (this.closed) return;
    if (this.socket?.readyState === WebSocket.OPEN) return;
    if (this.socket?.readyState === WebSocket.CONNECTING) return;
    this.retryDelay = 0;
    const stale = this.socket;
    this.socket = null;
    stale?.close();
    this.connect();
  };

  /** Fetches a fresh copy of the board without leaving the room. */
  resync() {
    if (this.next) return;
    this.connect(true);
  }

  private onVisible = () => {
    clearTimeout(this.awayTimer);
    clearTimeout(this.parkTimer);
    if (document.visibilityState === 'hidden') {
      this.awayTimer = setTimeout(() => this.setAway(true), AWAY_AFTER_MS);
      this.parkTimer = setTimeout(this.park, PARK_AFTER_MS);
      return;
    }
    if (this.parked) {
      this.lastInput = Date.now();
      this.wake();
      return;
    }
    this.setAway(false);
    // A phone that slept may still report the old socket as open although
    // the server dropped it long ago.
    if (
      this.socket?.readyState === WebSocket.OPEN &&
      Date.now() - this.lastHeard > STALE_ON_RETURN_MS
    ) {
      this.rawSend({ t: 'ping' });
      const before = this.lastHeard;
      setTimeout(() => {
        if (this.lastHeard === before && !this.closed) this.socket?.close();
      }, 2_000);
    }
    this.reconnectNow();
  };

  /** Reconnects a parked tab; the welcome brings the board up to date. */
  private wake() {
    this.parked = false;
    this.away = false;
    this.retryDelay = 0;
    this.socket = null;
    this.next = null;
    this.connect();
  }

  /**
   * Lets go of the connection of a tab that has stayed hidden (or, when
   * `idle`, stayed visible but untouched), unless that would interrupt
   * something: a call, a recording, an unfinished gesture, or edits the
   * server hasn't confirmed yet.
   */
  private park = (idle?: boolean) => {
    if (
      this.closed ||
      this.parked ||
      (idle !== true && document.visibilityState !== 'hidden')
    )
      return;
    if (
      this.call.inCall ||
      this.recording ||
      this.outbox.length ||
      this.next ||
      this.handlers.isBusy?.()
    ) {
      // A hidden tab tries again soon; an idle one at its next check.
      if (idle !== true) this.parkTimer = setTimeout(this.park, PARK_RETRY_MS);
      return;
    }
    this.flushLive();
    this.parked = true;
    clearInterval(this.pingTimer);
    clearInterval(this.rotateTimer);
    clearTimeout(this.retryTimer);
    for (const socket of [this.socket, this.next])
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send('{"t":"bye"}');
        socket.close(1000, 'bye');
      } else socket?.close();
    // Shown as reconnecting, not offline, when the tab comes back.
    this.setStatus('connecting');
  };

  /** Tells everyone on the board this tab is (or stopped) recording. */
  setRecording(recording: boolean) {
    if (this.recording === recording) return;
    this.recording = recording;
    this.rawSend({ t: 'recording', recording });
  }

  private setAway(away: boolean) {
    if (this.away === away) return;
    this.away = away;
    this.rawSend({ t: 'away', away });
  }

  /** Tells the room this tab is gone before the page unloads or freezes. */
  private onPageHide = (event: PageTransitionEvent) => {
    if (this.closed) return;
    this.flushLive();
    for (const socket of [this.socket, this.next])
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send('{"t":"bye"}');
        socket.close(1000, 'bye');
      }
    if (event.persisted) {
      // Kept in the back/forward cache: reconnect if the page comes back.
      this.suspended = true;
      clearInterval(this.pingTimer);
      clearInterval(this.rotateTimer);
      clearTimeout(this.retryTimer);
    }
  };

  private onPageShow = (event: PageTransitionEvent) => {
    if (!event.persisted || !this.suspended) return;
    this.suspended = false;
    this.retryDelay = 0;
    this.socket = null;
    this.next = null;
    this.connect();
  };

  private sample(list: number[], value: number) {
    if (list.length < 500) list.push(Math.round(value));
  }

  /** The connection's numbers since the last call, for the performance report. */
  takeStats(): ConnectionStats {
    const taken = this.stats;
    if (this.offlineSince) {
      const now = performance.now();
      taken.offlineMs += now - this.offlineSince;
      this.offlineSince = now;
    }
    this.stats = {
      rtt: [],
      saves: [],
      reconnects: 0,
      rejected: 0,
      offlineMs: 0,
    };
    return { ...taken, offlineMs: Math.round(taken.offlineMs) };
  }

  private rawSend(message: unknown) {
    if (this.socket?.readyState !== WebSocket.OPEN || this.status !== 'live')
      return false;
    this.socket.send(JSON.stringify(message));
    return true;
  }

  sendOperation(op: Operation) {
    // Timed from the first send, so time spent offline counts as the user
    // felt it.
    if (this.savesStarted.size < 500)
      this.savesStarted.set(op.id, performance.now());
    this.outbox = [...this.outbox, op];
    writeOutbox(this.outboxKey, this.outbox);
    this.handlers.onPending(this.outbox.length);
    this.rawSend({ t: 'op', op });
  }

  sendChat(clientId: string, text: string) {
    return this.rawSend({ t: 'chat', clientId, text });
  }

  sendTyping() {
    this.rawSend({ t: 'typing' });
  }

  sendSignal(to: string, data: unknown) {
    this.rawSend({ t: 'signal', to, data });
  }

  /** `audio` names the microphone this tab published to the SFU. */
  setCall(inCall: boolean, muted: boolean, audio?: CallAudio) {
    this.call = { inCall, muted, ...(audio ? { audio } : {}) };
    this.rawSend({ t: 'call', ...this.call });
  }

  // ---- Live activity, coalesced per frame ----

  liveCursor(cursor: LiveCursor | null) {
    this.live.cursor = cursor;
    this.scheduleLive(
      cursor && !cursor.active ? CURSOR_FLUSH_MS : LIVE_FLUSH_MS,
    );
  }

  /** Streams an object that is being drawn, moved, resized, or typed. */
  liveUpsert(objects: BoardObject[]) {
    const upsert = new Map(
      (this.live.upsert ?? []).map((object) => [object.id, object]),
    );
    for (const object of objects) {
      upsert.set(object.id, object);
      this.appendIndex.delete(object.id);
    }
    this.live.upsert = [...upsert.values()];
    this.live.append = this.live.append?.filter((item) => !upsert.has(item.id));
    this.scheduleLive();
  }

  /** Adds points to a pen stroke that was already sent with liveUpsert. */
  liveAppend(id: string, points: number[]) {
    if (this.live.upsert?.some((object) => object.id === id)) {
      this.live.upsert = this.live.upsert.map((object) =>
        object.id === id
          ? { ...object, points: [...(object.points ?? []), ...points] }
          : object,
      );
    } else {
      let pending = this.appendIndex.get(id);
      if (!pending) {
        pending = [];
        this.appendIndex.set(id, pending);
        this.live.append = [
          ...(this.live.append ?? []),
          { id, points: pending },
        ];
      }
      pending.push(...points);
    }
    this.scheduleLive();
  }

  liveRemove(ids: string[]) {
    if (!ids.length) return;
    const removed = new Set(ids);
    this.live.upsert = this.live.upsert?.filter(
      (object) => !removed.has(object.id),
    );
    this.live.append = this.live.append?.filter(
      (item) => !removed.has(item.id),
    );
    for (const id of ids) this.appendIndex.delete(id);
    this.live.remove = [...(this.live.remove ?? []), ...ids];
    this.scheduleLive();
  }

  /** Sends pending live activity now, before an operation that ends it. */
  flushLive() {
    clearTimeout(this.liveTimer);
    this.liveTimer = undefined;
    const live = this.live;
    this.live = {};
    this.appendIndex.clear();
    const message: Record<string, unknown> = { t: 'live' };
    if (live.cursor !== undefined) message.cursor = live.cursor;
    if (live.upsert?.length) message.upsert = live.upsert;
    if (live.append?.length) message.append = live.append;
    if (live.remove?.length) message.remove = live.remove;
    if (Object.keys(message).length > 1) this.rawSend(message);
  }

  /** Sends pending live activity within `delay`, or sooner if already due. */
  private scheduleLive(delay = LIVE_FLUSH_MS) {
    const due = performance.now() + delay;
    if (this.liveTimer) {
      if (this.liveDue <= due) return;
      clearTimeout(this.liveTimer);
    }
    this.liveDue = due;
    this.liveTimer = setTimeout(() => this.flushLive(), delay);
  }

  close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    clearTimeout(this.liveTimer);
    clearInterval(this.pingTimer);
    clearInterval(this.rotateTimer);
    clearTimeout(this.awayTimer);
    clearTimeout(this.parkTimer);
    window.removeEventListener('online', this.reconnectNow);
    window.removeEventListener('pagehide', this.onPageHide);
    window.removeEventListener('pageshow', this.onPageShow);
    document.removeEventListener('visibilitychange', this.onVisible);
    for (const type of INPUT_EVENTS)
      window.removeEventListener(type, this.onInput);
    clearInterval(this.idleTimer);
    for (const socket of [this.socket, this.next])
      if (socket?.readyState === WebSocket.OPEN) socket.send('{"t":"bye"}');
    this.next?.close();
    this.next = null;
    this.socket?.close();
    this.socket = null;
  }
}
