/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * Areas: parts of an account's data that only members of a role and up can read. Each area has a rule, signed by an
 * admin or the founder, and a reading key that changes whenever someone stops being a reader.
 */
import { aesKey, b64url, bare, concat, fields, fromB64url, fromUtf8, hex, hkdf, randomBytes, utf8 } from './bytes.js';
import { verifyDeviceSignature } from './deviceSign.js';
import { openFrom, sealTo } from './hpke.js';
import { type MemberView, type SyncRole, rankOf } from './members.js';
import { SyncError } from './types.js';

/**
 * The lowest role that reads an area. The founder reads every area, so `founder` is not a choice: every device that
 * may sign an area's rule can then read the area, and none can take over one it cannot read.
 * @public
 */
export type SyncAreaReads = Exclude<SyncRole, 'founder'>;

/**
 * One area of the account as this device reads it, from {@link Sync.areas}.
 * @public
 */
export interface SyncArea {
  /** The area's name. */
  readonly name: string;
  /** The lowest role that reads it. */
  readonly reads: SyncAreaReads;
  /** The number of its current reading key; 0 when it has none this device accepts, as while a key change is under way. */
  readonly generation: number;
  /** True when this device holds the current reading key. */
  readonly readable: boolean;
}

/**
 * One reading key of an area.
 * @public
 */
export interface SyncAreaKey {
  /** The key's number. A later key has a higher one. */
  readonly generation: number;
  /** 32 bytes. */
  readonly key: Uint8Array;
}

/**
 * An area's reading keys, from {@link Sync.areaKeys}.
 * @public
 */
export interface SyncAreaKeys {
  /** The key to write under. */
  readonly current: SyncAreaKey;
  /** The keys before it, oldest first, for what was written under them. A member who stopped being a reader holds these too. */
  readonly earlier: readonly SyncAreaKey[];
}

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const DEVICE = '[a-z0-9_-]{1,64}';
const NUMBER = '[1-9]\\d{0,15}';
const BOX_FILE = new RegExp(`^areas/box-(${DEVICE})\\.json$`);
const RULE_FILE = new RegExp(`^areas/([a-z0-9][a-z0-9-]{0,62})/rule\\.(${DEVICE})\\.json$`);
const KEY_FILE = new RegExp(`^areas/([a-z0-9][a-z0-9-]{0,62})/key-(${NUMBER})\\.json$`);
const GRANT_FILE = new RegExp(`^areas/([a-z0-9][a-z0-9-]{0,62})/to-(${NUMBER})\\.(${DEVICE})\\.json$`);
const boxPath = (id: string) => `areas/box-${id}.json`;
const rulePath = (area: string, by: string) => `areas/${area}/rule.${by}.json`;
const keyPath = (area: string, generation: number) => `areas/${area}/key-${generation}.json`;
const grantPath = (area: string, generation: number, id: string) => `areas/${area}/to-${generation}.${id}.json`;
// No clock explains a number further ahead than this, so one is not followed: following it would let a signer
// spend an area's numbers.
const AHEAD = 366 * 86_400_000;
const LIMIT = Number.MAX_SAFE_INTEGER;
const SUB_ADMIN = rankOf('sub-admin');
const ADMIN = rankOf('admin');
const INFO = utf8('keepwell area v1');
const EARLIER = 40;

/** What areas need of the account and the membership they live in. */
export interface AreaDeps {
  readonly list: () => Promise<readonly { name: string }[]>;
  readonly read: (name: string) => Promise<{ bytes: Uint8Array; rev: string } | null>;
  readonly write: (name: string, text: string, ifRev: string | null) => Promise<void>;
  readonly remove: (name: string) => Promise<void>;
  /** This device's own storage for the rules and key numbers it has read. */
  readonly load: () => Promise<string | undefined>;
  readonly save: (text: string) => Promise<void>;
  readonly now: () => number;
  readonly deviceId: string;
  readonly sign: (data: Uint8Array) => Promise<Uint8Array>;
  /** This device's X25519 key pair: area keys are sealed to its public half. */
  readonly box: { readonly pub: string; readonly privateKey: CryptoKey };
  /** The membership, read again on each call. */
  readonly view: () => Promise<MemberView>;
}

