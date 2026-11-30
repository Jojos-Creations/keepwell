/**
 * Pairing with a home computer as a state machine, checked against a model with random sequences of steps
 * (fast-check model-based testing, https://fast-check.dev/docs/advanced/model-based-testing/). Devices and partner
 * computers pair with invites that run out, are used once, and die when the computer restarts or changes its key;
 * devices unpair and are removed; and the relay between them is dishonest: it replays any request it has carried,
 * delivers two at once, garbles bytes, and lets a clock run off. After every step the computer's paired devices are
 * exactly the model's, and no invite has paired twice.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { createHomeHost, type HomeFiles, type HomeHost } from '../src/homeHost.js';
import { readHomeInvite } from '../src/homeHost.js';
import { contentRev } from '../src/homeHost.js';
import { newHomeKeyPair, type HomeKeyPair } from '../src/homeChannel.js';
import { verifyTicket } from '../src/homeTicket.js';
import { SyncError, type SyncKv } from '../src/types.js';
import { sealRequest } from './helpers/kwh2.js';

const MINUTE = 60_000;
const INVITE_MS = 10 * MINUTE;
const SKEW_MS = 5 * MINUTE;

/** A kv that answers a few turns late, as a disk does, so two requests in flight can meet inside one. */
const slowKv = (map = new Map<string, string>()): SyncKv & { map: Map<string, string> } => {
  const later = async () => {
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
  };
  return {
    map,
    get: async (k) => {
      await later();
      return map.get(k);
    },
    set: async (k, v) => {
      await later();
      map.set(k, v);
    },
  };
};

function memoryFiles(): HomeFiles {
  const held = new Map<string, { bytes: Uint8Array; rev: string; modifiedAt: number }>();
  return {
    list: async () => [...held].map(([name, f]) => ({ name, rev: f.rev, modifiedAt: f.modifiedAt })),
    read: async (name) => {
      const f = held.get(name);
      return f ? { name, ...f } : null;
    },
    readRange: async (name, start, end) => held.get(name)?.bytes.slice(start, end) ?? null,
    async write(name, bytes, ifRev, modifiedAt) {
      if ((held.get(name)?.rev ?? null) !== ifRev) throw new SyncError('conflict', `${name} changed`);
      const rev = await contentRev(bytes, modifiedAt);
      held.set(name, { bytes, rev, modifiedAt });
      return rev;
    },
    remove: async (name) => void held.delete(name),
  };
}

const b64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

type Kind = 'device' | 'private' | 'partner';

interface ModelInvite {
  readonly secret: string;
  /** The computer key the invite names, which a pairing request is sealed to. */
  readonly home: string;
  readonly until: number;
  readonly kind: Kind;
  used: boolean;
  /** Dropped by a restart or a change of key. */
  dead: boolean;
  /** Dropped by a change of key in particular, which a request sealed to the new key must not get around. */
  rekeyed?: boolean;
}

interface Model {
  t: number;
  invites: ModelInvite[];
  /** Paired devices by index, with how they paired. */
  paired: Map<number, Kind>;
  removed: Set<number>;
  /** The computer's current key, which changes when a partner is removed. */
  key: string;
  /** Requests the relay has carried and may send again. */
  carried: Uint8Array[];
  /** How many times each invite has paired something, by secret. */
  pairings: Map<string, number>;
}

interface Real {
  host: HomeHost;
  readonly kv: SyncKv;
  readonly files: HomeFiles;
  readonly clock: { t: number };
  readonly devices: (HomeKeyPair & { id: string })[];
}

const hostOf = (r: Omit<Real, 'host'>): HomeHost => createHomeHost({ files: r.files, kv: r.kv, now: () => r.clock.t });

type Answer = { ok?: boolean; error?: { code?: string }; ticket?: string; identity?: unknown } | null;

