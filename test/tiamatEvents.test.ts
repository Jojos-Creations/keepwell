/** Account events: a socket that reports what changed, and polling that reports the same way while no socket opens. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SyncError, tiamatEvents } from '../src/index.js';
import type { SyncTimers, TiamatEventsOptions } from '../src/index.js';

const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

/** Timers a test moves by hand. */
function clock() {
  let now = 0;
  let ids = 0;
  const pending = new Map<number, { at: number; every: number | null; run: () => void }>();
  const add = (run: () => void, ms: number, every: number | null) => {
    pending.set(++ids, { at: now + ms, every, run });
    return ids;
  };
  const timers: SyncTimers = {
    setTimeout: (run, ms) => add(run, ms, null),
    clearTimeout: (h) => void pending.delete(h as number),
    setInterval: (run, ms) => add(run, ms, ms),
    clearInterval: (h) => void pending.delete(h as number),
  };
  /** Moves time on, running what comes due in order and letting each settle. */
  const advance = async (ms: number) => {
    const end = now + ms;
    for (;;) {
      const due = [...pending].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      const [id, t] = due;
      now = t.at;
      if (t.every === null) pending.delete(id);
      else t.at += t.every;
      t.run();
      await flush();
    }
    now = end;
    await flush();
  };
  return { timers, advance, pending: () => pending.size };
}