interface Rule {
  readonly group: string;
  readonly area: string;
  readonly reads: SyncAreaReads;
  readonly version: number;
  readonly by: string;
  readonly signature: string;
}
interface KeyRecord {
  readonly group: string;
  readonly area: string;
  readonly generation: number;
  /** The lowest role its signer sealed the key to. */
  readonly reads: SyncAreaReads;
  readonly keyId: string;
  /** Every earlier key its signer held, under this one. */
  readonly earlier: { readonly nonce: string; readonly sealed: string };
  /**
   * The devices its signer knew removed or lowered, by id: the key goes to none of them on a member record numbered
   * under `below`, however a device handing the key on reads the membership.
   */
  readonly without: readonly Without[];
  readonly by: string;
  readonly signature: string;
}
interface Without {
  readonly deviceId: string;
  readonly below: number;
}
interface Box {
  readonly group: string;
  readonly deviceId: string;
  readonly pub: string;
  readonly signature: string;
}

const ruleBytes = (r: Omit<Rule, 'signature'>) => fields('area rule', 1, r.group, r.area, r.reads, r.version, r.by);
const keyBytes = (r: Omit<KeyRecord, 'signature'>) => fields('area key', 1, r.group, r.area, r.generation, r.reads, r.keyId, r.earlier.nonce, r.earlier.sealed, r.without.length, ...r.without.flatMap((w) => [w.deviceId, w.below]), r.by);
const boxBytes = (b: Omit<Box, 'signature'>) => fields('area box', 1, b.group, b.deviceId, b.pub);
const earlierAad = (group: string, area: string, generation: number, keyId: string) => fields('area earlier', 1, group, area, generation, keyId);
const grantAad = (group: string, area: string, generation: number, deviceId: string, keyId: string) => fields('area grant', 1, group, area, generation, deviceId, keyId);
/** An area key's id: it names the key in a signed record without revealing it. */
export const areaKeyId = async (key: Uint8Array): Promise<string> => hex((await hkdf(key, 'keepwell area v1 id')).slice(0, 16));
const earlierKey = async (key: Uint8Array) => aesKey(await hkdf(key, 'keepwell area v1 earlier'));