/** Sends `body` from device `d` sealed to `home`, through the relay, which keeps a copy. */
async function send(m: Model, r: Real, d: number, home: string, body: unknown, sentAt = r.clock.t): Promise<Answer> {
  const device = r.devices[d] as HomeKeyPair;
  const request = await sealRequest(device, b64(home), new TextEncoder().encode(JSON.stringify(body)), sentAt);
  m.carried.push(request.bytes);
  const answer = await r.host.handle(request.bytes);
  return answer === null ? null : (JSON.parse(new TextDecoder().decode(await request.open(answer))) as Answer);
}

const outcome = (a: Answer): string => (a === null ? 'dropped' : a.ok ? 'ok' : (a.error?.code ?? 'no code'));

/** What pairing with `invite` should answer now. */
function expectPair(m: Model, d: number, invite: ModelInvite | null, skewed: boolean, toCurrent = false): string {
  if (skewed) return 'http';
  if (invite === null) return 'expired';
  if (invite.home !== m.key && !toCurrent) return 'expired';
  if (invite.used || invite.dead || invite.until < m.t) return 'expired';
  if (m.removed.has(d)) return 'signed-out';
  return 'ok';
}

async function paired(m: Model, r: Real, d: number, invite: ModelInvite, a: Answer) {
  invite.used = true;
  m.pairings.set(invite.secret, (m.pairings.get(invite.secret) ?? 0) + 1);
  m.paired.set(d, invite.kind);
  const id = (r.devices[d] as { id: string }).id;
  // The relay ticket the answer carries admits this device and no other.
  assert.equal(a?.ticket?.split('.')[0], id);
  assert.ok(await verifyTicket(await r.host.gate(), a?.ticket ?? '', r.clock.t));
  // Only a partner computer is handed the computer's own key.
  assert.equal(a?.identity !== undefined, invite.kind === 'partner', 'the key goes to a partner and to nothing else');
}

/** A removal of a partner changes the computer's key, after which no invite made before it pairs. */
async function afterRemoval(m: Model, r: Real, d: number) {
  const was = m.paired.get(d);
  m.paired.delete(d);
  m.removed.add(d);
  if (was === 'partner') {
    for (const i of m.invites) {
      i.rekeyed ||= !i.dead;
      i.dead = true;
    }
    m.key = await r.host.publicKey();
    assert.notEqual(m.key, m.invites[0]?.home ?? '', 'removing a partner changes the key');
  }
}

async function checkAll(m: Model, r: Real) {
  const devices = await r.host.devices();
  const want = [...m.paired].map(([d, kind]) => `${r.devices[d]?.id}:${kind}`).sort();
  const got = devices.map((d) => `${d.id}:${d.partner ? 'partner' : d.private ? 'private' : 'device'}`).sort();
  assert.deepEqual(got, want, 'the computer trusts exactly the devices the model paired');
  for (const d of m.removed) assert.ok(!devices.some((x) => x.id === r.devices[d]?.id), 'a removed device is never trusted again');
  for (const [secret, n] of m.pairings) assert.ok(n <= 1, `invite ${secret} paired ${n} devices`);
  assert.equal(await r.host.publicKey(), m.key);
}

type Command = fc.AsyncCommand<Model, Real, false>;

