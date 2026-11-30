/**
 * Handoff between three paired devices as a state machine, checked against a model with random sequences of steps
 * (fast-check model-based testing, https://fast-check.dev/docs/advanced/model-based-testing/): items sent, handled,
 * run out and pruned, and states published, while whoever holds the folder moves an item into another device's folder
 * or another inbox, garbles one, or puts back one that was handled. After every step each inbox holds exactly the
 * items sent to that device that are still in the folder as written, not handled and not run out, each from the
 * device that sent it, and each device's states are the other devices' latest.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { createSync, handoff, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { Sync, SyncHandoff, SyncKv } from '../src/index.js';

const HOUR = 3_600_000;
const MAX_AGE = 24 * HOUR;
const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
type Provider = ReturnType<typeof memorySyncProvider>;
const str = (b: Uint8Array) => new TextDecoder().decode(b);

interface Item {
  readonly from: number;
  readonly to: number;
  readonly payload: string;
  readonly at: number;
  /** Where the folder holds it, and the bytes it was written with, which the folder holder keeps. */
  readonly path: string;
  readonly bytes: Uint8Array;
  /** In the folder as written: not handled, pruned or garbled since, or put back after. */
  present: boolean;
  /** Its target marked it done, which it remembers whatever the folder holds. */
  handled: boolean;
}

interface Model {
  t: number;
  items: Item[];
  /** Each device's latest published state, or null after clearing. */
  states: ({ payload: string; at: number } | null)[];
  next: number;
}

interface Real {
  readonly provider: Provider;
  readonly clock: { t: number };
  readonly ids: string[];
  readonly handoffs: SyncHandoff[];
  readonly errors: unknown[];
}

const DEVICES = 3;
const fresh = (m: Model, at: number) => at >= m.t - MAX_AGE;

type Command = fc.AsyncCommand<Model, Real, false>;

class Send implements Command {
  constructor(
    readonly from: number,
    readonly to: number,
  ) {}
  check = () => true;
  async run(m: Model, r: Real) {
    const payload = `item ${m.next++} from ${this.from}`;
    const before = new Set(r.provider.files.keys());
    await r.handoffs[this.from]!.send(r.ids[this.to]!, new TextEncoder().encode(payload));
    const [path] = [...r.provider.files.keys()].filter((n) => !before.has(n));
    assert.ok(path, 'a sent item is one new file');
    m.items.push({ from: this.from, to: this.to, payload, at: m.t, path, bytes: r.provider.files.get(path)!.bytes.slice(), present: true, handled: false });
    await checkAll(m, r);
  }
  toString = () => `send(${this.from} -> ${this.to})`;
}

/** Device `d` handles the `k`-th item its inbox shows. */
class Done implements Command {
  constructor(
    readonly d: number,
    readonly k: number,
  ) {}
  check = () => true;
  async run(m: Model, r: Real) {
    const inbox = await r.handoffs[this.d]!.inbox();
    const item = inbox[this.k % Math.max(1, inbox.length)];
    if (item) {
      await r.handoffs[this.d]!.done([item]);
      const handled = m.items.find((i) => i.payload === str(item.item));
      assert.ok(handled);
      handled.present = false;
      handled.handled = true;
    }
    await checkAll(m, r);
  }
  toString = () => `done(${this.d}, ${this.k})`;
}

class Publish implements Command {
  constructor(readonly d: number) {}
  check = () => true;
  async run(m: Model, r: Real) {
    const payload = `state ${m.next++} of ${this.d}`;
    await r.handoffs[this.d]!.publish(new TextEncoder().encode(payload));
    m.states[this.d] = { payload, at: m.t };
    await checkAll(m, r);
  }
  toString = () => `publish(${this.d})`;
}

class Clear implements Command {
  constructor(readonly d: number) {}
  check = () => true;
  async run(m: Model, r: Real) {
    await r.handoffs[this.d]!.clear();
    m.states[this.d] = null;
    await checkAll(m, r);
  }
  toString = () => `clear(${this.d})`;
}

class Advance implements Command {
  constructor(readonly ms: number) {}
  check = () => true;
  async run(m: Model, r: Real) {
    m.t += this.ms;
    r.clock.t = m.t;
    await checkAll(m, r);
  }
  toString = () => `advance(${this.ms})`;
}

class Prune implements Command {
  check = () => true;
  async run(m: Model, r: Real) {
    await r.handoffs[0]!.prune();
    for (const i of m.items) if (!fresh(m, i.at)) i.present = false;
    await checkAll(m, r);
  }
  toString = () => 'prune';
}

/** What whoever holds the folder does to one item it has seen. */
type Attack = 'other-device' | 'other-inbox' | 'garble' | 'put-back';