const whole = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1 && n < LIMIT;
const isReads = (r: unknown): r is SyncAreaReads => r === 'basic' || r === 'sub-admin' || r === 'admin';
const objectIn = (bytes: Uint8Array): Record<string, unknown> => {
  try {
    const v = JSON.parse(fromUtf8(bytes)) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
const withoutIn = (v: unknown): Without[] | null => {
  if (!Array.isArray(v)) return null;
  const out: Without[] = [];
  for (const w of v as { deviceId?: unknown; below?: unknown }[]) {
    if (typeof w?.deviceId !== 'string' || !whole(w.below)) return null;
    out.push({ deviceId: w.deviceId, below: w.below });
  }
  return out;
};
const readRule = (bytes: Uint8Array): Rule | null => {
  const { format, group, area, reads, version, by, signature } = objectIn(bytes);
  if (format !== 1 || typeof group !== 'string' || typeof area !== 'string' || !isReads(reads) || !whole(version) || typeof by !== 'string' || typeof signature !== 'string') return null;
  return { group, area, reads, version, by, signature };
};
const readKeyRecord = (bytes: Uint8Array): KeyRecord | null => {
  const { format, group, area, generation, reads, keyId, earlier, without, by, signature } = objectIn(bytes);
  const e = typeof earlier === 'object' && earlier !== null ? (earlier as Record<string, unknown>) : {};
  if (format !== 1 || typeof group !== 'string' || typeof area !== 'string' || !whole(generation) || !isReads(reads) || typeof keyId !== 'string' || typeof e.nonce !== 'string' || typeof e.sealed !== 'string' || typeof by !== 'string' || typeof signature !== 'string') return null;
  const listed = withoutIn(without);
  if (!listed) return null;
  return { group, area, generation, reads, keyId, earlier: { nonce: e.nonce, sealed: e.sealed }, without: listed, by, signature };
};
const readBox = (bytes: Uint8Array): Box | null => {
  const { format, group, deviceId, pub, signature } = objectIn(bytes);
  if (format !== 1 || typeof group !== 'string' || typeof deviceId !== 'string' || typeof pub !== 'string' || typeof signature !== 'string') return null;
  return { group, deviceId, pub, signature };
};
const signedBy = async (sig: string, signature: string, data: Uint8Array): Promise<boolean> => {
  try {
    return await verifyDeviceSignature(sig, fromB64url(signature), data);
  } catch {
    return false;
  }
};

/** What this device has read of one area, kept so the folder cannot put an earlier rule or key back. */
interface Seen {
  /** The rule it last accepted. */
  version: number;
  reads: SyncAreaReads;
  ruleBy: string;
  /** The key it last accepted as current; 0 before any. */
  generation: number;
  keyId: string;
  keyBy: string;
  /** The lowest role that key was sealed to, and the devices it was kept from. */
  keyReads: SyncAreaReads;
  without: Without[];
  /** The id of every key it has opened, by number. */
  known: Record<string, string>;
}
interface Memory {
  areas: Record<string, Seen>;
  /** Key changes owed: an area, and the device that was a reader of it and is being removed or lowered. */
  pending: { area: string; deviceId: string }[];
}
const remembered = async (d: AreaDeps): Promise<Memory> => {
  try {
    const m = JSON.parse((await d.load()) || '{}') as Partial<Memory>;
    const areas = bare<Seen>();
    for (const [name, s] of Object.entries(m.areas ?? {})) {
      if (!NAME.test(name) || !whole(s.version) || !isReads(s.reads) || typeof s.ruleBy !== 'string') continue;
      const known: Record<string, string> = {};
      for (const [g, id] of Object.entries(s.known ?? {})) if (whole(Number(g)) && typeof id === 'string') known[g] = id;
      areas[name] = { version: s.version, reads: s.reads, ruleBy: s.ruleBy, generation: whole(s.generation) ? s.generation : 0, keyId: typeof s.keyId === 'string' ? s.keyId : '', keyBy: typeof s.keyBy === 'string' ? s.keyBy : '', keyReads: isReads(s.keyReads) ? s.keyReads : s.reads, without: withoutIn(s.without) ?? [], known };
    }
    const pending = (Array.isArray(m.pending) ? m.pending : []).filter((p) => typeof p?.area === 'string' && typeof p.deviceId === 'string').map((p) => ({ area: p.area, deviceId: p.deviceId }));
    return { areas, pending };
  } catch {
    return { areas: bare<Seen>(), pending: [] };
  }
};

interface AreaState {
  /** The rule in force, or null while the one this device last accepted has lost its signer and no later one checks. */
  rule: { reads: SyncAreaReads; version: number; by: string } | null;
  /** True when that rule is the one this device remembers and the folder no longer shows it. */
  lost: boolean;
  /** The highest rule number that checks, whoever signed it. */
  topRule: number;
  /** The current key's record, or null when none this device accepts checks. */
  key: KeyRecord | null;
  /**
   * The lowest role the current key goes to: the rule's, or the key's own when that lets fewer read. A key made
   * under a rule this device has not read is then still not handed to anyone its signer kept it from.
   */
  holds: SyncAreaReads;
  /** The devices the current key is kept from, or the last one was while there is none. */
  without: readonly Without[];
  /** Key numbers whose paths hold a file, whatever is in it. */
  taken: Set<number>;
  /** The devices with a grant file, by key number. */
  granted: Map<number, Set<string>>;
}
interface State {
  view: MemberView;
  group: string;
  memory: Memory;
  areas: Map<string, AreaState>;
  /** Each member's public key for area keys, from a statement its signing key signed. */
  boxes: Map<string, string>;
}

const rankIn = (view: MemberView, id: string): number => {
  const m = view.members.get(id);
  return m ? rankOf(m.role) : -1;
};
// Who may sign a key: a reader of the area that is at least a sub-admin, which is everyone able to remove a reader.
const stricter = (a: SyncAreaReads, b: SyncAreaReads): SyncAreaReads => (rankOf(a) >= rankOf(b) ? a : b);
const maySignKey = (view: MemberView, id: string, reads: SyncAreaReads) => rankIn(view, id) >= Math.max(rankOf(reads), SUB_ADMIN);

const stateOf = async (d: AreaDeps): Promise<State> => {
  const view = await d.view();
  if (view.group === null) throw new SyncError('not-member', 'no membership is founded in this account: areas need one');
  const group = view.group;
  const memory = await remembered(d);
  const before = JSON.stringify(memory);
  const now = d.now();
  const rules = new Map<string, Rule[]>();
  const keys = new Map<string, KeyRecord[]>();
  const areas = new Map<string, AreaState>();
  const boxes = new Map<string, string>();
  const blank = (): AreaState => ({ rule: null, lost: false, topRule: 0, key: null, holds: 'admin', without: [], taken: new Set(), granted: new Map() });
  const areaOf = (name: string) => areas.get(name) ?? (areas.set(name, blank()).get(name) as AreaState);
  for (const e of await d.list()) {
    const box = BOX_FILE.exec(e.name);
    const rule = RULE_FILE.exec(e.name);
    const key = KEY_FILE.exec(e.name);
    const grant = GRANT_FILE.exec(e.name);
    if (grant) {
      const a = areaOf(grant[1] as string);
      const n = Number(grant[2]);
      a.granted.set(n, (a.granted.get(n) ?? new Set()).add(grant[3] as string));
      continue;
    }
    if (key) areaOf(key[1] as string).taken.add(Number(key[2]));
    if (!box && !rule && !key) continue;
    const file = await d.read(e.name);
    if (!file) continue;
    if (box) {
      const b = readBox(file.bytes);
      const member = view.members.get(box[1] as string);
      if (b && member && b.group === group && b.deviceId === box[1] && (await signedBy(member.sig, b.signature, boxBytes(b)))) boxes.set(b.deviceId, b.pub);
    } else if (rule) {
      const r = readRule(file.bytes);
      const signer = r ? view.members.get(r.by) : undefined;
      // The path names the area, so a rule copied into another area's folder is not that area's.
      if (r && signer && r.group === group && r.area === rule[1] && rankOf(signer.role) >= ADMIN && r.version <= now + AHEAD && (await signedBy(signer.sig, r.signature, ruleBytes(r)))) rules.set(r.area, [...(rules.get(r.area) ?? []), r]);
    } else if (key) {
      const r = readKeyRecord(file.bytes);
      if (r && r.group === group && r.area === key[1] && r.generation === Number(key[2]) && r.generation <= now + AHEAD) keys.set(r.area, [...(keys.get(r.area) ?? []), r]);
    }
  }
  for (const name of new Set([...rules.keys(), ...Object.keys(memory.areas)])) {
    const a = areaOf(name);
    const seen = memory.areas[name];
    // The highest number wins; of two with one number, the one that lets fewer read.
    const top = (rules.get(name) ?? []).reduce<Rule | null>((best, r) => (!best || r.version > best.version || (r.version === best.version && (rankOf(r.reads) > rankOf(best.reads) || (r.reads === best.reads && r.by < best.by))) ? r : best), null);
    a.topRule = Math.max(top?.version ?? 0, seen?.version ?? 0);
    if (top && (!seen || top.version > seen.version || (top.version === seen.version && top.by === seen.ruleBy && top.reads === seen.reads))) a.rule = { reads: top.reads, version: top.version, by: top.by };
    // The rule this device last accepted stands while its signer could still sign it, though its file is gone or an
    // earlier one is back. Once the signer could not, no earlier rule is taken in its place: one may let more read.
    else if (seen && rankIn(view, seen.ruleBy) >= ADMIN) [a.rule, a.lost] = [{ reads: seen.reads, version: seen.version, by: seen.ruleBy }, true];
    if (!a.rule) continue;
    const reads = a.rule.reads;
    let best: KeyRecord | null = null;
    for (const r of keys.get(name) ?? []) {
      if (best && r.generation <= best.generation) continue;
      if (seen && r.generation < seen.generation) continue;
      const signer = view.members.get(r.by);
      // A signer whose time has run out is given no key, so none it signs is taken either.
      if (signer && !signer.expired && maySignKey(view, r.by, stricter(reads, r.reads)) && (await signedBy(signer.sig, r.signature, keyBytes(r)))) best = r;
    }
    if (best && seen && best.generation === seen.generation && best.keyId !== seen.keyId) best = null;
    a.key = best;
    a.holds = stricter(reads, best?.reads ?? seen?.keyReads ?? reads);
    a.without = best?.without ?? seen?.without ?? [];
    const next: Seen = { version: a.rule.version, reads, ruleBy: a.rule.by, generation: seen?.generation ?? 0, keyId: seen?.keyId ?? '', keyBy: seen?.keyBy ?? '', keyReads: seen?.keyReads ?? reads, without: seen?.without ?? [], known: seen?.known ?? {} };
    if (best) Object.assign(next, { generation: best.generation, keyId: best.keyId, keyBy: best.by, keyReads: best.reads, without: [...best.without] });
    memory.areas[name] = next;
  }
  if (JSON.stringify(memory) !== before) await d.save(JSON.stringify(memory));
  return { view, group, memory, areas, boxes };
};

const selfRank = (s: State): number => {
  if (s.view.self === undefined) throw new SyncError('not-member', 'this device is not a current member of this account');
  return rankOf(s.view.self);
};
const checkName = (area: string) => {
  if (!NAME.test(area)) throw new SyncError('invalid-name', `area ${JSON.stringify(area)} must be lowercase letters, digits and dashes`);
};

// This device's grant for one key, opened and checked against the id a signed record or this device's memory gives.
const openGrant = async (d: AreaDeps, s: State, area: string, generation: number, keyId: string): Promise<Uint8Array | null> => {
  const file = await d.read(grantPath(area, generation, d.deviceId));
  if (!file) return null;
  const { format, ephemeral, sealed } = objectIn(file.bytes);
  if (format !== 1 || typeof ephemeral !== 'string' || typeof sealed !== 'string') return null;
  try {
    const ctx = await openFrom({ own: d.box.privateKey, enc: fromB64url(ephemeral), info: INFO });
    const key = await ctx?.open(fromB64url(sealed), grantAad(s.group, area, generation, d.deviceId, keyId));
    return key && key.length === 32 && (await areaKeyId(key)) === keyId ? key : null;
  } catch {
    return null;
  }
};

// Every key of the area this device can open: the current one, the earlier ones its record carries, and any this
// device was granted itself and remembers the id of.
const keysOf = async (d: AreaDeps, s: State, area: string): Promise<{ current: SyncAreaKey | null; earlier: SyncAreaKey[] }> => {
  const a = s.areas.get(area);
  const seen = s.memory.areas[area];
  const found = new Map<number, Uint8Array>();
  const before = JSON.stringify(seen?.known);
  let current: SyncAreaKey | null = null;
  if (a?.key) {
    const key = await openGrant(d, s, area, a.key.generation, a.key.keyId);
    if (key) {
      current = { generation: a.key.generation, key };
      try {
        const plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(a.key.earlier.nonce), additionalData: earlierAad(s.group, area, a.key.generation, a.key.keyId) }, await earlierKey(key), fromB64url(a.key.earlier.sealed)));
        for (let at = 0; at + EARLIER <= plain.length && plain.length % EARLIER === 0; at += EARLIER) {
          const n = Number(new DataView(plain.buffer, at, 8).getBigUint64(0));
          if (!whole(n) || n >= a.key.generation) continue;
          const id = await areaKeyId(plain.slice(at + 8, at + EARLIER));
          // A key this device already knows by another id is not replaced on a later signer's word.
          if (seen?.known[String(n)] !== undefined && seen.known[String(n)] !== id) continue;
          found.set(n, plain.slice(at + 8, at + EARLIER));
          // Remembered by id, so this device's own grant for it still counts if this record is lost.
          if (seen) seen.known[String(n)] = id;
        }
      } catch {}
    }
  }
  if (seen) {
    if (current) seen.known[String(current.generation)] = a?.key?.keyId as string;
    for (const [g, id] of Object.entries(seen.known)) {
      const n = Number(g);
      if (n === current?.generation || found.has(n)) continue;
      const key = await openGrant(d, s, area, n, id);
      if (key) found.set(n, key);
    }
    if (JSON.stringify(seen.known) !== before) await d.save(JSON.stringify(s.memory));
  }
  const earlier = [...found.entries()].filter(([n]) => n !== current?.generation).sort(([x], [y]) => x - y).map(([generation, key]) => ({ generation, key }));
  return { current, earlier };
};

