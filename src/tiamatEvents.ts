/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Account events: hearing from the Tiamat account server the moment something about the account changes. */
import { ACCOUNT_TIMEOUT_MS } from './auth.js';
import { SYNC_FORMATS, isNewer, updateNeeded } from './formats.js';
import type { SyncTimers } from './session.js';

const ORIGIN = 'https://account.trytiamat.com';
const EVENTS_PROTOCOL = 'tiamat-account-events';
const POLL_MS = 2 * 60_000;
// The server checks the token only when a socket opens, so a sign-in ended elsewhere stops hearing within this.
const REOPEN_MS = 30 * 60_000;
const PING_MS = 30_000;
const PONG_MS = 10_000;
// The server says hello as soon as a socket opens; one that stays silent is going nowhere.
const HELLO_MS = 10_000;
const RETRY_MS = 1000;
const MAX_RETRY_MS = 60_000;

const NATIVE_TIMERS: SyncTimers = {
  setTimeout: (run, ms) => setTimeout(run, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  setInterval: (run, ms) => setInterval(run, ms),
  clearInterval: (h) => clearInterval(h as ReturnType<typeof setInterval>),
};

/**
 * Options for {@link tiamatEvents}.
 * @public
 */
export interface TiamatEventsOptions {
  /**
   * A current access token for the Tiamat account, or null while signed out. Asked each time a connection opens and
   * before each poll, so it may refresh the token; `() => sync.accessToken().catch(() => null)` on a `tiamat()` sync.
   */
  readonly token: () => Promise<string | null>;
  /**
   * Called with the topics that changed, such as `['entitlements']`, each time the server says so. Called with null
   * when it cannot tell which: once when listening starts, after a gap it cannot account for, and on every poll of a
   * server that keeps no events. Null means "read everything again". An error it throws is passed to `onError`.
   */
  readonly onChange: (topics: readonly string[] | null) => void;
  /** Called when `live` changes: true while a socket is open and events arrive as they happen. */
  readonly onLive?: (live: boolean) => void;
  /** Called with a `SyncError` `update-needed` once, when the server speaks a newer events format, and with anything `onChange` throws. */
  readonly onError?: (error: unknown) => void;
  /** The account server's origin, default `https://account.trytiamat.com`. */
  readonly origin?: string;
  /** How often to ask instead while no socket is open. Default 2 minutes. */
  readonly pollEveryMs?: number;
  /** Replaces the global `fetch`, for tests. */
  readonly fetch?: typeof fetch;
  /** Opens a WebSocket in place of the global `WebSocket`, for tests and runtimes without one. */
  readonly webSocket?: (url: string, protocols: string[]) => WebSocket;
  /** Replaces the global timers, for tests. */
  readonly timers?: SyncTimers;
  /** Replaces `Math.random`, which spreads reconnects out, for tests. */
  readonly random?: () => number;
}

/**
 * A running listener from {@link tiamatEvents}.
 * @public
 */
export interface TiamatEvents {
  /** True while a socket is open; false while it polls, is signed out or has stopped. */
  readonly live: boolean;
  /** Connects again now with a fresh token: call it after signing in or out, or when the device wakes or comes back online. */
  refresh(): void;
  /** Stops for good: closes the socket and every timer. */
  stop(): void;
}

type Counters = Record<string, number>;

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const reads = (format: unknown): boolean => isCount(format) && format >= SYNC_FORMATS['account-events'][0] && format <= SYNC_FORMATS['account-events'][1];

/** The counters of a `{format, topics}` message, or null when it is not one. */
function countersOf(message: { topics?: unknown }): Counters | null {
  const { topics } = message;
  if (topics === null || typeof topics !== 'object' || Array.isArray(topics)) return null;
  const out: Counters = Object.create(null);
  for (const [topic, n] of Object.entries(topics)) {
    if (!isCount(n)) return null;
    out[topic] = n;
  }
  return out;
}

/**
 * Listens for changes to the signed-in Tiamat account: its entitlements, purchases, sign-ins, credits and whatever
 * topics the server adds later. An event names what changed and never carries it, so the app reads that again from
 * where it always did. While a socket is open, events arrive as they happen. While none can be opened, it asks the
 * server every `pollEveryMs` and reports the same way, so an app needs no polling of its own. Nothing is asked while
 * signed out. It starts at once and runs until `stop()`. SPEC.md "Account events" is the server's side.
 * @public
 */
export function tiamatEvents(options: TiamatEventsOptions): TiamatEvents {
  const { origin = ORIGIN, pollEveryMs = POLL_MS, fetch: fetchFn = (...a) => fetch(...a), webSocket = (url, protocols) => new WebSocket(url, protocols), timers = NATIVE_TIMERS, random = Math.random } = options;
  const url = `${origin.replace(/^http/, 'ws')}/v1/events`;

  // The counters last accounted for; null when what happened since the last report is unknown.
  let seen: Counters | null = null;
  let stopped = false;
  let live = false;
  let outdated = false;
  let failures = 0;
  // Each connection attempt takes a number, so a slow one that a newer one replaced does nothing when it lands.
  let attempt = 0;
  let socket: WebSocket | null = null;
  let retryTimer: unknown;
  let pollTimer: unknown;
  let pingTimer: unknown;
  let pongTimer: unknown;
  let reopenTimer: unknown;
  let helloTimer: unknown;

  const report = (topics: readonly string[] | null) => {
    try {
      options.onChange(topics);
    } catch (e) {
      options.onError?.(e);
    }
  };
  const setLive = (next: boolean) => {
    if (live === next) return;
    live = next;
    options.onLive?.(next);
  };
  /** Takes the server's counters and reports what differs from the ones accounted for. */
  const settle = (counters: Counters) => {
    const before = seen;
    seen = counters;
    // A topic that vanished means the server lost its counters, so nothing about the gap is known.
    if (before === null || Object.keys(before).some((topic) => !(topic in counters))) return report(null);
    const changed = Object.keys(counters).filter((topic) => counters[topic] !== before[topic]);
    if (changed.length > 0) report(changed.sort());
  };
  /** True when `format` is one this build cannot read; says so once. */
  const tooNew = (format: unknown): boolean => {
    if (!isNewer('account-events', format)) return false;
    if (!outdated) options.onError?.(updateNeeded('account-events', format, 'the account server\'s events'));
    outdated = true;
    return true;
  };

  const clearSocketTimers = () => {
    timers.clearInterval(pingTimer);
    timers.clearTimeout(pongTimer);
    timers.clearTimeout(reopenTimer);
    timers.clearTimeout(helloTimer);
    pingTimer = pongTimer = reopenTimer = helloTimer = undefined;
  };
  const drop = () => {
    clearSocketTimers();
    const ws = socket;
    socket = null;
    try {
      ws?.close();
    } catch {
      // Already closed.
    }
    setLive(false);
  };

  const poll = async () => {
    if (stopped || live) return;
    const mine = attempt;
    let token: string | null;
    try {
      token = await options.token();
    } catch {
      token = null;
    }
    if (stopped || live || mine !== attempt || token === null) return;
    let counters: Counters | null = null;
    let res: Response;
    try {
      // A poll that never answers would otherwise never end, and the next would start beside it.
      res = await fetchFn(`${origin}/v1/events`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(ACCOUNT_TIMEOUT_MS) });
    } catch {
      // Offline: the app's own read would fail too.
      return;
    }
    // The token was refused, so nothing may be read either: not a change to report.
    if (res.status === 401) return;
    if (res.ok) {
      try {
        const body = (await res.json()) as { format?: unknown; topics?: unknown } | null;
        if (body !== null && typeof body === 'object' && !tooNew(body.format) && reads(body.format)) counters = countersOf(body);
      } catch {
        // Not the counters: treated as a server that keeps none.
      }
    }
    if (stopped || live || mine !== attempt) return;
    if (counters) return settle(counters);
    // A server with no events, or a newer one: the app polls as it did before events existed.
    seen = null;
    report(null);
  };
  const startPolling = () => {
    if (pollTimer === undefined) pollTimer = timers.setInterval(() => void poll(), pollEveryMs);
  };
  const stopPolling = () => {
    timers.clearInterval(pollTimer);
    pollTimer = undefined;
  };

  const retryLater = () => {
    if (stopped) return;
    startPolling();
    const wait = Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** Math.min(failures, 16));
    failures++;
    timers.clearTimeout(retryTimer);
    // Up to half again, so every app does not come back in the same second after an outage.
    retryTimer = timers.setTimeout(() => void connect(), wait * (1 + random() / 2));
  };

  async function connect(): Promise<void> {
    if (stopped) return;
    const mine = ++attempt;
    timers.clearTimeout(retryTimer);
    retryTimer = undefined;
    drop();
    let token: string | null;
    try {
      token = await options.token();
    } catch {
      token = null;
    }
    if (stopped || mine !== attempt) return;
    if (token === null) {
      // Signed out: whoever signs in next may be another account, and the app calls refresh() when someone does.
      seen = null;
      stopPolling();
      retryTimer = timers.setTimeout(() => void connect(), pollEveryMs);
      return;
    }
    let ws: WebSocket;
    try {
      ws = webSocket(url, [EVENTS_PROTOCOL, `bearer.${token}`]);
    } catch {
      return retryLater();
    }
    socket = ws;
    let heard = false;
    const lost = () => {
      if (socket !== ws) return;
      drop();
      retryLater();
    };
    ws.addEventListener('message', (event) => {
      if (socket !== ws) return;
      const data = String((event as MessageEvent).data);
      if (data === 'pong') {
        timers.clearTimeout(pongTimer);
        pongTimer = undefined;
        return;
      }
      let message: { format?: unknown; topics?: unknown; topic?: unknown; n?: unknown };
      try {
        message = JSON.parse(data) as typeof message;
      } catch {
        return lost();
      }
      if (message === null || typeof message !== 'object') return lost();
      // A newer server is left to the poll, which tells the app to read everything as it did before events.
      if (tooNew(message.format) || !reads(message.format)) return lost();
      if (!heard) {
        const counters = countersOf(message);
        if (!counters) return lost();
        heard = true;
        timers.clearTimeout(helloTimer);
        helloTimer = undefined;
        failures = 0;
        stopPolling();
        setLive(true);
        pingTimer = timers.setInterval(() => {
          if (pongTimer !== undefined) return;
          pongTimer = timers.setTimeout(lost, PONG_MS);
          try {
            ws.send('ping');
          } catch {
            lost();
          }
        }, PING_MS);
        reopenTimer = timers.setTimeout(() => void connect(), REOPEN_MS);
        return settle(counters);
      }
      if (typeof message.topic !== 'string' || !isCount(message.n)) return lost();
      seen ??= Object.create(null) as Counters;
      if (seen[message.topic] === message.n) return;
      seen[message.topic] = message.n;
      report([message.topic]);
    });
    // A browser reports a refused upgrade (401, 503) only as an error and a close, with no status.
    ws.addEventListener('error', lost);
    ws.addEventListener('close', lost);
    helloTimer = timers.setTimeout(lost, HELLO_MS);
  }

  void connect();

  return {
    get live() {
      return live;
    },
    refresh() {
      if (stopped) return;
      failures = 0;
      void connect();
    },
    stop() {
      stopped = true;
      attempt++;
      timers.clearTimeout(retryTimer);
      stopPolling();
      drop();
    },
  };
}