class Folder implements Command {
  constructor(
    readonly attack: Attack,
    readonly which: number,
    readonly target: number,
  ) {}
  check = (m: Readonly<Model>) => m.items.length > 0;
  async run(m: Model, r: Real) {
    const item = m.items[this.which % m.items.length] as Item;
    const parts = item.path.split('/');
    const write = (path: string, bytes: Uint8Array) => r.provider.write('t', path, new Uint8Array(bytes), r.provider.files.get(path)?.rev ?? null, item.at);
    switch (this.attack) {
      case 'other-device': {
        // The same sealed bytes in another sender's folder: an item that claims to come from someone else.
        const other = r.ids[this.target % DEVICES]!.toLowerCase();
        if (other === parts[2]) break;
        await write([...parts.slice(0, 2), other, ...parts.slice(3)].join('/'), item.bytes);
        break;
      }
      case 'other-inbox': {
        const elsewhere = m.items.find((i) => i.to !== item.to);
        if (!elsewhere) break;
        await write([...parts.slice(0, 1), elsewhere.path.split('/')[1], ...parts.slice(2)].join('/'), item.bytes);
        break;
      }
      case 'garble': {
        const bytes = item.bytes.slice();
        bytes[bytes.length - 1]! ^= 1;
        await write(item.path, bytes);
        item.present = false;
        break;
      }
      case 'put-back':
        // The target remembers what it handled until it runs out, so a handled item put back stays out of its inbox;
        // a garbled or pruned one put back shows again as what it was, from the device that sent it.
        await write(item.path, item.bytes);
        item.present = true;
        break;
    }
    await checkAll(m, r);
  }
  toString = () => `folder(${this.attack}, ${this.which}, ${this.target})`;
}

async function checkAll(m: Model, r: Real) {
  for (let d = 0; d < DEVICES; d++) {
    const want = m.items
      .filter((i) => i.to === d && i.present && !i.handled && fresh(m, i.at))
      .sort((a, b) => a.at - b.at)
      .map((i) => `${r.ids[i.from]}: ${i.payload}`);
    const inbox = await r.handoffs[d]!.inbox();
    const got = inbox.map((i) => `${r.ids.find((id) => id.toLowerCase() === i.from)}: ${str(i.item)}`);
    assert.deepEqual([...got].sort(), [...want].sort(), `inbox of ${d}`);
    for (let k = 1; k < inbox.length; k++) assert.ok(inbox[k - 1]!.at <= inbox[k]!.at, 'oldest first');
    const states = (await r.handoffs[d]!.states()).map((s) => `${r.ids.find((id) => id.toLowerCase() === s.deviceId)}: ${str(s.state)}`).sort();
    const wantStates = m.states.flatMap((s, e) => (e !== d && s && fresh(m, s.at) ? [`${r.ids[e]}: ${s.payload}`] : [])).sort();
    assert.deepEqual(states, wantStates, `states seen by ${d}`);
  }
}

async function device(provider: Provider, clock: { t: number }): Promise<Sync> {
  const sync = createSync({ provider, kv: memoryKv(), keyStore: memoryKeyStore(), redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => clock.t });
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}

const d = fc.nat({ max: DEVICES - 1 });
const commands = [
  fc.tuple(d, d).map(([from, to]) => new Send(from, to)),
  fc.tuple(d, d).map(([from, to]) => new Send(from, to)),
  fc.tuple(d, fc.nat({ max: 5 })).map(([dev, k]) => new Done(dev, k)),
  d.map((dev) => new Publish(dev)),
  d.map((dev) => new Clear(dev)),
  fc.integer({ min: HOUR, max: 20 * HOUR }).map((ms) => new Advance(ms)),
  fc.constant(new Prune()),
  fc.tuple(fc.constantFrom<Attack>('other-device', 'other-inbox', 'garble', 'put-back'), fc.nat({ max: 15 }), d).map(([a, w, t]) => new Folder(a, w, t)),
  // Again on its own, so a replay of a handled item turns up in most runs rather than in few.
  fc.tuple(fc.nat({ max: 15 }), d).map(([w, t]) => new Folder('put-back', w, t)),
  fc.tuple(d, fc.nat({ max: 5 })).map(([dev, k]) => new Done(dev, k)),
];

test('handoff: an inbox holds exactly what was sent to it, from its real sender, whatever the folder holder moves', async () => {
  const provider = memorySyncProvider();
  const clock = { t: 1_767_225_600_000 };
  // Pairing is the slow part and nothing here changes it, so the three devices are paired once.
  const syncs = [await device(provider, clock), await device(provider, clock), await device(provider, clock)];
  await syncs[0]!.setUpAccountKey('Mac');
  for (const s of syncs.slice(1)) {
    const { code } = await s.requestPairing('Device');
    await syncs[0]!.approvePairing(code);
    assert.equal(await s.checkPairing(), 'paired');
  }
  const ids = await Promise.all(syncs.map((s) => s.deviceId()));
  let run = 0;
  await fc.assert(
    fc.asyncProperty(fc.commands(commands, { maxCommands: 30, size: 'large' }), async (cmds) => {
      // Each run under a name of its own, so nothing one run left in the folder reaches the next.
      const name = `run-${run++}`;
      const errors: unknown[] = [];
      const handoffs = syncs.map((s) => handoff(s, { name, maxAgeMs: MAX_AGE, now: () => clock.t, onError: (e) => errors.push(e) }));
      const real: Real = { provider, clock, ids, handoffs, errors };
      await fc.asyncModelRun(() => ({ model: { t: clock.t, items: [], states: syncs.map(() => null), next: 0 }, real }), cmds);
    }),
    { numRuns: 30, seed: 20261126 },
  );
});