// The members a key is sealed to: current ones of the role the rule names and up, each at the public key its own
// signing key vouches for. A device the key's signer knew removed or lowered is left out while the record that makes
// it a reader here is numbered under that removal: this device has then been shown a membership from before it.
const readersOf = (s: State, reads: SyncAreaReads, without: readonly Without[]): [string, string][] =>
  [...s.view.members.entries()].filter(([id, m]) => !m.expired && rankOf(m.role) >= rankOf(reads) && s.boxes.has(id) && !without.some((w) => w.deviceId === id && m.version < w.below)).map(([id]) => [id, s.boxes.get(id) as string]);

// What a new key is kept from: what the last was, and every device this one has read a removal of that reaches the
// area's role.
const withoutFor = (s: State, a: AreaState, seen: Seen, reads: SyncAreaReads): Without[] => {
  const out = new Map<string, number>();
  for (const w of [...a.without, ...seen.without]) out.set(w.deviceId, Math.max(out.get(w.deviceId) ?? 0, w.below));
  for (const [id, levels] of Object.entries(s.view.floors)) {
    const below = levels[rankOf(reads)] ?? 0;
    if (below > 0) out.set(id, Math.max(out.get(id) ?? 0, Math.min(below, LIMIT - 1)));
  }
  return [...out.entries()].sort(([x], [y]) => (x < y ? -1 : 1)).map(([deviceId, below]) => ({ deviceId, below }));
};