class Invite implements Command {
  constructor(readonly kind: Kind) {}
  check = () => true;
  async run(m: Model, r: Real) {
    const read = readHomeInvite(await r.host.invite({ urls: [], private: this.kind === 'private', partner: this.kind === 'partner' }));
    m.invites.push({ secret: read.secret, home: read.home, until: m.t + INVITE_MS, kind: this.kind, used: false, dead: false });
    await checkAll(m, r);
  }
  toString = () => `invite(${this.kind})`;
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

/**
 * A device pairs with invite `which`, or with a secret no invite has; `skew` is how far its clock is off. With
 * `toCurrent` the request is sealed to the computer's current key rather than the one the invite names, as one that
 * learned the new key after a change would send it.
 */
class Pair implements Command {
  constructor(
    readonly d: number,
    readonly which: number | null,
    readonly skew: number,
    readonly toCurrent: boolean,
  ) {}
  check = () => true;
  async run(m: Model, r: Real) {
    const invite = this.which === null || m.invites.length === 0 ? null : (m.invites.at(this.which % m.invites.length) as ModelInvite);
    const skewed = Math.abs(this.skew) > SKEW_MS;
    const expected = expectPair(m, this.d, invite, skewed, this.toCurrent);
    const a = await send(m, r, this.d, this.toCurrent ? m.key : (invite?.home ?? m.key), { op: 'pair', secret: invite?.secret ?? 'AAAAAAAAAAA', deviceName: `d${this.d}` }, m.t + this.skew);
    const got = outcome(a);
    assert.equal(got, expected);
    if (got === 'ok' && invite) await paired(m, r, this.d, invite, a);
    await checkAll(m, r);
  }
  toString = () => `pair(d${this.d}, ${this.which}, ${this.skew}${this.toCurrent ? ', to current key' : ''})`;
}

/** A device holding an invite made before the key changed seals its request to the new key. */
class PairAcrossRekey implements Command {
  constructor(readonly d: number) {}
  check = (m: Readonly<Model>) => m.invites.some((i) => i.rekeyed && !i.used && i.until >= m.t);
  async run(m: Model, r: Real) {
    const index = m.invites.findIndex((i) => i.rekeyed && !i.used && i.until >= m.t);
    await new Pair(this.d, index, 0, true).run(m, r);
  }
  toString = () => `pairAcrossRekey(d${this.d})`;
}

/** Two devices send the same invite's secret at once: the relay delivers both before either is answered. */
class PairRace implements Command {
  constructor(
    readonly d1: number,
    readonly d2: number,
    readonly which: number,
  ) {}
  check = (m: Readonly<Model>) => m.invites.length > 0;
  async run(m: Model, r: Real) {
    const invite = m.invites.at(this.which % m.invites.length) as ModelInvite;
    const expected = [expectPair(m, this.d1, invite, false), expectPair(m, this.d2, invite, false)];
    const body = (d: number) => ({ op: 'pair', secret: invite.secret, deviceName: `d${d}` });
    const answers = await Promise.all([send(m, r, this.d1, invite.home, body(this.d1)), send(m, r, this.d2, invite.home, body(this.d2))]);
    const got = answers.map(outcome);
    const oks = got.filter((g) => g === 'ok').length;
    assert.ok(oks <= 1, `one invite paired ${oks} requests at once: ${got.join(', ')}`);
    // Each refusal is one the model expects of that device alone, or the invite being used by the other.
    for (const [i, g] of got.entries()) if (g !== 'ok') assert.ok(g === expected[i] || g === 'expired', `${g} for ${expected[i]}`);
    if (expected.includes('ok')) assert.equal(oks, 1, 'a valid invite still pairs one of the two');
    for (const [i, g] of got.entries()) if (g === 'ok') await paired(m, r, i === 0 ? this.d1 : this.d2, invite, answers[i] ?? null);
    await checkAll(m, r);
  }
  toString = () => `race(d${this.d1}, d${this.d2}, ${this.which})`;
}

/** The relay sends a request it carried earlier again, as it was or with one byte changed. */
class Replay implements Command {
  constructor(
    readonly which: number,
    readonly garble: boolean,
  ) {}
  check = (m: Readonly<Model>) => m.carried.length > 0;
  async run(m: Model, r: Real) {
    const bytes = (m.carried[this.which % m.carried.length] as Uint8Array).slice();
    if (this.garble) bytes[bytes.length - 1 - (this.which % 16)]! ^= 1;
    const answer = await r.host.handle(bytes);
    // An answer to a replay can only be a refusal: it is sealed to the device, so the relay learns nothing either way.
    if (this.garble) assert.equal(answer, null, 'a garbled request is dropped unanswered');
    await checkAll(m, r);
  }
  toString = () => `replay(${this.which}, ${this.garble})`;
}

class List implements Command {
  constructor(readonly d: number) {}
  check = () => true;
  async run(m: Model, r: Real) {
    const a = await send(m, r, this.d, m.key, { op: 'list' });
    assert.equal(outcome(a), m.paired.has(this.d) ? 'ok' : 'signed-out', 'only a paired device is served');
    await checkAll(m, r);
  }
  toString = () => `list(d${this.d})`;
}

/** A device signs out. Only one holding a pairing does, so a recorded unpair can only name a device already removed. */
class Unpair implements Command {
  constructor(readonly d: number) {}
  check = (m: Readonly<Model>) => m.paired.has(this.d);
  async run(m: Model, r: Real) {
    const a = await send(m, r, this.d, m.key, { op: 'unpair' });
    assert.equal(outcome(a), 'ok');
    await afterRemoval(m, r, this.d);
    await checkAll(m, r);
  }
  toString = () => `unpair(d${this.d})`;
}

/** The computer removes a device: mostly a paired one, sometimes an id it never paired, which is then barred too. */
class Remove implements Command {
  constructor(
    readonly d: number,
    readonly any: boolean,
  ) {}
  check = (m: Readonly<Model>) => this.any || m.paired.has(this.d);
  async run(m: Model, r: Real) {
    await r.host.removeDevice((r.devices[this.d] as { id: string }).id);
    await afterRemoval(m, r, this.d);
    await checkAll(m, r);
  }
  toString = () => `remove(d${this.d}${this.any ? ', any' : ''})`;
}

/** The computer restarts: paired devices are kept, invites are not, and nothing it heard before counts again. */
class Restart implements Command {
  check = () => true;
  async run(m: Model, r: Real) {
    r.host = hostOf(r);
    for (const i of m.invites) i.dead = true;
    await checkAll(m, r);
  }
  toString = () => 'restart';
}

const DEVICES = 4;
const device = fc.nat({ max: DEVICES - 1 });
/** Mostly the newest invite, which is the one a person scans; sometimes an older one, or a secret no invite has. */
const inviteArb = fc.oneof({ weight: 5, arbitrary: fc.constant(-1) }, { weight: 2, arbitrary: fc.nat({ max: 7 }) }, fc.constant(null));
const inviteKind = fc.constantFrom<Kind>('device', 'private', 'partner', 'partner');
const commands = [
  inviteKind.map((k) => new Invite(k)),
  inviteKind.map((k) => new Invite(k)),
  fc.integer({ min: MINUTE / 2, max: 7 * MINUTE }).map((ms) => new Advance(ms)),
  fc
    .tuple(device, inviteArb, fc.oneof({ weight: 6, arbitrary: fc.constant(0) }, fc.integer({ min: -9 * MINUTE, max: 9 * MINUTE })), fc.boolean())
    .map(([d, which, skew, toCurrent]) => new Pair(d, which, skew, toCurrent)),
  fc.tuple(device, device, inviteArb).map(([a, b, which]) => new PairRace(a, b, which ?? 0)),
  fc.tuple(fc.nat({ max: 63 }), fc.boolean()).map(([which, garble]) => new Replay(which, garble)),
  device.map((d) => new PairAcrossRekey(d)),
  device.map((d) => new List(d)),
  device.map((d) => new Unpair(d)),
  device.map((d) => new Remove(d, false)),
  device.map((d) => new Remove(d, false)),
  fc.tuple(device, fc.boolean()).map(([d, any]) => new Remove(d, any)),
  fc.constant(new Restart()),
];

test('home pairing: invites pair once and in time, removal is final, and a dishonest relay changes nothing', async () => {
  await fc.assert(
    fc.asyncProperty(fc.commands(commands, { maxCommands: 40, size: 'large' }), async (cmds) => {
      const clock = { t: 1_767_225_600_000 };
      const devices = await Promise.all(
        Array.from({ length: DEVICES }, async () => {
          const pair = await newHomeKeyPair();
          return { ...pair, id: hex(pair.publicKey) };
        }),
      );
      const base = { kv: slowKv(), files: memoryFiles(), clock, devices };
      const real: Real = { ...base, host: hostOf(base) };
      const key = await real.host.publicKey();
      await fc.asyncModelRun(() => ({ model: { t: clock.t, invites: [], paired: new Map<number, Kind>(), removed: new Set<number>(), key, carried: [], pairings: new Map<string, number>() }, real }), cmds);
    }),
    { numRuns: 80, seed: 20261126 },
  );
});
