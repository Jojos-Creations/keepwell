/**
 * Pairing a device into the account as a state machine, checked against a model with random sequences of steps
 * (fast-check model-based testing, https://fast-check.dev/docs/advanced/model-based-testing/). New devices request
 * with a code or with an invite, ask again, restart and run out of time; the paired device approves current, earlier
 * and made-up codes; and whoever holds the folder swaps request keys, restores requests it saw earlier, deletes files
 * and plants forged or copied grants. After every step a device holds the account key exactly when the model says a
 * request it is still waiting on was approved under its own code, and an invite has let in at most one device.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import { SyncError, createSync, memoryKeyStore, memorySyncProvider } from '../src/index.js';
import type { Sync, SyncKv } from '../src/index.js';
import { fromBase32, sealGrant } from '../src/account.js';

const MINUTE = 60_000;
const PAIRING_MS = 10 * MINUTE;

const memoryKv = (): SyncKv => {
  const map = new Map<string, string>();
  return { get: async (k) => map.get(k), set: async (k, v) => void map.set(k, v) };
};
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
type Provider = ReturnType<typeof memorySyncProvider>;

/** A request as written into a slot: by whom, for which of its requests, and when. */
interface Written {
  readonly req: number;
  readonly owner: number;
  readonly createdAt: number;
  readonly bytes: Uint8Array;
}
type ReqFile = { readonly kind: 'genuine'; readonly w: Written } | { readonly kind: 'tampered' };
type GrantFile = { readonly kind: 'genuine'; readonly req: number } | { readonly kind: 'forged' };

interface Slot {
  req: ReqFile | null;
  grant: GrantFile | null;
  /** Every genuine request written here, which the folder holder may put back. */
  readonly seen: Written[];
}

interface Pending {
  readonly req: number;
  readonly slot: string;
  readonly expiresAt: number;
  /** The code the approving device types, for a request made without an invite. */
  readonly code: string | null;
}

interface Invite {
  readonly code: string;
  readonly slot: string | null;
  readonly expiresAt: number;
}

interface Model {
  t: number;
  pending: (Pending | null)[];
  paired: boolean[];
  /** Codes each device showed, current and replaced. */
  codes: string[][];
  /** The invite open on the paired device, or null; and every invite code made, for requests made with an old one. */
  invite: Invite | null;
  invites: Invite[];
  inviteSlots: Map<string, string>;
  slots: Map<string, Slot>;
  nextReq: number;
  /** How many devices each invite let in, by its code. */
  admitted: Map<string, number>;
}

interface Real {
  readonly provider: Provider;
  readonly clock: { t: number };
  readonly approver: Sync;
  readonly accountKey: Uint8Array;
  readonly devices: { sync: Sync; readonly kv: SyncKv; readonly keyStore: ReturnType<typeof memoryKeyStore> }[];
}

const syncOf = (r: { provider: Provider; clock: { t: number } }, kv: SyncKv, keyStore: ReturnType<typeof memoryKeyStore>) =>
  createSync({ provider: r.provider, kv, keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => r.clock.t });

async function signedIn(sync: Sync): Promise<Sync> {
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  return sync;
}

const codeOf = (e: unknown) => (e instanceof SyncError ? e.code : `not a SyncError: ${String(e)}`);
const settle = <T>(p: Promise<T>) =>
  p.then(
    (value) => ({ ok: true as const, value }),
    (e: unknown) => ({ ok: false as const, code: codeOf(e) }),
  );
const pairingFiles = (p: Provider) => [...p.files.keys()].filter((n) => n.startsWith('pairing/') && n.endsWith('.req'));
const slotOf = (m: Model, name: string): Slot => {
  let s = m.slots.get(name);
  if (!s) m.slots.set(name, (s = { req: null, grant: null, seen: [] }));
  return s;
};
const json = (p: Provider, name: string) => JSON.parse(Buffer.from(p.files.get(name)?.bytes ?? new Uint8Array()).toString()) as Record<string, unknown>;
const put = (p: Provider, name: string, bytes: Uint8Array) => p.write('t', name, new Uint8Array(bytes), p.files.get(name)?.rev ?? null, 1);
const text = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

type Command = fc.AsyncCommand<Model, Real, false>;