const sealGrant = async (s: State, area: string, generation: number, keyId: string, key: Uint8Array, deviceId: string, pub: string): Promise<string> => {
  const sender = await sealTo({ to: fromB64url(pub), info: INFO });
  return JSON.stringify({ format: 1, ephemeral: b64url(sender.enc), sealed: b64url(await sender.seal(key, grantAad(s.group, area, generation, deviceId, keyId))) });
};

const publishBox = async (d: AreaDeps, s: State): Promise<void> => {
  if (s.view.self === undefined || s.boxes.get(d.deviceId) === d.box.pub) return;
  const unsigned = { group: s.group, deviceId: d.deviceId, pub: d.box.pub };
  const path = boxPath(d.deviceId);
  await d.write(path, JSON.stringify({ format: 1, ...unsigned, signature: b64url(await d.sign(boxBytes(unsigned))) }), (await d.read(path))?.rev ?? null);
  s.boxes.set(d.deviceId, d.box.pub);
};

// Seals the current key to each reader that has no grant for it. Only a device that holds the key can.
const grant = async (d: AreaDeps, s: State, area: string): Promise<void> => {
  const a = s.areas.get(area);
  if (!a?.rule || !a.key) return;
  const have = a.granted.get(a.key.generation) ?? new Set<string>();
  const missing = readersOf(s, a.holds, a.without).filter(([id]) => id !== d.deviceId && !have.has(id));
  if (missing.length === 0) return;
  const key = await openGrant(d, s, area, a.key.generation, a.key.keyId);
  if (!key) return;
  for (const [id, pub] of missing) {
    await d.write(grantPath(area, a.key.generation, id), await sealGrant(s, area, a.key.generation, a.key.keyId, key, id, pub), null).catch((e: unknown) => {
      if (!(e instanceof SyncError) || e.code !== 'conflict') throw e;
    });
    have.add(id);
  }
  a.granted.set(a.key.generation, have);
};