class FakeSocket {
  readonly sent: string[] = [];
  closed = false;
  /** Answers each ping as the server does; a test turns it off to play a dead connection. */
  pongs = true;
  private readonly listeners = new Map<string, ((event: unknown) => void)[]>();
  readonly url: string;
  readonly protocols: string[];
  constructor(url: string, protocols: string[]) {
    this.url = url;
    this.protocols = protocols;
  }
  addEventListener(type: string, listener: (event: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  send(data: string) {
    if (this.closed) throw new Error('closed');
    this.sent.push(data);
    if (data === 'ping' && this.pongs) this.say('pong');
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', {});
  }
  emit(type: string, event: unknown) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
  say(message: unknown) {
    this.emit('message', { data: typeof message === 'string' ? message : JSON.stringify(message) });
  }
}

function listener(overrides: Partial<TiamatEventsOptions> = {}, answer: () => Response = () => new Response('', { status: 503 }), token: string | null = 'tok-1') {
  const { timers, advance, pending } = clock();
  const sockets: FakeSocket[] = [];
  const changes: (readonly string[] | null)[] = [];
  const lives: boolean[] = [];
  const errors: unknown[] = [];
  const polls: { url: string; authorization: string | null }[] = [];
  const signals: (AbortSignal | null | undefined)[] = [];
  const state = { token, refuse: false };
  const events = tiamatEvents({
    origin: 'https://account.example',
    token: async () => state.token,
    onChange: (topics) => void changes.push(topics),
    onLive: (live) => void lives.push(live),
    onError: (e) => void errors.push(e),
    fetch: (async (url: string, init?: RequestInit) => {
      polls.push({ url, authorization: new Headers(init?.headers).get('authorization') });
      signals.push(init?.signal);
      return answer();
    }) as typeof fetch,
    webSocket: (url, protocols) => {
      if (state.refuse) throw new Error('no sockets here');
      const ws = new FakeSocket(url, protocols);
      sockets.push(ws);
      return ws as unknown as WebSocket;
    },
    timers,
    random: () => 0,
    ...overrides,
  });
  const last = () => sockets.at(-1) as FakeSocket;
  return { events, sockets, last, changes, lives, errors, polls, signals, state, advance, pending };
}

const hello = (topics: Record<string, number> = {}) => ({ format: 1, topics });
const counters = (topics: Record<string, number>) => () => Response.json({ format: 1, topics });

test('it opens a socket with the token as a subprotocol, reports everything once, then each topic as it changes', async () => {
  const l = listener();
  await flush();
  assert.equal(l.sockets.length, 1);
  assert.equal(l.last().url, 'wss://account.example/v1/events');
  assert.deepEqual(l.last().protocols, ['tiamat-account-events', 'bearer.tok-1']);
  assert.equal(l.events.live, false, 'not live until the server has answered');
  assert.deepEqual(l.changes, []);
  l.last().say(hello({ entitlements: 4 }));
  assert.equal(l.events.live, true);
  assert.deepEqual(l.lives, [true]);
  assert.deepEqual(l.changes, [null], 'whatever happened before listening began is unknown');
  l.last().say({ format: 1, topic: 'entitlements', n: 5 });
  l.last().say({ format: 1, topic: 'credits', n: 1 });
  assert.deepEqual(l.changes, [null, ['entitlements'], ['credits']]);
  l.last().say({ format: 1, topic: 'credits', n: 1 });
  assert.deepEqual(l.changes.length, 3, 'a count already accounted for is no change');
  assert.deepEqual(l.polls, [], 'a live socket polls nothing');
  await l.advance(20 * 60_000);
  assert.deepEqual(l.polls, []);
  assert.deepEqual(l.errors, []);
  l.events.stop();
});

test('after a dropped socket it reports only the topics whose counters moved while it was away', async () => {
  const l = listener();
  await flush();
  l.last().say(hello({ entitlements: 4, purchases: 2 }));
  l.last().close();
  assert.equal(l.events.live, false);
  assert.deepEqual(l.lives, [true, false]);
  assert.equal(l.sockets.length, 1, 'control: no reconnect before the wait');
  await l.advance(999);
  assert.equal(l.sockets.length, 1);
  await l.advance(1);
  assert.equal(l.sockets.length, 2);
  l.last().say(hello({ entitlements: 4, purchases: 3, 'sign-ins': 1 }));
  assert.deepEqual(l.changes, [null, ['purchases', 'sign-ins']]);

  l.last().close();
  await l.advance(1000);
  l.last().say(hello({ entitlements: 4, purchases: 3, 'sign-ins': 1 }));
  assert.deepEqual(l.changes.length, 2, 'nothing moved, so nothing is reported');

  l.last().close();
  await l.advance(1000);
  l.last().say(hello({ entitlements: 1 }));
  assert.deepEqual(l.changes.at(-1), null, 'counters that went missing say the gap cannot be accounted for');
  assert.equal(l.changes.length, 3);
  l.events.stop();
});

test('while no socket opens it polls the counters and reports the same way, and stops polling once one opens', async () => {
  let answer = counters({ entitlements: 1 });
  const l = listener({ pollEveryMs: 60_000 }, () => answer());
  l.state.refuse = true;
  await flush();
  assert.deepEqual(l.polls, [], 'control: the first poll waits its turn');
  await l.advance(60_000);
  assert.deepEqual(l.polls, [{ url: 'https://account.example/v1/events', authorization: 'Bearer tok-1' }]);
  assert.deepEqual(l.changes, [null]);
  await l.advance(60_000);
  assert.deepEqual(l.changes, [null], 'the same counters are no change');
  answer = counters({ entitlements: 2, credits: 1 });
  await l.advance(60_000);
  assert.deepEqual(l.changes, [null, ['credits', 'entitlements']]);
  assert.equal(l.events.live, false);

  l.state.refuse = false;
  l.events.refresh();
  await flush();
  l.last().say(hello({ entitlements: 2, credits: 2 }));
  assert.deepEqual(l.changes.at(-1), ['credits']);
  const asked = l.polls.length;
  await l.advance(10 * 60_000);
  assert.equal(l.polls.length, asked, 'no poll while live');
  l.events.stop();
});

test('a server that keeps no events, or is down, makes every poll a "read everything again"', async () => {
  let answer = () => new Response('{"error":"not_found"}', { status: 404 });
  const l = listener({ pollEveryMs: 60_000 }, () => answer());
  l.state.refuse = true;
  await flush();
  await l.advance(180_000);
  assert.deepEqual(l.changes, [null, null, null]);
  answer = () => new Response('', { status: 401 });
  await l.advance(60_000);
  assert.equal(l.changes.length, 3, 'a refused token is nothing to read');
  answer = () => {
    throw new TypeError('fetch failed');
  };
  await l.advance(60_000);
  assert.equal(l.changes.length, 3, 'offline is nothing to read');
  answer = () => new Response('<html>signed in to the hotel wifi?</html>');
  await l.advance(60_000);
  assert.deepEqual(l.changes, [null, null, null, null], 'an answer that is not the counters is a server that keeps none');
  l.changes.pop();
  answer = counters({ entitlements: 9 });
  await l.advance(60_000);
  assert.deepEqual(l.changes.at(-1), null, 'the first counters after a blind stretch account for nothing before them');
  assert.equal(l.changes.length, 4);
  assert.deepEqual(l.errors, []);
  l.events.stop();
});

test('signed out it asks nothing, and a refresh after signing in starts over for the new account', async () => {
  const l = listener({ pollEveryMs: 60_000 }, undefined, null);
  await flush();
  await l.advance(5 * 60_000);
  assert.equal(l.sockets.length, 0);
  assert.deepEqual(l.polls, []);
  assert.deepEqual(l.changes, []);
  l.state.token = 'tok-a';
  l.events.refresh();
  await flush();
  assert.deepEqual(l.last().protocols, ['tiamat-account-events', 'bearer.tok-a']);
  l.last().say(hello({ entitlements: 3 }));
  assert.deepEqual(l.changes, [null]);

  l.state.token = null;
  l.events.refresh();
  await flush();
  assert.equal(l.last().closed, true);
  assert.equal(l.events.live, false);
  l.state.token = 'tok-b';
  await l.advance(60_000);
  assert.equal(l.sockets.length, 2, 'it finds the sign-in by itself within a poll');
  l.last().say(hello({ entitlements: 3 }));
  assert.deepEqual(l.changes, [null, null], 'the same counters on another account are not "nothing changed"');
  l.events.stop();
});

test('it pings a live socket and reconnects when no pong comes back', async () => {
  const l = listener();
  await flush();
  l.last().say(hello());
  await l.advance(30_000);
  assert.deepEqual(l.last().sent, ['ping']);
  l.last().pongs = false;
  await l.advance(30_000);
  assert.deepEqual(l.last().sent, ['ping', 'ping']);
  assert.equal(l.sockets.length, 1);
  await l.advance(9_999);
  assert.equal(l.last().closed, false);
  await l.advance(1);
  assert.equal(l.sockets[0]?.closed, true, 'ten seconds without a pong');
  assert.equal(l.events.live, false);
  await l.advance(1000);
  assert.equal(l.sockets.length, 2);
  assert.deepEqual(l.changes, [null], 'pongs are not changes');
  l.events.stop();
});

test('it opens the socket again every half hour with a fresh token', async () => {
  const l = listener();
  await flush();
  l.last().say(hello({ entitlements: 1 }));
  l.state.token = 'tok-2';
  await l.advance(30 * 60_000 - 1);
  assert.equal(l.sockets.length, 1, 'control: every ping was answered, so only the half hour ends the socket');
  assert.equal(l.sockets[0]?.sent.length, 59);
  await l.advance(1);
  assert.equal(l.sockets.length, 2);
  assert.equal(l.sockets[0]?.closed, true);
  assert.deepEqual(l.last().protocols, ['tiamat-account-events', 'bearer.tok-2']);
  l.last().say(hello({ entitlements: 1 }));
  assert.deepEqual(l.changes, [null]);
  l.events.stop();
});

test('failed sockets are retried further and further apart, up to a minute, spread by the random share', async () => {
  const l = listener({ random: () => 1 });
  await flush();
  const waits: number[] = [];
  for (let i = 0; i < 9; i++) {
    const before = l.sockets.length;
    l.last().emit('error', {});
    let waited = 0;
    while (l.sockets.length === before) {
      await l.advance(250);
      waited += 250;
      assert.ok(waited <= 120_000, 'a retry comes');
    }
    waits.push(waited);
  }
  // Half again on top of 1 s doubling, capped at a minute before the spread.
  assert.deepEqual(waits, [1500, 3000, 6000, 12_000, 24_000, 48_000, 90_000, 90_000, 90_000]);
  l.last().say(hello());
  l.last().close();
  await l.advance(1500);
  assert.equal(l.sockets.length, 11, 'a socket that answered starts the waits over');
  l.events.stop();
});

test('a newer events format says "update" once and leaves the app polling; a damaged message only reconnects', async () => {
  const l = listener({ pollEveryMs: 60_000 }, () => Response.json({ format: 2, topics: { entitlements: 1 }, more: true }));
  await flush();
  l.last().say({ format: 2, topics: {} });
  assert.equal(l.events.live, false);
  assert.equal(l.errors.length, 1);
  assert.ok(l.errors[0] instanceof SyncError && l.errors[0].code === 'update-needed' && l.errors[0].outdated === 'this-device');
  await l.advance(60_000);
  assert.deepEqual(l.changes.at(-1), null, 'the app still hears "read everything again" on every poll');
  assert.ok(l.sockets.length >= 2);
  l.last().say({ format: 2, topics: {} });
  assert.equal(l.errors.length, 1, 'said once');
  l.events.stop();

  for (const damaged of ['{not json', 'null', '{"topics":{}}', '{"format":0,"topics":{}}', '{"format":1,"topics":{"a":-1}}', '{"format":1,"topics":[]}', '{"format":1,"topic":"a","n":1}']) {
    const d = listener();
    await flush();
    d.last().say(damaged);
    assert.equal(d.last().closed, true, damaged);
    assert.equal(d.events.live, false, damaged);
    assert.deepEqual(d.errors, [], damaged);
    assert.deepEqual(d.changes, [], damaged);
    d.events.stop();
  }
  const e = listener();
  await flush();
  e.last().say(hello());
  e.last().say({ format: 1, topic: 7, n: 1 });
  assert.equal(e.last().closed, true, 'a damaged event after the hello drops the socket too');
  e.events.stop();
});

test('a socket that opens and never says hello is given up on, and polling takes over', async () => {
  const l = listener({ pollEveryMs: 60_000 }, counters({ entitlements: 1 }));
  await flush();
  assert.equal(l.sockets.length, 1);
  await l.advance(9_999);
  assert.equal(l.last().closed, false);
  await l.advance(1);
  assert.equal(l.last().closed, true);
  await l.advance(1000);
  assert.equal(l.sockets.length, 2, 'it tries again');
  l.state.refuse = true;
  await l.advance(60_000);
  assert.deepEqual(l.changes, [null], 'and asks instead meanwhile');
  l.events.stop();

  const prompt = listener();
  await flush();
  prompt.last().say(hello());
  await prompt.advance(15_000);
  assert.equal(prompt.sockets.length, 1, 'a socket that said hello is left alone');
  assert.equal(prompt.events.live, true);
  prompt.events.stop();
});

test('stop closes the socket and every timer, and nothing is reported after it', async () => {
  const l = listener();
  await flush();
  l.last().say(hello());
  assert.ok(l.pending() > 0, 'control: a live listener holds timers');
  l.events.stop();
  assert.equal(l.last().closed, true);
  assert.equal(l.pending(), 0);
  assert.equal(l.events.live, false);
  l.last().say({ format: 1, topic: 'entitlements', n: 1 });
  l.events.refresh();
  await l.advance(60 * 60_000);
  assert.deepEqual(l.changes, [null]);
  assert.equal(l.sockets.length, 1);
  assert.equal(l.pending(), 0);

  const waiting = listener({ pollEveryMs: 60_000 });
  waiting.state.refuse = true;
  await flush();
  await waiting.advance(1000);
  assert.ok(waiting.pending() > 0, 'control: backing off holds a retry and a poll timer');
  waiting.events.stop();
  assert.equal(waiting.pending(), 0);
  await waiting.advance(60 * 60_000);
  assert.deepEqual(waiting.polls, []);

  const early = listener();
  early.events.stop();
  await flush();
  assert.equal(early.sockets.length, 0, 'stopped before the token came back');
  assert.equal(early.pending(), 0);
});

test('what onChange throws goes to onError and does not stop the listening', async () => {
  let fail = true;
  const seen: (readonly string[] | null)[] = [];
  const l = listener({
    onChange: (topics) => {
      seen.push(topics);
      if (fail) throw new Error('app bug');
    },
  });
  await flush();
  l.last().say(hello());
  assert.equal(l.errors.length, 1);
  assert.equal(l.events.live, true);
  fail = false;
  l.last().say({ format: 1, topic: 'credits', n: 1 });
  assert.deepEqual(seen, [null, ['credits']]);
  l.events.stop();
});

test('a poll carries a deadline, so one the server never answers ends', async () => {
  const l = listener({ pollEveryMs: 60_000 }, counters({ entitlements: 1 }));
  l.state.refuse = true;
  await flush();
  await l.advance(60_000);
  assert.equal(l.signals.length, 1);
  assert.ok(l.signals[0] instanceof AbortSignal);
  l.events.stop();
});