/** Device `d` asks to pair: with a code of its own, or with the newest or an older invite code. */
class Request implements Command {
  constructor(
    readonly d: number,
    readonly invite: number | null,
  ) {}
  check = (m: Readonly<Model>) => !m.paired[this.d] && (this.invite === null || m.invites.length > 0);
  async run(m: Model, r: Real) {
    const dev = r.devices[this.d]!;
    const invite = this.invite === null ? null : (m.invites.at(this.invite % m.invites.length) as Invite);
    // Asking again forgets the request waiting before, and takes its file out of the folder.
    const old = m.pending[this.d];
    if (old) slotOf(m, old.slot).req = null;
    m.pending[this.d] = null;
    const known = invite ? m.inviteSlots.get(invite.code) : undefined;
    const before = new Set(pairingFiles(r.provider));
    const expectConflict = known !== undefined && slotOf(m, known).req !== null && slotOf(m, known).grant !== null;
    const got = await settle(dev.sync.requestPairing(`B${this.d}`, invite ? { invite: invite.code } : undefined));
    assert.equal(got.ok ? 'ok' : got.code, expectConflict ? 'conflict' : 'ok', 'a request is refused only where a grant shows the invite was used');
    if (got.ok) {
      const made = pairingFiles(r.provider).filter((n) => !before.has(n));
      const name = known !== undefined ? `pairing/${known}.req` : made[0];
      assert.ok(name && made.length <= 1);
      const slot = name.slice('pairing/'.length, -'.req'.length);
      if (invite) {
        assert.match(slot, /^invite-/);
        m.inviteSlots.set(invite.code, slot);
      } else assert.equal(slot, Buffer.from(fromBase32(got.value.code, 24)?.slice(0, 8) ?? []).toString('hex'));
      const w: Written = { req: m.nextReq++, owner: this.d, createdAt: m.t, bytes: r.provider.files.get(name)?.bytes.slice() ?? new Uint8Array() };
      const s = slotOf(m, slot);
      s.req = { kind: 'genuine', w };
      s.seen.push(w);
      m.pending[this.d] = { req: w.req, slot, expiresAt: m.t + PAIRING_MS, code: invite ? null : got.value.code };
      assert.equal(got.value.expiresAt, m.t + PAIRING_MS);
      if (!invite) m.codes[this.d]?.push(got.value.code);
    }
    await checkAll(m, r);
  }
  toString = () => `request(B${this.d}, ${this.invite})`;
}

/** The paired device approves a code: the one device `d` shows now, one it showed before, or one never shown. */
class Approve implements Command {
  constructor(
    readonly d: number,
    readonly which: 'current' | 'earlier' | 'unknown' | 'garbage',
  ) {}
  check = () => true;
  async run(m: Model, r: Real) {
    const codes = m.codes[this.d] ?? [];
    let code: string;
    if (this.which === 'garbage') code = 'not a code';
    else if (this.which === 'unknown') code = '0'.repeat(39);
    else if (this.which === 'current') code = m.pending[this.d]?.code ?? codes.at(-1) ?? '0'.repeat(39);
    else code = codes[0] ?? '0'.repeat(39);
    let expected: string;
    let granted: Written | null = null;
    if (this.which === 'garbage') expected = 'wrong-code';
    else {
      const slot = this.which === 'unknown' ? undefined : m.slots.get(Buffer.from(fromBase32(code, 24)?.slice(0, 8) ?? []).toString('hex'));
      const file = slot?.req ?? null;
      if (file === null) expected = 'expired';
      else if (file.kind === 'tampered') expected = 'wrong-code';
      else if (Math.abs(m.t - file.w.createdAt) > PAIRING_MS) expected = 'expired';
      else {
        expected = `B${file.w.owner}`;
        granted = file.w;
        (slot as Slot).grant = { kind: 'genuine', req: file.w.req };
      }
    }
    const got = await settle(r.approver.approvePairing(code));
    assert.equal(got.ok ? got.value.deviceName : got.code, expected, `approving ${this.which} code of B${this.d}`);
    if (granted) assert.ok(m.t - granted.createdAt <= PAIRING_MS, 'a request more than ten minutes old is never granted');
    await checkAll(m, r);
  }
  toString = () => `approve(B${this.d}, ${this.which})`;
}

class StartInvite implements Command {
  check = () => true;
  async run(m: Model, r: Real) {
    const invite = await r.approver.startInvite('ABCDEFGHJK');
    assert.equal(invite.expiresAt, m.t + PAIRING_MS);
    m.invite = { code: invite.code, slot: null, expiresAt: invite.expiresAt };
    m.invites.push(m.invite);
    await checkAll(m, r);
  }
  toString = () => 'startInvite';
}

class CheckInvite implements Command {
  check = () => true;
  async run(m: Model, r: Real) {
    const inv = m.invite;
    let expected: string;
    if (!inv) expected = 'expired';
    else if (m.t > inv.expiresAt) {
      expected = 'expired';
      m.invite = null;
    } else {
      const name = m.inviteSlots.get(inv.code);
      const slot = name === undefined ? undefined : m.slots.get(name);
      const file = slot?.req ?? null;
      if (file === null) expected = 'waiting';
      else if (file.kind === 'tampered') expected = 'wrong-code';
      else if (Math.abs(m.t - file.w.createdAt) > PAIRING_MS) expected = 'expired';
      else {
        expected = `B${file.w.owner}`;
        (slot as Slot).grant = { kind: 'genuine', req: file.w.req };
        m.invite = null;
        m.admitted.set(inv.code, (m.admitted.get(inv.code) ?? 0) + 1);
      }
    }
    const got = await settle(r.approver.checkInvite());
    assert.equal(got.ok ? (got.value === 'waiting' ? 'waiting' : got.value.deviceName) : got.code, expected);
    await checkAll(m, r);
  }
  toString = () => 'checkInvite';
}