// A new key for the area, sealed to its readers, with every earlier key this device holds sealed under it. The
// grants are written before the record that makes the key current, so no key is current that nobody can open.
const rekey = async (d: AreaDeps, s: State, area: string, to?: SyncAreaReads): Promise<void> => {
  const a = s.areas.get(area);
  if (!a?.rule) throw new SyncError('not-member', `area ${JSON.stringify(area)} has no rule this device accepts`);
  // The new key carries the earlier ones, so it goes no wider than the last did, unless an admin says so by name.
  const reads = to ?? a.holds;
  if (!maySignKey(s.view, d.deviceId, stricter(reads, a.holds)) || s.view.self === undefined) throw new SyncError('not-member', 'changing an area\'s key takes a reader of it that is a sub-admin or above');
  await publishBox(d, s);
  const held = await keysOf(d, s, area);
  const before = [...held.earlier, ...(held.current ? [held.current] : [])];
  const seen = s.memory.areas[area] as Seen;
  let generation = Math.max(d.now(), seen.generation + 1, (a.key?.generation ?? 0) + 1);
  for (let attempt = 0; ; attempt++) {
    while (a.taken.has(generation)) generation++;
    if (generation >= LIMIT) throw new SyncError('not-member', `area ${JSON.stringify(area)} has no key number left`);
    const key = randomBytes(32);
    const keyId = await areaKeyId(key);
    const without = withoutFor(s, a, seen, reads);
    const readers = readersOf(s, reads, without);
    const plain = concat(...before.map((k) => { const n = new Uint8Array(8); new DataView(n.buffer).setBigUint64(0, BigInt(k.generation)); return concat(n, k.key); }));
    const nonce = randomBytes(12);
    const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: earlierAad(s.group, area, generation, keyId) }, await earlierKey(key), plain));
    const unsigned = { group: s.group, area, generation, reads, keyId, earlier: { nonce: b64url(nonce), sealed: b64url(sealed) }, without, by: d.deviceId };
    const record: KeyRecord = { ...unsigned, signature: b64url(await d.sign(keyBytes(unsigned))) };
    for (const [id, pub] of readers) {
      const path = grantPath(area, generation, id);
      await d.write(path, await sealGrant(s, area, generation, keyId, key, id, pub), (await d.read(path))?.rev ?? null);
    }
    try {
      await d.write(keyPath(area, generation), JSON.stringify({ format: 1, ...record }), null);
    } catch (e) {
      if (!(e instanceof SyncError) || e.code !== 'conflict' || attempt >= 8) throw e;
      a.taken.add(generation);
      continue;
    }
    a.key = record;
    a.holds = reads;
    a.taken.add(generation);
    a.granted.set(generation, new Set(readers.map(([id]) => id)));
    a.without = without;
    Object.assign(seen, { generation, keyId, keyBy: d.deviceId, keyReads: reads, without });
    seen.known[String(generation)] = keyId;
    await d.save(JSON.stringify(s.memory));
    return;
  }
};

const signRule = async (d: AreaDeps, s: State, area: string, reads: SyncAreaReads): Promise<void> => {
  const a = s.areas.get(area) ?? (s.areas.set(area, { rule: null, lost: false, topRule: 0, key: null, holds: 'admin', without: [], taken: new Set(), granted: new Map() }).get(area) as AreaState);
  const version = Math.max(d.now(), a.topRule + 1);
  if (version >= LIMIT) throw new SyncError('not-member', `area ${JSON.stringify(area)} has no rule number left`);
  const unsigned = { group: s.group, area, reads, version, by: d.deviceId };
  const path = rulePath(area, d.deviceId);
  await d.write(path, JSON.stringify({ format: 1, ...unsigned, signature: b64url(await d.sign(ruleBytes(unsigned))) }), (await d.read(path))?.rev ?? null);
  a.rule = { reads, version, by: d.deviceId };
  a.lost = false;
  a.topRule = version;
  const seen = s.memory.areas[area];
  s.memory.areas[area] = { version, reads, ruleBy: d.deviceId, generation: seen?.generation ?? 0, keyId: seen?.keyId ?? '', keyBy: seen?.keyBy ?? '', keyReads: seen?.keyReads ?? reads, without: seen?.without ?? [], known: seen?.known ?? {} };
  await d.save(JSON.stringify(s.memory));
};

const listOf = async (d: AreaDeps, s: State): Promise<SyncArea[]> => {
  const out: SyncArea[] = [];
  for (const [name, a] of [...s.areas.entries()].sort(([x], [y]) => (x < y ? -1 : 1))) {
    if (!a.rule) continue;
    const readable = a.key !== null && s.view.self !== undefined && (await openGrant(d, s, name, a.key.generation, a.key.keyId)) !== null;
    out.push({ name, reads: a.holds, generation: a.key?.generation ?? 0, readable });
  }
  return out;
};

/** The areas this device accepts a rule for. Writes nothing to the folder. */
export async function areas(d: AreaDeps): Promise<SyncArea[]> {
  return listOf(d, await stateOf(d));
}

/** Makes an area, or changes which roles read one. Letting fewer read changes its key. */
export async function setArea(d: AreaDeps, area: string, reads: SyncAreaReads): Promise<void> {
  checkName(area);
  if (!isReads(reads)) throw new TypeError('reads is basic, sub-admin or admin');
  const s = await stateOf(d);
  if (selfRank(s) < ADMIN) throw new SyncError('not-member', 'only an admin or the founder sets what an area is');
  const a = s.areas.get(area);
  const was = a?.rule?.reads;
  if (was !== reads) await signRule(d, s, area, reads);
  await publishBox(d, s);
  // A key says which roles it was sealed to, so each change of the rule takes a new one.
  if (!s.areas.get(area)?.key || s.areas.get(area)?.holds !== reads) await rekey(d, s, area, reads);
  await grant(d, s, area);
}