/** Device `d` checks whether it was approved. */
class Check implements Command {
  constructor(readonly d: number) {}
  check = () => true;
  async run(m: Model, r: Real) {
    const p = m.pending[this.d] ?? null;
    let expected: string;
    if (!p) expected = 'expired';
    else {
      const slot = slotOf(m, p.slot);
      if (slot.grant === null) {
        if (m.t <= p.expiresAt) expected = 'waiting';
        else {
          expected = 'expired';
          m.pending[this.d] = null;
          slot.req = null;
        }
      } else if (slot.grant.kind === 'forged' || slot.grant.req !== p.req) expected = 'wrong-code';
      else {
        expected = 'paired';
        m.pending[this.d] = null;
        m.paired[this.d] = true;
        slot.grant = null;
        slot.req = null;
      }
    }
    const got = await settle(r.devices[this.d]!.sync.checkPairing());
    assert.equal(got.ok ? got.value : got.code, expected, `B${this.d} checks`);
    await checkAll(m, r);
  }
  toString = () => `check(B${this.d})`;
}

/** The new device's app restarts: the request it waited on was in memory only. */
class Restart implements Command {
  constructor(readonly d: number) {}
  check = () => true;
  async run(m: Model, r: Real) {
    const dev = r.devices[this.d]!;
    dev.sync = syncOf(r, dev.kv, dev.keyStore);
    m.pending[this.d] = null;
    await checkAll(m, r);
  }
  toString = () => `restart(B${this.d})`;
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

/** What whoever holds the folder does to one slot it has seen. */
type Attack = 'swap-key' | 'own-request' | 'copy-request' | 'restore-request' | 'delete-request' | 'forge-grant' | 'copy-grant' | 'delete-grant';

class Folder implements Command {
  constructor(
    readonly attack: Attack,
    readonly at: number,
    readonly from: number,
  ) {}
  check = (m: Readonly<Model>) => m.slots.size > 0;
  async run(m: Model, r: Real) {
    const names = [...m.slots.keys()];
    const name = names.at(this.at % names.length) as string;
    const slot = m.slots.get(name) as Slot;
    const other = names[this.from % names.length] as string;
    const reqPath = `pairing/${name}.req`;
    const grantPath = `pairing/${name}.grant`;
    switch (this.attack) {
      case 'swap-key': {
        if (!r.provider.files.has(reqPath)) break;
        const attacker = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
        const pub = Buffer.from(await crypto.subtle.exportKey('raw', attacker.publicKey)).toString('base64url');
        await put(r.provider, reqPath, text({ ...json(r.provider, reqPath), devicePub: pub }));
        slot.req = { kind: 'tampered' };
        break;
      }
      case 'own-request': {
        // A request of the folder holder's own, consistent in itself, but made without the code's secret.
        if (!r.provider.files.has(reqPath) && slot.seen.length === 0) break;
        const attacker = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
        const pub = new Uint8Array(await crypto.subtle.exportKey('raw', attacker.publicKey));
        const requestId = Buffer.from(new Uint8Array(await crypto.subtle.digest('SHA-256', pub)).slice(0, 8)).toString('hex');
        await put(r.provider, reqPath, text({ format: 2, requestId, devicePub: Buffer.from(pub).toString('base64url'), deviceName: 'Intruder', createdAt: m.t, mac: Buffer.from(new Uint8Array(32)).toString('base64url') }));
        slot.req = { kind: 'tampered' };
        break;
      }
      case 'copy-request': {
        const source = r.provider.files.get(`pairing/${other}.req`);
        if (!source || other === name) break;
        await put(r.provider, reqPath, source.bytes);
        slot.req = { kind: 'tampered' };
        break;
      }
      case 'restore-request': {
        const w = slot.seen[this.from % Math.max(1, slot.seen.length)];
        if (!w) break;
        await put(r.provider, reqPath, w.bytes);
        slot.req = { kind: 'genuine', w };
        break;
      }
      case 'delete-request':
        await r.provider.remove('t', reqPath);
        slot.req = null;
        break;
      case 'forge-grant': {
        // The attacker seals a key of its own to the device key the request names, without the code's secret.
        const devicePub = slot.seen.at(-1) ? (JSON.parse(Buffer.from(slot.seen.at(-1)?.bytes ?? []).toString()) as { devicePub: string }).devicePub : null;
        const eph = (await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair;
        const forged = devicePub
          ? await sealGrant(crypto.getRandomValues(new Uint8Array(32)), crypto.getRandomValues(new Uint8Array(32)), name, new Uint8Array(16), Buffer.from(devicePub, 'base64url'), eph)
          : JSON.stringify({ format: 2 });
        await put(r.provider, grantPath, new TextEncoder().encode(forged));
        slot.grant = { kind: 'forged' };
        break;
      }
      case 'copy-grant': {
        const source = r.provider.files.get(`pairing/${other}.grant`);
        if (!source || other === name) break;
        await put(r.provider, grantPath, source.bytes);
        slot.grant = { kind: 'forged' };
        break;
      }
      case 'delete-grant':
        await r.provider.remove('t', grantPath);
        slot.grant = null;
        break;
    }
    await checkAll(m, r);
  }
  toString = () => `folder(${this.attack}, ${this.at}, ${this.from})`;
}

/** The folder holder writes its own request into the slot of the invite that is open, knowing the slot but not the secret. */
class IntrudeOnInvite implements Command {
  check = (m: Readonly<Model>) => m.invite !== null && m.inviteSlots.has(m.invite.code);
  async run(m: Model, r: Real) {
    const slot = m.inviteSlots.get((m.invite as Invite).code) as string;
    await new Folder('own-request', [...m.slots.keys()].indexOf(slot), 0).run(m, r);
  }
  toString = () => 'intrudeOnInvite';
}

async function checkAll(m: Model, r: Real) {
  for (const [d, dev] of r.devices.entries()) {
    assert.equal(dev.keyStore.keys.size > 0, m.paired[d], `B${d} holds a key exactly when the model paired it`);
    if (m.paired[d]) assert.deepEqual(await dev.sync.accountKey(), r.accountKey, 'a paired device holds the account key and no other');
  }
  for (const [code, n] of m.admitted) assert.ok(n <= 1, `invite ${code} let in ${n} devices`);
}

const DEVICES = 2;
const device = fc.nat({ max: DEVICES - 1 });
const request = fc.tuple(device, fc.option(fc.oneof(fc.constant(-1), fc.nat({ max: 3 })), { nil: null, freq: 2 })).map(([d, invite]) => new Request(d, invite));
const commands = [
  request,
  request,
  fc.tuple(device, fc.constantFrom<Approve['which']>('current', 'current', 'current', 'earlier', 'unknown', 'garbage')).map(([d, which]) => new Approve(d, which)),
  fc.constant(new StartInvite()),
  fc.constant(new CheckInvite()),
  fc.constant(new CheckInvite()),
  fc.constant(new IntrudeOnInvite()),
  device.map((d) => new Check(d)),
  device.map((d) => new Check(d)),
  device.map((d) => new Restart(d)),
  fc.oneof({ weight: 3, arbitrary: fc.integer({ min: MINUTE / 2, max: 6 * MINUTE }) }, fc.integer({ min: 9 * MINUTE, max: 11 * MINUTE })).map((ms) => new Advance(ms)),
  fc
    .tuple(fc.constantFrom<Attack>('swap-key', 'own-request', 'own-request', 'copy-request', 'restore-request', 'delete-request', 'forge-grant', 'copy-grant', 'delete-grant'), fc.oneof({ weight: 3, arbitrary: fc.constant(-1) }, fc.nat({ max: 7 })), fc.nat({ max: 7 }))
    .map(([attack, at, from]) => new Folder(attack, at, from)),
];

test('account pairing: only a request still waiting, approved under its own code in time, gets the key, whatever the folder holder does', async () => {
  await fc.assert(
    fc.asyncProperty(fc.commands(commands, { maxCommands: 40, size: 'large' }), async (cmds) => {
      const provider = memorySyncProvider();
      const clock = { t: 1_767_225_600_000 };
      const base = { provider, clock };
      const approverKv = memoryKv();
      const approver = await signedIn(syncOf(base, approverKv, memoryKeyStore()));
      await approver.setUpAccountKey('Mac');
      const devices = await Promise.all(
        Array.from({ length: DEVICES }, async () => {
          const kv = memoryKv();
          const keyStore = memoryKeyStore();
          return { kv, keyStore, sync: await signedIn(syncOf(base, kv, keyStore)) };
        }),
      );
      const real: Real = { ...base, approver, accountKey: await approver.accountKey(), devices };
      const model: Model = {
        t: clock.t,
        pending: devices.map(() => null),
        paired: devices.map(() => false),
        codes: devices.map(() => []),
        invite: null,
        invites: [],
        inviteSlots: new Map(),
        slots: new Map(),
        nextReq: 0,
        admitted: new Map(),
      };
      await fc.asyncModelRun(() => ({ model, real }), cmds);
    }),
    { numRuns: 80, seed: 20261126 },
  );
});