/** The area's reading keys. `not-member` when this device is not a reader, or holds no grant yet. */
export async function areaKeys(d: AreaDeps, area: string): Promise<SyncAreaKeys> {
  checkName(area);
  const s = await stateOf(d);
  const a = s.areas.get(area);
  if (!a?.rule) throw new SyncError('not-member', `this account has no area ${JSON.stringify(area)}`);
  if (s.view.self === undefined || rankOf(a.holds) > rankOf(s.view.self)) throw new SyncError('not-member', `area ${JSON.stringify(area)} is read by ${a.holds} members and up`);
  if (!a.key) throw new SyncError('not-member', `area ${JSON.stringify(area)} is between keys: a sub-admin or above that reads it and syncs gives it one`);
  const { current, earlier } = await keysOf(d, s, area);
  if (!current) throw new SyncError('not-member', `this device has not been given the key of area ${JSON.stringify(area)} yet: a reader that syncs gives it`);
  return { current, earlier };
}

/** Gives the area a new key now. */
export async function rekeyArea(d: AreaDeps, area: string): Promise<void> {
  checkName(area);
  const s = await stateOf(d);
  selfRank(s);
  await rekey(d, s, area);
}

// Whether a device still reads the area.
const reads = (s: State, deviceId: string, holds: SyncAreaReads) => rankIn(s.view, deviceId) >= rankOf(holds);

/**
 * Remembers, before a member is removed or lowered, each area it reads, so that the key change owed afterwards
 * survives a stop in between. {@link syncAreas} makes the changes.
 */
export async function owedAfter(d: AreaDeps, deviceId: string): Promise<void> {
  const view = await d.view();
  if (view.group === null) return;
  const s = await stateOf(d);
  for (const [name, a] of s.areas) {
    if (a.rule && reads(s, deviceId, a.holds) && !s.memory.pending.some((p) => p.area === name && p.deviceId === deviceId)) s.memory.pending.push({ area: name, deviceId });
  }
  await d.save(JSON.stringify(s.memory));
}

/**
 * Keeps areas working: publishes this device's public key, makes the key changes owed, signs again a rule whose
 * signer can no longer sign it, gives an area with no key this device accepts a new one, and seals each area's
 * key to the readers that lack it. Each part is done only when this device's role allows it.
 */
export async function syncAreas(d: AreaDeps): Promise<SyncArea[]> {
  const s = await stateOf(d);
  if (s.view.self === undefined) return listOf(d, s);
  const rank = rankOf(s.view.self);
  await publishBox(d, s);
  for (const [name, seen] of Object.entries(s.memory.areas)) {
    const a = s.areas.get(name);
    // Also a rule this device remembers and the folder has lost, so that a device reading for the first time finds it.
    if (a && (!a.rule || a.lost) && rank >= ADMIN) await signRule(d, s, name, seen.reads);
  }
  const owed = new Set<string>();
  for (const p of s.memory.pending) {
    const a = s.areas.get(p.area);
    if (a?.rule && !reads(s, p.deviceId, a.holds)) owed.add(p.area);
  }
  for (const [name, a] of s.areas) {
    if (!a.rule || !maySignKey(s.view, d.deviceId, a.holds)) continue;
    if (owed.has(name) || !a.key) await rekey(d, s, name);
  }
  // What stays owed is a change this device may not sign. A member that still reads its area was not removed or
  // lowered after all.
  const pending = s.memory.pending.filter((p) => {
    const a = s.areas.get(p.area);
    return a !== undefined && a.rule !== null && !reads(s, p.deviceId, a.holds) && !maySignKey(s.view, d.deviceId, a.holds);
  });
  if (pending.length !== s.memory.pending.length) {
    s.memory.pending = pending;
    await d.save(JSON.stringify(s.memory));
  }
  for (const [name, a] of s.areas) {
    if (!a.rule || !a.key || rankOf(a.holds) > rank) continue;
    // A grant that does not open is cleared away, so a reader that syncs writes this device another.
    if (a.granted.get(a.key.generation)?.has(d.deviceId) && !(await openGrant(d, s, name, a.key.generation, a.key.keyId))) {
      await d.remove(grantPath(name, a.key.generation, d.deviceId)).catch(() => undefined);
      continue;
    }
    await grant(d, s, name);
  }
  return listOf(d, s);
}
