/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** The account key: one random key per account, held by each paired device, never written to the folder in the clear. */
import { base32crockford } from '@scure/base';
import { aesKey, b64url, bare, fields, fromB64url, fromHex, fromUtf8, hex, hkdf, sha256, utf8 } from './bytes.js';
import { type SyncBiometricKey, entryOf, readEntry } from './biometric.js';
import { openFrom, sealTo } from './hpke.js';
import { importSigningKey, newSigningKey, signAsDevice, verifyDeviceSignature } from './deviceSign.js';
import { type SyncFormat, type SyncSpeaks, isNewer, otherOutdated, parseSpeaks, speaksText, syncReads, updateNeeded } from './formats.js';
import { handoverSender, importDeviceKey, newDeviceKey, openHandover, openRetired, sealHandover, sealRetired } from './rotation.js';
import { LOCK_FILE_BYTES, LOCK_JOIN_SERVES_MS, LOCK_OFFER_FILES, lockChange, lockJoinPass, lockJoinSecret, lockJoining, lockProof, lockRelease } from './lock.js';
import { type MemberDeps, type SyncMemberOptions, type SyncMembership, type SyncFounding, type SyncPairingOptions, type SyncRole, admitMember, adoptVouched, becomeFounder, bindFounder, boundKeyOf, founderRecordStands, foundMembership, mayApprove, mayRevoke, memberView, planAdmission, vouchFor, membership, removeMember, renewMembers } from './members.js';
import { type PeopleDeps, type SyncPeople, type SyncPerson, claimPerson, linkPerson, people } from './people.js';
import { type PolicyDeps, type SyncPolicy, type SyncPolicyChange, keepPolicy, policy, setPolicy } from './policy.js';
import { type AreaDeps, type SyncArea, type SyncAreaKeys, type SyncAreaReads, areaKeys, areas, owedAfter, rekeyArea, setArea, syncAreas } from './areas.js';
import { noteRetired } from './retiredIds.js';
import { resealPins } from './collectionPins.js';
import { seenOf, seenText } from './sharePins.js';
import { type FilesKeyStore, type SyncFilesKey, carryFilesKey, obtainFilesKey, rekeyFilesKey, trimFilesKey } from './filesKey.js';
import type { FilesFloors } from './filesFloors.js';
import { type SealMemory, isFilesPath, sealKeysOf, sealName, sealedProvider } from './sealed.js';
import { SyncError, type SyncKv, type SyncProvider, type SyncStoreLock, type SyncStoreLockStatus } from './types.js';
import { type PinWrap, SYNC_PIN_PARAMS, type SyncArgon2id, type SyncPinParams, inRange, newSalt, openPin, sealPin, vaultIdOf } from './vault.js';

const ACCOUNT = 'keys/account.json';
const RECOVERY = 'keys/recovery.sealed';
const retiredPath = (keyId: string) => `keys/retired/${keyId}.json`;
const handoverPath = (keyId: string, device: string) => `keys/handover/${keyId}/${device}.json`;
// The one byte an old document file is replaced by after a rotation on a sealed store: no sealed body starts with it,
// so a reader still on the old key fails on it instead of seeing an empty account.
const RETIRED_MARK = new Uint8Array([2]);
// A locked space file's first bytes, "KWL" and version 1.
const LOCKED_MAGIC = [0x4b, 0x57, 0x4c, 0x01];
// A pairing request older than this is refused by the approving device and abandoned by the requesting one.
const PAIRING_MS = 10 * 60_000;
// The request id is a hash of the new device's public key, so a key swapped in by the folder cannot sit at the path
// the code names. 64 bits are out of reach of a search within the pairing window.
const REQUEST_ID = 8;
const SECRET = 16;
// Crockford's base32: no I, L, O or U, so a code read aloud or typed from a screen has no look-alikes.
const BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * Where a device keeps its account key: the platform's secure store, never the `kv` that holds tokens and revisions.
 * Keyed by key id, so a device can hold the keys of two accounts while merging them. It also keeps this device's own
 * 32-byte private key under `device:<device id>`, which a key rotation is sealed to, and its 32-byte signing key under
 * `sign:<device id>`. SPEC.md lists what each platform uses.
 * @public
 */
export interface SyncKeyStore {
  /** The key stored under `keyId`, or undefined. */
  get(keyId: string): Promise<Uint8Array | undefined>;
  /** Stores a 32-byte key under `keyId`. */
  set(keyId: string, key: Uint8Array): Promise<void>;
  /** Forgets the key under `keyId`. */
  delete(keyId: string): Promise<void>;
}

/**
 * Where this device stands with the account key: `unset` when no device has set one up, `unpaired` when the account
 * has one and this device does not hold it, `paired` when it does. `rotated` means another device replaced the
 * account key and this device did not receive the new one, because it was removed or could not be reached: the app
 * says another device removed it and offers pairing again. `changed` means this device holds a key for the folder
 * but `keys/account.json` is missing, names another key, or is not signed by this one: the app says the account key
 * in this folder changed and offers no setup. In both cases setup stays refused until the host deletes the held key
 * from its key store; pairing works, and pairing or recovering into an account that does not lead to the held key
 * first forgets that key and this device's identity, as a default sign-out would.
 *
 * After `signOut({ keepKeys: true })`, until the kept key has checked against the account file again, a folder that
 * is not the kept account's reads as on a new device: `unset` with no account file, `unpaired` with another
 * account's. Setting up, pairing or recovering there, or moving an account onto that storage, first forgets the kept
 * keys and the device's identity, so the device holds keys for one account per storage, and joins the other as a new
 * device. The app, which knows it kept
 * keys, can warn first. The kept account itself reads `paired` (or `rotated`), and from then on `changed` as above.
 * @public
 */
export type SyncKeyStatus = 'unset' | 'unpaired' | 'paired' | 'rotated' | 'changed';

/**
 * A pairing request this device made. Another, paired device approves it with `code`, typed or scanned from a QR code.
 * @public
 */
export interface SyncPairingRequest {
  /** 39 characters of Crockford base32 in groups of four, holding the request id and a one-time secret. Show it only on this device's screen. */
  readonly code: string;
  /** Epoch ms after which the request is refused. */
  readonly expiresAt: number;
}

/**
 * An invite a paired device made, for a new device to join with one code: the account server's join code, which signs
 * the new device in, then a one-time secret the server never sees, which gets it the keys.
 * @public
 */
export interface SyncInvite {
  /** 36 characters of Crockford base32 in groups of four. Show it only on this device's screen, as text or a QR code. */
  readonly code: string;
  /** Epoch ms after which the invite is refused. */
  readonly expiresAt: number;
}

/**
 * One device on the account's roster, as that device wrote it when it set up, recovered or paired. Removing an entry
 * revokes nothing; {@link Sync.revokeDevices} does.
 * @public
 */
export interface SyncDevice {
  /** The device's id, the same one that names its stream folders and delete log. */
  readonly deviceId: string;
  /** The name the device gave itself, such as `Mac` or `iPad`. */
  readonly name: string;
  /** Epoch ms of the device's setup, recovery or pairing, by its own clock. */
  readonly pairedAt: number;
  /**
   * True when the entry is signed under the account key, so a device that held the key wrote it. An unsigned entry
   * was made by an older build or by whoever can write the folder; show it as unconfirmed.
   */
  readonly signed: boolean;
  /** True for the device this `Sync` runs on. */
  readonly thisDevice: boolean;
  /**
   * True when the entry carries a signed public key that this device has pinned for it, so a rotation can hand it the
   * new account key. False for a device on an older version, one whose key changed, or one whose key this device
   * would not pin (already pinned to another entry): after a rotation it pairs again. An entry whose key differs from
   * its pin is also not `signed`.
   */
  readonly keyed: boolean;
  /**
   * The device's public signing key (P-256, uncompressed, base64url) once this device has pinned it, which
   * {@link Sync.verifyDevice} checks signatures against. It is the first one this device saw beside the device's
   * pinned public key, whatever the entry says now. Undefined for a device on a version without one and one that is
   * not `keyed`.
   */
  readonly signingKey: string | undefined;
  /**
   * The keepwell version the device last said it runs and the formats it reads, for telling the user which device
   * to update and for holding a new format back until every device reads it ({@link syncReads}). Null for a device
   * on a version before 0.8, which made no statement, and for an entry that is not `signed`. It is what the device
   * wrote the last time it used the account key, so a device that has updated since and not yet synced reads older
   * than it is.
   */
  readonly speaks: SyncSpeaks | null;
}

/**
 * What {@link Sync.revokeDevices} did. Show `recoveryCode` once, as at setup: the old code no longer opens anything
 * current.
 * @public
 */
export interface SyncRevocation {
  /** The new recovery code, 26 characters of Crockford base32 in groups of four. */
  readonly recoveryCode: string;
  /** The devices removed from the roster, which hold only retired keys from now on. */
  readonly revoked: readonly string[];
  /** The remaining devices that receive the new key on their next call, this one aside. */
  readonly reached: readonly string[];
  /**
   * Remaining devices the new key was not sealed to: an older version without a device key, or one whose key this
   * device had not pinned before the call, or that differs from its pin. They pair again.
   */
  readonly unreached: readonly string[];
  /** True when the account had a PIN and the call removed it; the app asks for a new one. */
  readonly pinRemoved: boolean;
}

/**
 * Options for {@link Sync.revokeDevices}.
 * @public
 */
export interface SyncRevokeOptions {
  /**
   * The account's PIN, which wraps the new vault key, so locked devices still open the vault with it; or null to
   * remove the PIN. Required, one or the other, when the account has a PIN. A PIN where the account has none sets one.
   */
  readonly pin?: { readonly pin: string; readonly argon2id: SyncArgon2id; readonly params?: SyncPinParams } | null;
}

/**
 * The keys earlier rotations retired, from {@link Sync.retiredKeys}, for reading what is still sealed under them.
 * Never seal anything new under one.
 * @public
 */
export interface SyncRetiredKeys {
  /** Oldest first. */
  readonly keys: readonly SyncRetiredKey[];
  /**
   * SHA-256, in lowercase hex, of every locked space file the folder held when the newest key retired. A locked space
   * under a retired key opens only when its file is one of these, since the revoked device can still seal under it.
   */
  readonly lockedFiles: ReadonlySet<string>;
}

/**
 * One retired account key and the vault key retired with it.
 * @public
 */
export interface SyncRetiredKey {
  /** The retired account key's id, as a locked space's header names it. */
  readonly keyId: string;
  /** The retired account key. */
  readonly accountKey: Uint8Array;
  /** The vault key retired with it, when the vault is unlocked on this device; otherwise undefined. */
  readonly vaultKey: Uint8Array | undefined;
}

/**
 * Where this device stands with the vault key: whether it is open in memory now, and whether the account has a PIN
 * that opens it.
 * @public
 */
export interface SyncVaultStatus {
  /** True while this `Sync` holds the vault key, after setup, recovery or an unlock, until `lockVault`. */
  readonly unlocked: boolean;
  /** True when a PIN can unlock the vault on a paired device. */
  readonly pin: boolean;
  /** True when this device has a biometric unlock for the current vault. */
  readonly biometric: boolean;
}

/**
 * A key store held in memory, for tests and previews. It forgets everything when the page or process ends.
 * @public
 */
export function memoryKeyStore(): SyncKeyStore & { readonly keys: ReadonlyMap<string, Uint8Array> } {
  const keys = new Map<string, Uint8Array>();
  return {
    keys,
    get: async (id) => keys.get(id)?.slice(),
    set: async (id, key) => void keys.set(id, key.slice()),
    delete: async (id) => void keys.delete(id),
  };
}

export function toBase32(bytes: Uint8Array): string {
  return base32crockford.encode(bytes);
}

/** Reads a code as typed: any case, dashes and spaces ignored, I and L read as 1 and O as 0. Each byte string has exactly one code. */
export function fromBase32(code: string, length: number): Uint8Array | null {
  const clean = code.replace(/[\s-]/g, '');
  if (clean.length !== Math.ceil((length * 8) / 5)) return null;
  try {
    const out = base32crockford.decode(clean);
    return out.length === length ? out : null;
  } catch {
    return null;
  }
}

const group = (code: string): string => code.match(/.{1,4}/g)?.join('-') ?? code;

const JOIN_CODE = 10;
/** An invite's two parts, or null for a code that is not one. */
export function splitInvite(code: string): { joinCode: string; secret: Uint8Array } | null {
  const clean = code.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  const joinCode = clean.slice(0, JOIN_CODE);
  const secret = fromBase32(clean.slice(JOIN_CODE), SECRET);
  if (joinCode.length !== JOIN_CODE || ![...joinCode].every((ch) => BASE32.includes(ch)) || !secret) return null;
  return { joinCode, secret };
}
// Named from the secret, so whoever holds the folder cannot tell which join code an invite came with.
const inviteSlot = async (secret: Uint8Array) => `invite-${hex((await hkdf(secret, 'keepwell invite v1 slot')).slice(0, REQUEST_ID))}`;

// What a newly paired device says of itself, for the device that approved it, goes under a key the approving device
// made and sealed in the grant. Only the request's device key opens that: the pairing code's secret would let anyone
// who saw the code say it instead.
const JOINED_KEY = 32;
const joinedMac = (slot: string, deviceId: string, sig: string) => fields('joined', 1, slot, deviceId, sig);
const joinedPath = (slot: string) => `pairing/${slot}.joined`;
const hmacKey = (raw: string, use: 'sign' | 'verify') => crypto.subtle.importKey('raw', fromB64url(raw), { name: 'HMAC', hash: 'SHA-256' }, false, [use]);

const macKeyOf = async (secret: Uint8Array) => crypto.subtle.importKey('raw', await hkdf(secret, 'keepwell pair v1 mac'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);

/** The key's public name: HKDF of the key itself, so a received key that does not match the account's id is refused. */
export async function keyIdOf(key: Uint8Array): Promise<string> {
  return hex((await hkdf(key, 'keepwell account v1 id')).slice(0, 16));
}

const recoveryAad = (keyId: string, vaultId: string) => utf8(`keepwell recovery v1\n${keyId}\n${vaultId}`);
/** Seals the account key and the vault key, in that order, under the recovery code. */
export async function sealRecovery(key: Uint8Array, vaultKey: Uint8Array, code: Uint8Array, nonce: Uint8Array<ArrayBuffer>): Promise<string> {
  const keyId = await keyIdOf(key);
  const vaultId = await vaultIdOf(vaultKey);
  const plain = new Uint8Array(64);
  plain.set(key);
  plain.set(vaultKey, 32);
  const box = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: recoveryAad(keyId, vaultId) }, await aesKey(await hkdf(code, 'keepwell recovery v1')), plain);
  return JSON.stringify({ format: 1, keyId, vaultId, nonce: b64url(nonce), sealed: b64url(new Uint8Array(box)) });
}

const requestMac = (r: { requestId: string; devicePub: string; deviceName: string; createdAt: number }) => fields('request', r.requestId, r.devicePub, r.deviceName, r.createdAt);
// The name a request carries under its MAC when the real one is sealed: an approver that predates `sealedName` still
// needs a string there to check the MAC and show something.
const SEALED_NAME_STAND_IN = 'Device';
// A device name is a few words; a longer sealed name is not one.
const MAX_SEALED_NAME = 1024;
const nameKeyOf = async (secret: Uint8Array) => aesKey(await hkdf(secret, 'keepwell pair v1 name'));
// Bound to the request, so a sealed name cannot be moved onto another request.
const nameAad = (r: { requestId: string; devicePub: string; createdAt: number }) => fields('request name', 1, r.requestId, r.devicePub, r.createdAt);
const sealRequestName = async (secret: Uint8Array, r: { requestId: string; devicePub: string; createdAt: number }, name: string): Promise<string> => {
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const box = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: nameAad(r) }, await nameKeyOf(secret), utf8(name)));
  const out = new Uint8Array(nonce.length + box.length);
  out.set(nonce);
  out.set(box, nonce.length);
  return b64url(out);
};
/** The name a request's `sealedName` holds, or null when it does not open under this secret and request. */
const openRequestName = async (secret: Uint8Array, r: { requestId: string; devicePub: string; createdAt: number }, sealed: unknown): Promise<string | null> => {
  if (typeof sealed !== 'string' || sealed.length > MAX_SEALED_NAME * 2) return null;
  try {
    const bytes = fromB64url(sealed);
    if (bytes.length < 12 + 16) return null;
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12), additionalData: nameAad(r) }, await nameKeyOf(secret), bytes.slice(12));
    return new TextDecoder('utf-8', { fatal: true }).decode(plain);
  } catch {
    return null;
  }
};
// A grant that passes a membership on is format 3, with it under the MAC: taking it away then breaks the grant,
// where an added member of a format 2 grant could be dropped unseen. A client that knows only format 2 cannot pair
// into an account with a membership.
const MEMBERS_FORMAT = 3;
const grantMac = (g: { requestId: string; keyId: string; vaultId: string; ephemeral: string; sealed: string; members?: string | undefined }) =>
  g.members === undefined ? fields('grant', PAIRING_FORMAT, g.requestId, g.keyId, g.vaultId, g.ephemeral, g.sealed) : fields('grant', MEMBERS_FORMAT, g.requestId, g.keyId, g.vaultId, g.ephemeral, g.sealed, g.members);
// Requests and grants share a format, so a device on an older keepwell refuses the other's file instead of misreading it.
const PAIRING_FORMAT = 2;

/** The request id for a device's raw X25519 public key. */
export const requestIdOf = async (devicePub: Uint8Array<ArrayBuffer>): Promise<string> => hex((await sha256(devicePub)).slice(0, REQUEST_ID));

interface AccountFields {
  keyId: string;
  vaultId: string;
  pin: PinWrap | null;
  retired: string[];
}
const deviceMacKey = async (key: Uint8Array, use: 'sign' | 'verify') => crypto.subtle.importKey('raw', await hkdf(key, 'keepwell device v1 mac'), { name: 'HMAC', hash: 'SHA-256' }, false, [use]);
const deviceMac = (id: string, name: string, pairedAt: number) => fields('device', 1, id, name, pairedAt);
const deviceKeyMacKey = async (key: Uint8Array, use: 'sign' | 'verify') => crypto.subtle.importKey('raw', await hkdf(key, 'keepwell device v1 key'), { name: 'HMAC', hash: 'SHA-256' }, false, [use]);
const deviceKeyMac = (id: string, pub: string) => fields('device key', 1, id, pub);
const deviceSigMacKey = async (key: Uint8Array, use: 'sign' | 'verify') => crypto.subtle.importKey('raw', await hkdf(key, 'keepwell device v1 sig'), { name: 'HMAC', hash: 'SHA-256' }, false, [use]);
// Over the device key too, so a signing key is only ever read beside the device key it was written with.
const deviceSigMac = (id: string, pub: string, sig: string) => fields('device sig', 1, id, pub, sig);
// A statement of every format is about 500 characters; one far past that is not a statement.
const MAX_SPEAKS = 8192;
const deviceSpeaksMacKey = async (key: Uint8Array, use: 'sign' | 'verify') => crypto.subtle.importKey('raw', await hkdf(key, 'keepwell device v1 speaks'), { name: 'HMAC', hash: 'SHA-256' }, false, [use]);
// Over the text as written, so a reader checks exactly the bytes it then parses.
const deviceSpeaksMac = (id: string, speaks: string) => fields('device speaks', 1, id, speaks);

interface RosterEntry {
  readonly id: string;
  readonly name: string;
  readonly pairedAt: number;
  readonly signed: boolean;
  /** The device's public key, only when `keyMac` checks under the account key. */
  readonly pub: string | undefined;
  /** The device's public signing key, only beside a `pub` and when `sigMac` checks under the account key. */
  readonly sig: string | undefined;
  /** The device's statement of what it reads, as its JSON text, only when `speaksMac` checks under the account key. */
  readonly speaks: string | undefined;
}

/** A roster entry's file, signed under the account key, with the device's public key and signing key when it has them. */
export async function rosterEntryOf(key: Uint8Array, e: { id: string; name: string; pairedAt: number; pub?: string | undefined; sig?: string | undefined; speaks?: string | undefined }): Promise<string> {
  const mac = b64url(new Uint8Array(await crypto.subtle.sign('HMAC', await deviceMacKey(key, 'sign'), deviceMac(e.id, e.name, e.pairedAt))));
  const keyed = e.pub === undefined ? {} : { pub: e.pub, keyMac: b64url(new Uint8Array(await crypto.subtle.sign('HMAC', await deviceKeyMacKey(key, 'sign'), deviceKeyMac(e.id, e.pub)))) };
  const signing =
    e.pub === undefined || e.sig === undefined ? {} : { sig: e.sig, sigMac: b64url(new Uint8Array(await crypto.subtle.sign('HMAC', await deviceSigMacKey(key, 'sign'), deviceSigMac(e.id, e.pub, e.sig)))) };
  const stated = e.speaks === undefined ? {} : { speaks: e.speaks, speaksMac: b64url(new Uint8Array(await crypto.subtle.sign('HMAC', await deviceSpeaksMacKey(key, 'sign'), deviceSpeaksMac(e.id, e.speaks)))) };
  return JSON.stringify({ format: 1, deviceId: e.id, name: e.name, pairedAt: e.pairedAt, mac, ...keyed, ...signing, ...stated });
}

/** A roster entry as read from `path`, checked under `key`, or null for one that is not an entry for that path. */
export async function readRosterEntry(path: string, bytes: Uint8Array, key: Uint8Array): Promise<RosterEntry | null> {
  let d: { format?: unknown; deviceId?: unknown; name?: unknown; pairedAt?: unknown; mac?: unknown; pub?: unknown; keyMac?: unknown; sig?: unknown; sigMac?: unknown; speaks?: unknown; speaksMac?: unknown } = {};
  try {
    const parsed: unknown = JSON.parse(fromUtf8(bytes));
    // `null` or an array parses too, and must read as a broken entry, not break the whole roster.
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) d = parsed;
  } catch {}
  const { deviceId: id, name, pairedAt, mac, pub, keyMac, sig, sigMac, speaks, speaksMac } = d;
  // The path names the device, so an entry copied under another device's path is not that device's.
  if (d.format !== 1 || typeof id !== 'string' || path !== `devices/${id}.json` || typeof name !== 'string' || typeof pairedAt !== 'number') return null;
  let signed = false;
  let keyed: string | undefined;
  let signing: string | undefined;
  let stated: string | undefined;
  try {
    signed = typeof mac === 'string' && (await crypto.subtle.verify('HMAC', await deviceMacKey(key, 'verify'), fromB64url(mac), deviceMac(id, name, pairedAt)));
    if (signed && typeof pub === 'string' && typeof keyMac === 'string' && (await crypto.subtle.verify('HMAC', await deviceKeyMacKey(key, 'verify'), fromB64url(keyMac), deviceKeyMac(id, pub)))) keyed = pub;
    if (keyed !== undefined && typeof sig === 'string' && typeof sigMac === 'string' && (await crypto.subtle.verify('HMAC', await deviceSigMacKey(key, 'verify'), fromB64url(sigMac), deviceSigMac(id, keyed, sig)))) signing = sig;
  } catch {}
  try {
    if (signed && typeof speaks === 'string' && speaks.length <= MAX_SPEAKS && typeof speaksMac === 'string' && (await crypto.subtle.verify('HMAC', await deviceSpeaksMacKey(key, 'verify'), fromB64url(speaksMac), deviceSpeaksMac(id, speaks)))) stated = speaks;
  } catch {}
  return { id, name, pairedAt, signed, pub: keyed, sig: signing, speaks: stated };
}
const accountMacKey = async (key: Uint8Array, use: 'sign' | 'verify') => crypto.subtle.importKey('raw', await hkdf(key, 'keepwell account v1 mac'), { name: 'HMAC', hash: 'SHA-256' }, false, [use]);
// Every field the account key's holders rely on, so a folder holder can neither lower a PIN's work factors nor edit `retired`.
const accountMacInput = ({ keyId, vaultId, pin, retired }: AccountFields) =>
  fields('account', 1, keyId, vaultId, ...(pin ? [1, pin.kdf.alg, pin.kdf.memoryKiB, pin.kdf.iterations, pin.kdf.parallelism, pin.kdf.salt, pin.nonce, pin.sealed] : [0]), retired.length, ...retired);

/** `keys/account.json` with its MAC under the account key. */
export async function accountFileOf(key: Uint8Array, f: AccountFields): Promise<string> {
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', await accountMacKey(key, 'sign'), accountMacInput(f)));
  return JSON.stringify({ format: 1, keyId: f.keyId, vaultId: f.vaultId, pin: f.pin, retired: f.retired, mac: b64url(mac) });
}
async function signedBy(key: Uint8Array, a: Partial<AccountFields> & { mac?: unknown }): Promise<boolean> {
  const { vaultId, pin, retired, mac } = a;
  if (typeof a.keyId !== 'string' || typeof vaultId !== 'string' || typeof mac !== 'string' || !Array.isArray(retired) || !retired.every((r) => typeof r === 'string')) return false;
  if (pin !== null && (typeof pin !== 'object' || typeof pin?.kdf !== 'object' || pin.kdf === null)) return false;
  let given: Uint8Array<ArrayBuffer>;
  try {
    given = fromB64url(mac);
  } catch {
    return false;
  }
  return crypto.subtle.verify('HMAC', await accountMacKey(key, 'verify'), given, accountMacInput({ keyId: a.keyId, vaultId, pin, retired }));
}
const grantAad = (requestId: string, keyId: string, vaultId: string) => utf8(`keepwell pair v2\n${requestId}\n${keyId}\n${vaultId}`);
const GRANT_INFO = utf8('keepwell pair v2');

/**
 * Seals the account key then the vault key to the requesting device's public key with HPKE, and signs the grant
 * with the code's secret. `ephemeral` is fixed only for the spec vectors.
 */
export async function sealGrant(key: Uint8Array, vaultKey: Uint8Array, requestId: string, secret: Uint8Array, devicePub: Uint8Array<ArrayBuffer>, ephemeral?: CryptoKeyPair, members?: { text: string; joinedKey: Uint8Array }): Promise<string> {
  const keyId = await keyIdOf(key);
  const vaultId = await vaultIdOf(vaultKey);
  const plain = new Uint8Array(members ? 64 + JOINED_KEY : 64);
  plain.set(key);
  plain.set(vaultKey, 32);
  if (members) plain.set(members.joinedKey, 64);
  const sender = await sealTo({ to: devicePub, info: GRANT_INFO, ...(ephemeral ? { ephemeral } : {}) });
  const box = await sender.seal(plain, grantAad(requestId, keyId, vaultId));
  const fields = { requestId, keyId, vaultId, ephemeral: b64url(sender.enc), sealed: b64url(box), ...(members === undefined ? {} : { members: members.text }) };
  const mac = new Uint8Array(await crypto.subtle.sign('HMAC', await macKeyOf(secret), grantMac(fields)));
  return JSON.stringify({ format: members === undefined ? PAIRING_FORMAT : MEMBERS_FORMAT, ...fields, mac: b64url(mac) });
}

/** The account and vault keys from a grant, or null when the grant was not made by a device that read this request's code. */
export async function openGrant(text: string, requestId: string, secret: Uint8Array, own: CryptoKey): Promise<{ key: Uint8Array; vaultKey: Uint8Array; members?: { text: string; joinedKey: Uint8Array } } | null> {
  try {
    const g = JSON.parse(text) as { format?: unknown; requestId?: unknown; keyId?: unknown; vaultId?: unknown; ephemeral?: unknown; sealed?: unknown; mac?: unknown; members?: unknown };
    if ((g.format !== PAIRING_FORMAT && g.format !== MEMBERS_FORMAT) || g.requestId !== requestId) return null;
    const { keyId, vaultId, ephemeral, sealed, mac } = g;
    const members = g.format === MEMBERS_FORMAT ? g.members : undefined;
    if (g.format === MEMBERS_FORMAT && typeof members !== 'string') return null;
    if (typeof keyId !== 'string' || typeof vaultId !== 'string' || typeof ephemeral !== 'string' || typeof sealed !== 'string' || typeof mac !== 'string') return null;
    // The MAC first: nothing from the folder is used until it is known to come from a device that read the code.
    if (!(await crypto.subtle.verify('HMAC', await macKeyOf(secret), fromB64url(mac), grantMac({ requestId, keyId, vaultId, ephemeral, sealed, members: members as string | undefined })))) return null;
    const raw = await (await openFrom({ own, enc: fromB64url(ephemeral), info: GRANT_INFO }))?.open(fromB64url(sealed), grantAad(requestId, keyId, vaultId));
    if (raw?.length !== (typeof members === 'string' ? 64 + JOINED_KEY : 64)) return null;
    const [key, vaultKey] = [raw.slice(0, 32), raw.slice(32, 64)];
    return (await keyIdOf(key)) === keyId && (await vaultIdOf(vaultKey)) === vaultId ? { key, vaultKey, ...(typeof members === 'string' ? { members: { text: members, joinedKey: raw.slice(64) } } : {}) } : null;
  } catch {
    return null;
  }
}

export interface AccountDeps {
  /** The provider at the account folder, where every app's `keys/`, `pairing/` and `devices/` are shared. */
  readonly root: SyncProvider;
  /** The unsealed provider at the account folder, for a sealed store, which a rotation seals again file by file. */
  readonly raw: SyncProvider | undefined;
  readonly withToken: <T>(task: (token: string) => Promise<T>) => Promise<T>;
  readonly serial: <T>(task: () => Promise<T>) => Promise<T>;
  readonly deviceId: () => Promise<string>;
  readonly now: () => number;
  readonly keyStore: SyncKeyStore | undefined;
  /** This device's own storage, and the key in it that holds the biometric entry, which is sealed by hardware. */
  readonly kv: SyncKv;
  readonly biometricEntry: string;
  /** The key in `kv` naming the account key id this device last held, so a missing account file is noticed. */
  readonly heldKeyId: string;
  /** Keys in `kv`: this device's public key, its public signing key, the public keys it pinned, and a rotation it has not finished. */
  readonly devicePubEntry: string;
  readonly deviceSigEntry: string;
  readonly deviceIdsEntry: string;
  readonly pinsEntry: string;
  readonly rotationEntry: string;
  /** The key in `kv` a keep-keys sign-out sets, until the kept key has checked against an account file again. */
  readonly keptEntry: string;
  /** Clears what the device's `kv` holds of who it is in the account, as a default sign-out does, and leaves the sign-in. */
  readonly forgetDeviceState: () => Promise<void>;
  /** The key in `kv` holding the membership's founder as this device first read it, and the record versions it has accepted. */
  readonly membersEntry: string;
  /** The key in `kv` holding each area's rule and key number as this device last accepted them. */
  readonly areasEntry: string;
  /** The key in `kv` holding the policy this device last accepted. */
  readonly policyEntry: string;
  /** The key in `kv` holding the person links this device last accepted. */
  readonly peopleEntry: string;
  /** The key in `kv` listing every key id this device has seen retired, which no account file may name again. */
  readonly retiredEntry: string;
  /** The keys in `kv` holding the highest counter this device has read of each pin file. */
  readonly sharePinsEntry: string;
  readonly collectionPinsEntry: string;
  /** The key in `kv` naming the retired key whose pin files this device still owes a reseal under the current key. */
  readonly healEntry: string;
  /** What this device remembers of the sealed store's counters, for the copies a rotation makes. */
  readonly memory: SealMemory | undefined;
  /** The store's lock calls, where the store can refuse devices that are not members. */
  readonly storeLock: ((token: string) => SyncStoreLock) | undefined;
  /** The key in `kv` holding what this device owes a locked store, and the join secret it was paired with. */
  readonly lockEntry: string;
  /** What this device has seen of the Files key file and the Files list. */
  readonly filesFloors: FilesFloors;
}

type Account = AccountFields & { mac: unknown; rev: string };

/** The public keys this device trusts per device id, and keys a pairing code vouched for whose device id is not known yet. */
interface Pins {
  ids: Record<string, string>;
  /** The account key id each pin was last confirmed under: a pin from a retired key may move, as first sight would. */
  under: Record<string, string>;
  /** Keys this device approved a pairing for, read under the code's MAC, with when. */
  vouched: { pub: string; at: number }[];
  /** The signing key first seen beside each pinned public key, and that public key: a new device key starts it again. */
  sigs: Record<string, { pub: string; sig: string }>;
}
/** A roster entry as staging read it, which is all the commit re-signs under the new key. */
interface StagedEntry {
  name: string;
  pairedAt: number;
  pub: string;
  sig?: string;
  speaks?: string;
}

/** A rotation this device started and has not finished, kept in its own storage so a crash can resume it. */
interface Pending {
  from: string;
  to: string;
  rev: string;
  revoke: string[];
  retired: string[];
  pin: PinWrap | null;
  pinRemoved: boolean;
  /** The new vault key then the old one, under the new account key. */
  vaults: { nonce: string; sealed: string };
  /** The device keys this device had pinned before the rotation started: the only keys a handover is sealed to. */
  pins: Record<string, string>;
  /** The signing keys it had pinned then: the only ones signed again under the new key. Absent in a rotation an older version began. */
  sigs?: Record<string, { pub: string; sig: string }>;
  staged?: { reached: string[]; unreached: string[]; entries: Record<string, StagedEntry> };
}
const pendingAad = (to: string) => fields('rotation pending', to);
const pendingKey = async (key: Uint8Array) => aesKey(await hkdf(key, 'keepwell rotation v1 pending'));

// A document's file in a sealed path: `<file>` or `<app>/<file>`, never inside keepwell's own folders.
const RESERVED = new Set(['tombstones', 'streams', 'devices', 'keys', 'pairing', 'members', 'areas', 'moved', 'files-list', 'share-keys']);
const isDocument = (path: string) => {
  const parts = path.split('/');
  return parts.length === 1 || (parts.length === 2 && !RESERVED.has(parts[0] as string));
};

/** One account's deps, and what it keeps in memory between calls. */
interface Ctx extends AccountDeps {
  /** The vault key lives in memory only; a host that keeps it across restarts wraps it in hardware itself. */
  unlocked: { keyId: string; key: Uint8Array } | null;
  pending: { requestId: string; slot: string; secret: Uint8Array; keys: CryptoKeyPair; expiresAt: number; deviceName: string } | null;
  invite: { slot: string; secret: Uint8Array; expiresAt: number; options: SyncPairingOptions } | null;
  // Entries are read again only when their revision or edit time changed, so pinning on every call costs one listing.
  // The edit time counts too because a provider may number a recreated file's revisions from the start again.
  rosterCache: { keyId: string; files: Map<string, { seen: string; entry: RosterEntry | null }> } | null;
  upgraded: string | null;
  /** The key this device took from another device's rotation and the one it retired, until the pin files are sealed again. */
  heal: { newKey: Uint8Array; oldKey: Uint8Array } | null;
  pinnedAt: { keyId: string; at: number } | null;
}

const store = (c: Ctx): SyncKeyStore => {
  if (!c.keyStore) throw new TypeError('createSync needs a keyStore for the account key');
  return c.keyStore;
};
/** The `format` a JSON file states, read before anything in it is checked; undefined when it is not a JSON object. */
const formatOf = (bytes: Uint8Array): unknown => {
  try {
    const parsed: unknown = JSON.parse(fromUtf8(bytes));
    return parsed !== null && typeof parsed === 'object' ? (parsed as { format?: unknown }).format : undefined;
  } catch {
    return undefined;
  }
};
const read = (c: Ctx, name: string) => c.withToken((token) => c.root.read(token, name));
const write = (c: Ctx, name: string, text: string, ifRev: string | null) => c.withToken((token) => c.root.write(token, name, utf8(text), ifRev, c.now()));
const remove = (c: Ctx, name: string) => c.withToken((token) => c.root.remove(token, name));
// On a sealed store, the account folder as one key sees it; elsewhere the folder itself, since nothing there is sealed.
const under = (c: Ctx, key: Uint8Array): SyncProvider => (c.raw ? sealedProvider(c.raw, async () => key, undefined, c.memory) : c.root);
// Parsed only: nothing in it is trusted until `signedBy` checks it under the key it names.
const readAccount = async (c: Ctx): Promise<Account | null> => {
  const file = await read(c, ACCOUNT);
  if (!file) return null;
  let a: { format?: unknown; keyId?: unknown; vaultId?: unknown; pin?: unknown; retired?: unknown; mac?: unknown } = {};
  try {
    const parsed: unknown = JSON.parse(fromUtf8(file.bytes));
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) a = parsed;
  } catch {}
  if (isNewer('account-file', a.format)) throw updateNeeded('account-file', a.format, ACCOUNT);
  if (a.format !== 1 || typeof a.keyId !== 'string') throw new SyncError('unreadable', `${ACCOUNT} is not a version 1 account file`);
  return { keyId: a.keyId, vaultId: a.vaultId as string, pin: (a.pin ?? null) as PinWrap | null, retired: a.retired as string[], mac: a.mac, rev: file.rev };
};
const signed = async (key: Uint8Array, account: Account) => {
  if (!(await signedBy(key, account))) throw new SyncError('unreadable', `${ACCOUNT} is not signed by this account key`);
};
/** This device's key for the account, checked against the account's key id. */
const held = async (c: Ctx, keyId: string): Promise<Uint8Array | undefined> => {
  const key = await store(c).get(keyId);
  return key && (await keyIdOf(key)) === keyId ? key : undefined;
};
const mine = async (c: Ctx): Promise<string | null> => {
  const keyId = c.keyStore ? await c.kv.get(c.heldKeyId) : undefined;
  return keyId && (await held(c, keyId)) ? keyId : null;
};
const me = async (c: Ctx) => (await c.deviceId()).toLowerCase();
// Kept across restarts, unlike the process-wide set: a store that kept this device from a rotation's handover
// could otherwise replay the account file from before it, and the device would go on under the retired key.
const retiredHere = async (c: Ctx): Promise<string[]> => {
  try {
    const ids = JSON.parse((await c.kv.get(c.retiredEntry)) || '[]') as unknown;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
};
const retire = async (c: Ctx, ids: readonly unknown[] | undefined) => {
  noteRetired(ids);
  const known = await retiredHere(c);
  const added = (ids ?? []).filter((id): id is string => typeof id === 'string' && !known.includes(id));
  if (added.length > 0) await c.kv.set(c.retiredEntry, JSON.stringify([...known, ...added]));
};
const wasRetired = async (c: Ctx, keyId: string) => (await retiredHere(c)).includes(keyId);
// Pairing and recovery are the user's word that this key is the account's, so a claim that retired it is dropped.
const keep = async (c: Ctx, keyId: string, key: Uint8Array) => {
  await store(c).set(keyId, key);
  await c.kv.set(c.heldKeyId, keyId);
  await confirmKept(c);
  const known = await retiredHere(c);
  if (known.includes(keyId)) await c.kv.set(c.retiredEntry, JSON.stringify(known.filter((id) => id !== keyId)));
};

const isKept = async (c: Ctx) => !!(await c.kv.get(c.keptEntry));
// Only ever makes the device more careful: a missing or foreign account file reads `changed` again.
const confirmKept = async (c: Ctx) => {
  if (await isKept(c)) await c.kv.set(c.keptEntry, '');
};
// The account key id what the device holds under this storage key belongs to: the held key, or an unfinished setup's.
const ownerOf = async (c: Ctx): Promise<string | null> => {
  const heldId = await c.kv.get(c.heldKeyId);
  if (heldId) return heldId;
  const unfinished = c.keyStore ? await unfinishedSetup(c) : null;
  return unfinished ? keyIdOf(unfinished.key) : null;
};
// The same account: its file names the owner's key, retires it, is one this device saw retired, or ends its rotation.
const leadsTo = async (c: Ctx, owner: string, account: Account): Promise<boolean> => {
  if (account.keyId === owner || (Array.isArray(account.retired) && account.retired.includes(owner))) return true;
  if (await wasRetired(c, account.keyId)) return true;
  const pending = await readPending(c);
  return pending !== null && (pending.from === account.keyId || pending.to === account.keyId);
};
const belongsElsewhere = async (c: Ctx, account: Account): Promise<boolean> => {
  const owner = await ownerOf(c);
  return owner !== null && !(await leadsTo(c, owner, account));
};
// One account per storage key: another account's key comes in only after the device forgot the one before, so no
// key is left that nothing names, and the two accounts never see one device identity. A pairing in progress stays.
const forgetAccountMemory = (c: Ctx) => {
  c.unlocked = null;
  c.invite = null;
  c.rosterCache = null;
  c.upgraded = null;
  c.heal = null;
  c.pinnedAt = null;
};
const forgetDevice = async (c: Ctx): Promise<void> => {
  forgetAccountMemory(c);
  await deleteKeys(c);
  await c.forgetDeviceState();
};
// For a move, which writes its own entries first and deletes what they replaced only once nothing can undo it.
const dropKeys = async (c: Ctx, ids: Iterable<string>): Promise<void> => {
  forgetAccountMemory(c);
  await forgetSetup(c);
  if (c.keyStore) for (const id of ids) await c.keyStore.delete(id);
};
// A write under the device id tells the storage who this device is. A kept identity goes only to the account it was
// kept for: anywhere else the device has no id it may use until it pairs, recovers or sets up there.
const writerId = async (c: Ctx): Promise<string> => {
  if (await isKept(c)) {
    const owner = await ownerOf(c);
    const account = await readAccount(c);
    if (owner !== null && (!account || !(await leadsTo(c, owner, account)))) throw new SyncError('not-paired', 'this device kept its keys for another account: pair, recover or set up the account key here first, or sign out');
    await confirmKept(c);
  }
  return c.deviceId();
};
const takeUp = async (c: Ctx, account: Account): Promise<void> => {
  if (await belongsElsewhere(c, account)) await forgetDevice(c);
};

// Every id this device made keys under, so a sign-out finds them all even when the device id entry was lost.
const ownIdsOf = async (c: Ctx): Promise<string[]> => {
  try {
    const ids = JSON.parse((await c.kv.get(c.deviceIdsEntry)) || '[]') as unknown;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
};
const noteOwnId = async (c: Ctx) => {
  const id = await me(c);
  const known = await ownIdsOf(c);
  if (!known.includes(id)) await c.kv.set(c.deviceIdsEntry, JSON.stringify([...known, id]));
};
// This device's own key pair, which only a rotation's handover is sealed to.
const deviceKeyId = async (c: Ctx) => `device:${await me(c)}`;
const ownDeviceKey = async (c: Ctx): Promise<{ privateKey: CryptoKey; pub: string } | null> => {
  const pub = await c.kv.get(c.devicePubEntry);
  const d = pub ? await store(c).get(await deviceKeyId(c)) : undefined;
  if (!pub || d?.length !== 32) return null;
  try {
    return { privateKey: await importDeviceKey(d, pub), pub };
  } catch {
    return null;
  }
};
const keepDeviceKey = async (c: Ctx, pair?: CryptoKeyPair) => {
  const made = await newDeviceKey(pair);
  await noteOwnId(c);
  await store(c).set(await deviceKeyId(c), made.d);
  await c.kv.set(c.devicePubEntry, made.pub);
  // The others pin a signing key beside a device key, so a new device key is the one moment a signing key whose
  // private half is gone may be let go: the next use makes another, which they take at first sight.
  if (!(await signingKeyHeld(c))) await c.kv.set(c.deviceSigEntry, '');
  return { privateKey: made.privateKey, pub: made.pub };
};
// This device's signing key, made the first time it is needed and never replaced: other devices pin it.
const signKeyId = async (c: Ctx) => `sign:${await me(c)}`;
// The public half alone, which is all an entry needs: once made, publishing it reads nothing from the key store.
const ownSigningPub = async (c: Ctx): Promise<string> => {
  const sig = await c.kv.get(c.deviceSigEntry);
  if (sig) return sig;
  const made = await newSigningKey();
  await noteOwnId(c);
  // The key store first: a public key recorded without its private half could never sign.
  await store(c).set(await signKeyId(c), made.d);
  await c.kv.set(c.deviceSigEntry, made.sig);
  return made.sig;
};
// A key store that cannot produce the recorded key is an error, never a reason to make another: the others would
// go on checking against the one they pinned.
const readSigningKey = async (c: Ctx, sig: string): Promise<CryptoKey | null> => {
  const d = await store(c).get(await signKeyId(c));
  try {
    return d?.length === 32 ? await importSigningKey(d, sig) : null;
  } catch {
    return null;
  }
};
const signingKeyHeld = async (c: Ctx): Promise<boolean> => {
  const sig = await c.kv.get(c.deviceSigEntry);
  return !sig || (await readSigningKey(c, sig)) !== null;
};
const ownSigningKey = async (c: Ctx): Promise<CryptoKey> => {
  const key = await readSigningKey(c, await ownSigningPub(c));
  if (key) return key;
  throw new SyncError('unreadable', "this device's signing key is not in its key store");
};
const pinsOf = async (c: Ctx): Promise<Pins> => {
  try {
    const p = JSON.parse((await c.kv.get(c.pinsEntry)) || '{}') as Partial<Pins>;
    const vouched = Array.isArray(p.vouched) ? p.vouched.filter((v) => typeof v?.pub === 'string' && typeof v.at === 'number') : [];
    return { ids: bare(p.ids && typeof p.ids === 'object' ? p.ids : {}), under: bare(p.under && typeof p.under === 'object' ? p.under : {}), vouched, sigs: bare(p.sigs && typeof p.sigs === 'object' ? p.sigs : {}) };
  } catch {
    return { ids: bare(), under: bare(), vouched: [], sigs: bare() };
  }
};
// Pinned on every call, so a pin predates the loss it guards against: whoever learns the account key later can sign
// an entry, but cannot move a pin. A key already pinned to another id, or carried by two entries, is pinned to none.
// A pin moves only to a key this device approved in the last ten minutes, or when it was last confirmed under a
// retired key: an entry signed under the current one then carries what first sight would, since a device revoked
// with that retired key never held the current one. While a key this device approved is not on the roster yet, a
// first sight is held back, so a stolen device cannot sign another key into the new device's entry in that gap.
const pinRoster = async (c: Ctx, entries: readonly RosterEntry[], keyId: string): Promise<Pins> => {
  const pins = await pinsOf(c);
  const fresh = pins.vouched.filter((v) => Math.abs(c.now() - v.at) <= PAIRING_MS);
  let changed = fresh.length !== pins.vouched.length;
  pins.vouched = fresh;
  const taken = new Set(Object.values(pins.ids));
  const carried = new Map<string, number>();
  for (const e of entries) if (e.signed && e.pub !== undefined) carried.set(e.pub, (carried.get(e.pub) ?? 0) + 1);
  const awaited = pins.vouched.some((v) => !carried.has(v.pub));
  for (const e of entries) {
    if (!e.signed || e.pub === undefined) continue;
    if (pins.ids[e.id] === e.pub) {
      if (pins.under[e.id] !== keyId) {
        pins.under[e.id] = keyId;
        changed = true;
      }
      continue;
    }
    if (taken.has(e.pub) || carried.get(e.pub) !== 1) continue;
    const vouched = pins.vouched.some((v) => v.pub === e.pub);
    const open = pins.ids[e.id] === undefined || (pins.under[e.id] !== undefined && pins.under[e.id] !== keyId);
    if (!vouched && (!open || awaited)) continue;
    pins.ids[e.id] = e.pub;
    pins.under[e.id] = keyId;
    taken.add(e.pub);
    if (vouched) pins.vouched = pins.vouched.filter((v) => v.pub !== e.pub);
    changed = true;
  }
  // A signing key rides on its device key's pin: the first one seen beside a pinned device key is kept, and a later
  // one for the same device key is never taken, so whoever learns the account key afterwards cannot replace it.
  for (const e of entries) {
    if (!e.signed || e.pub === undefined || e.sig === undefined || pins.ids[e.id] !== e.pub) continue;
    if (pins.sigs[e.id]?.pub === e.pub) continue;
    pins.sigs[e.id] = { pub: e.pub, sig: e.sig };
    changed = true;
  }
  if (changed) await c.kv.set(c.pinsEntry, JSON.stringify(pins));
  return pins;
};
// The pin answers, never the entry: a signing key written over the entry later changes nothing a signature is checked against.
const pinnedSig = (pins: Pins, e: { id: string; pub: string | undefined }): string | undefined => {
  const pin = pins.sigs[e.id];
  return pin && e.pub !== undefined && pin.pub === e.pub && pins.ids[e.id] === e.pub ? pin.sig : undefined;
};
const pinOwn = async (c: Ctx, pub: string, keyId: string, sig: string) => {
  const pins = await pinsOf(c);
  const id = await me(c);
  pins.ids[id] = pub;
  pins.under[id] = keyId;
  pins.sigs[id] = { pub, sig };
  await c.kv.set(c.pinsEntry, JSON.stringify(pins));
};
// A pin fixed under the key held before stays fixed, unless the rotating device could not reach its id, since only
// such an id may pair again with a new key. An open pin stays open: its device may have paired again since.
const confirmPins = (pins: Pins, from: string | undefined, keyId: string, open: readonly string[]) => {
  for (const id of Object.keys(pins.ids)) {
    if (from !== undefined && pins.under[id] === from && !open.includes(id)) pins.under[id] = keyId;
  }
  return pins;
};
const unpin = async (c: Ctx, ids: readonly string[]) => {
  const pins = await pinsOf(c);
  for (const id of ids) {
    delete pins.ids[id];
    delete pins.under[id];
    delete pins.sigs[id];
  }
  await c.kv.set(c.pinsEntry, JSON.stringify(pins));
  return pins;
};
const rosterOf = async (c: Ctx, key: Uint8Array): Promise<RosterEntry[]> => {
  const via = under(c, key);
  const keyId = await keyIdOf(key);
  const before = c.rosterCache?.keyId === keyId ? c.rosterCache.files : new Map<string, { seen: string; entry: RosterEntry | null }>();
  const files = new Map<string, { seen: string; entry: RosterEntry | null }>();
  const out: RosterEntry[] = [];
  const seenOf = (f: { rev: string; modifiedAt: number }) => `${f.modifiedAt} ${f.rev}`;
  for (const listed of (await c.withToken((token) => via.list(token))).filter((e) => /^devices\/[^/]+\.json$/.test(e.name))) {
    let known = before.get(listed.name);
    if (known?.seen !== seenOf(listed)) {
      const file = await c.withToken((token) => via.read(token, listed.name));
      // Read and listing disagree when the file changed between them: keep nothing, so the next call reads again.
      known = { seen: file && seenOf(file) === seenOf(listed) ? seenOf(listed) : '', entry: file && (await readRosterEntry(listed.name, file.bytes, key)) };
    }
    files.set(listed.name, known);
    if (known.entry) out.push(known.entry);
  }
  c.rosterCache = { keyId, files };
  return out;
};
// Signed so a roster reader can tell an entry a paired device wrote from one planted by whoever holds the folder.
const enroll = async (c: Ctx, key: Uint8Array, name: string, pairedAt: number, pub: string) => {
  const id = await me(c);
  const sig = await ownSigningPub(c);
  await write(c, `devices/${id}.json`, await rosterEntryOf(key, { id, name, pairedAt, pub, sig, speaks: speaksText() }), (await read(c, `devices/${id}.json`))?.rev ?? null);
  await pinOwn(c, pub, await keyIdOf(key), sig);
};
// A device that paired before device keys or signing keys existed makes them the first time it uses the key, and
// signs them into its own entry, so the next rotation can reach it. An entry it did not sign stays as it is. The
// entry also says what this build reads, written again the first time the key is used after the app updates.
const upgrade = async (c: Ctx, key: Uint8Array, keyId: string) => {
  if (c.upgraded === keyId) return;
  const own = (await ownDeviceKey(c)) ?? (await keepDeviceKey(c));
  const sig = await ownSigningPub(c);
  await pinOwn(c, own.pub, keyId, sig);
  const path = `devices/${await me(c)}.json`;
  const file = await read(c, path);
  const entry = file && (await readRosterEntry(path, file.bytes, key));
  if (file && entry?.signed && (entry.pub !== own.pub || entry.sig !== sig || entry.speaks !== speaksText())) {
    try {
      await write(c, path, await rosterEntryOf(key, { ...entry, pub: own.pub, sig, speaks: speaksText() }), file.rev);
    } catch (e) {
      if (!(e instanceof SyncError && e.code === 'conflict')) throw e;
      return;
    }
  }
  c.upgraded = keyId;
};
const entryPath = (id: string) => {
  if (!/^[a-z0-9_-]{1,64}$/.test(id)) throw new SyncError('invalid-name', `${JSON.stringify(id)} is not a device id`);
  return `devices/${id}.json`;
};
const writeRecovery = async (c: Ctx, key: Uint8Array, vaultKey: Uint8Array): Promise<string> => {
  const code = crypto.getRandomValues(new Uint8Array(SECRET));
  const text = await sealRecovery(key, vaultKey, code, crypto.getRandomValues(new Uint8Array(12)));
  // Replacing the file stops the old code opening it. A conflict is not retried: the other device has already shown
  // its code, and overwriting the file would leave the user holding a code that opens nothing.
  try {
    await write(c, RECOVERY, text, (await read(c, RECOVERY))?.rev ?? null);
  } catch (e) {
    if (e instanceof SyncError && e.code === 'conflict') throw new SyncError('conflict', 'another device made a new recovery code at the same moment; that code is the one that works');
    throw e;
  }
  return group(toBase32(code));
};
// The vault lives in the account file, so the one create-only write that makes an account also makes its vault.
const accountFile = (key: Uint8Array, keyId: string, vaultId: string, pin: PinWrap | null, retired: string[] = []) => accountFileOf(key, { keyId, vaultId, pin, retired });
const mustUnlock = (c: Ctx, keyId: string): Uint8Array => {
  if (c.unlocked?.keyId !== keyId) throw new SyncError('locked', 'the vault is locked on this device');
  return c.unlocked.key;
};

/**
 * Takes the account's new key from this device's handover, or resolves null when there is none it can trust: no
 * device key, no handover, a sender it never pinned, or keys that are not the account's.
 */
const adopt = async (c: Ctx, account: Account): Promise<Uint8Array | null> => {
  const own = await ownDeviceKey(c);
  if (!own) return null;
  const id = await me(c);
  const pins = await pinsOf(c);
  const before = await c.kv.get(c.heldKeyId);
  const oldVaultKey = c.unlocked && c.unlocked.keyId === before ? c.unlocked.key : undefined;
  const open = async (keyId: string) => {
    const file = await read(c, handoverPath(keyId, id));
    const text = file && fromUtf8(file.bytes);
    const from = text && handoverSender(text);
    const senderPub = from ? pins.ids[from] : undefined;
    if (!text || !from || !senderPub) return null;
    const opened = await openHandover(text, { deviceId: id, own: own.privateKey, senderPub, oldVaultKey });
    return opened && { ...opened, from };
  };
  const opened = await open(account.keyId);
  if (!opened || opened.keyId !== account.keyId || !(await signedBy(opened.key, account))) return null;
  // Only a sender fixed under the key this device holds: an open pin may be a device revoked or left unreached
  // under a key this device moved past without a handover, as one that paired again did.
  if (!before || pins.under[opened.from] !== before) return null;
  if (opened.vaultKey && opened.vaultId !== account.vaultId) return null;
  // Another handover to this device that revokes the sender means two rotations disagree; neither is taken.
  for (const e of await c.withToken((token) => (c.raw ?? c.root).list(token))) {
    const m = /^keys\/handover\/([0-9a-f]{32})\/([a-z0-9_-]{1,64})\.json$/.exec(e.name);
    if (!m || m[2] !== id || m[1] === account.keyId) continue;
    if ((await open(m[1] as string))?.revoked.includes(opened.from)) return null;
  }
  const oldKey = before && before !== account.keyId ? await held(c, before) : undefined;
  await keep(c, account.keyId, opened.key);
  c.unlocked = opened.vaultKey ? { keyId: account.keyId, key: opened.vaultKey } : null;
  await retire(c, account.retired);
  // A revoked device keeps its own key pair, so its pin goes: a key change it signs later is refused.
  for (const r of opened.revoked) {
    delete pins.ids[r];
    delete pins.under[r];
    delete pins.sigs[r];
  }
  // Only a device that held the key this rotation retired knows every id left unreached since its pins were fixed;
  // one that skipped a rotation leaves all its pins open, so its next roster read confirms them as first sight would.
  confirmPins(pins, account.retired.at(-1) === before ? before : undefined, account.keyId, opened.unreached);
  await c.kv.set(c.pinsEntry, JSON.stringify(pins));
  await remove(c, handoverPath(account.keyId, id)).catch(() => undefined);
  // Old data opens from `keys/retired/`, so the device keeps nothing a copy of it could use on the old key alone.
  // Not sealed here: a sealed store asks for the key while this call is still answering that very question.
  // Kept in `kv` too, so a reseal that fails or is cut off by a restart is tried again at a later key check.
  if (oldKey && before) {
    c.heal = { newKey: opened.key, oldKey };
    await c.kv.set(c.healEntry, before);
  }
  if (before && before !== account.keyId) await store(c).delete(before);
  return opened.key;
};
const pinCounters = (c: Ctx) => {
  const of = (entry: string) => ({
    seen: async () => seenOf(await c.kv.get(entry)).counter,
    digest: async () => seenOf(await c.kv.get(entry)).digest,
    note: (counter: number, digest?: string) => c.kv.set(entry, seenText(counter, digest)),
  });
  return { sharePins: of(c.sharePinsEntry), collectionPins: of(c.collectionPinsEntry) };
};
/** The account's current key on this device, taking a rotated one first when this device has its handover. */
const current = async (c: Ctx, account: Account): Promise<Uint8Array | undefined> => {
  if (await wasRetired(c, account.keyId)) throw new SyncError('rolled-back', `${ACCOUNT} names a key this device has seen retired`);
  // A file that does not retire the key this device holds is a rollback or a fork, never the account's next key.
  const mineId = c.keyStore ? await c.kv.get(c.heldKeyId) : undefined;
  if (mineId && mineId !== account.keyId && !(Array.isArray(account.retired) && account.retired.includes(mineId))) return undefined;
  // Kept even when this device cannot check the file, as when its handover never came: going back to the held key
  // would be the rollback. Only this device's own key is kept that way, and pairing again clears it.
  if (mineId && mineId !== account.keyId && !(await wasRetired(c, mineId))) await c.kv.set(c.retiredEntry, JSON.stringify([...(await retiredHere(c)), mineId]));
  const key = (await held(c, account.keyId)) ?? (await adopt(c, account)) ?? undefined;
  if (key && c.keyStore && (await c.kv.get(c.heldKeyId)) !== account.keyId && (await signedBy(key, account))) {
    // Another sync on this device, sharing its key store, took the new key first.
    await c.kv.set(c.heldKeyId, account.keyId);
    await remove(c, handoverPath(account.keyId, await me(c))).catch(() => undefined);
  }
  return key;
};
/** Seals again the pin files left under a key a rotation retired, until that has been tried to the end once; never a reason to refuse the key. */
const healPins = async (c: Ctx, key: Uint8Array, account: Account): Promise<void> => {
  const owed = await c.kv.get(c.healEntry);
  if (!owed && !c.heal) return;
  try {
    let pair = c.heal;
    if (!pair && owed) {
      // The device restarted, or the first try failed: the retired key comes back from the account's own record of them.
      const file = await read(c, retiredPath(account.keyId));
      const vaultKey = c.unlocked?.keyId === account.keyId ? c.unlocked.key : undefined;
      const retired = file && (await openRetired(file.bytes, key, vaultKey));
      if (!retired) return;
      const at = retired.ids.indexOf(owed);
      pair = at < 0 ? null : { newKey: key, oldKey: retired.accounts[at] as Uint8Array };
    }
    if (pair) await resealPins(c, pair.newKey, pair.oldKey, pinCounters(c));
    c.heal = null;
    await c.kv.set(c.healEntry, '');
  } catch {
    // Still owed: the next key check tries again.
  }
};
const mustHold = async (c: Ctx): Promise<{ key: Uint8Array; keyId: string; account: Account }> => {
  const account = await readAccount(c);
  const key = account ? await current(c, account) : undefined;
  if (!key || !account) throw new SyncError('not-paired', 'this device does not hold the account key');
  await signed(key, account);
  await confirmKept(c);
  await retire(c, account.retired);
  await upgrade(c, key, account.keyId);
  await pinRoster(c, await rosterOf(c, key), account.keyId);
  c.pinnedAt = { keyId: account.keyId, at: c.now() };
  // A rotation by a device that knows no pin files leaves them under the key just retired. This device seals again the
  // ones it has read, so devices that have not, and ones paired later, can open them. Never a reason to refuse the key.
  await healPins(c, key, account);
  return { key, keyId: account.keyId, account };
};

const savePending = (c: Ctx, p: Pending) => c.kv.set(c.rotationEntry, JSON.stringify(p));
const readPending = async (c: Ctx): Promise<Pending | null> => {
  try {
    const text = await c.kv.get(c.rotationEntry);
    const p = text ? (JSON.parse(text) as Pending) : null;
    return p && { ...p, pins: p.pins ?? {} };
  } catch {
    return null;
  }
};
// What a rotation left in the folder under its new key id before it lost the race, and the new key itself.
const abandon = async (c: Ctx, p: Pending, newKey: Uint8Array | undefined) => {
  for (const e of await c.withToken((token) => c.root.list(token))) if (e.name.startsWith(`keys/handover/${p.to}/`) || e.name === retiredPath(p.to)) await remove(c, e.name);
  if (newKey && c.raw) {
    const fresh = under(c, newKey);
    for (const e of await c.withToken((token) => fresh.list(token))) if (!e.name.startsWith('keys/') && !e.name.startsWith('pairing/') && !isFilesPath(e.name)) await c.withToken((token) => fresh.remove(token, e.name));
  }
  await store(c).delete(p.to);
  await c.kv.set(c.rotationEntry, '');
};
const stage = async (c: Ctx, p: Pending, keys: { oldKey: Uint8Array; newKey: Uint8Array; oldVault: Uint8Array; newVault: Uint8Array }) => {
  const { oldKey, newKey, oldVault, newVault } = keys;
  const own = (await ownDeviceKey(c)) ?? (await keepDeviceKey(c));
  const id = await me(c);

  // Read before any handover appears, so the revoked device cannot answer the first sign of a rotation with a file
  // the retired key then trusts. The locked files found are the only ones a retired key opens from now on.
  const lockedFiles = new Set<string>();
  const note = async (path: string, bytes: Uint8Array) => {
    if (isDocument(path) && LOCKED_MAGIC.every((b, i) => bytes[i] === b)) lockedFiles.add(hex(await sha256(new Uint8Array(bytes))));
  };
  // A sealed store holds nothing the old key may still open once the rotation finishes, so every file moves, but
  // Files, which their own keys seal. What lands under the old key after this copy is never carried over: it may be
  // the revoked device's.
  const from = under(c, oldKey);
  const to = under(c, newKey);
  for (const e of await c.withToken((token) => from.list(token))) {
    if (e.name.startsWith('keys/') || e.name.startsWith('pairing/') || e.name.startsWith('devices/') || isFilesPath(e.name) || (!c.raw && !isDocument(e.name))) continue;
    const file = await c.withToken((token) => from.read(token, e.name));
    if (!file) continue;
    await note(e.name, file.bytes);
    if (c.raw) await copyInto(c, to, e.name, file);
  }
  const earlier = p.retired.length > 1 ? await read(c, retiredPath(p.from)) : null;
  const before = earlier ? await openRetired(earlier.bytes, oldKey, oldVault) : null;
  const nonces = () => crypto.getRandomValues(new Uint8Array(12));
  const retiredText = await sealRetired(newKey, newVault, { ids: [...(before?.ids ?? []), p.from], accounts: [...(before?.accounts ?? []), oldKey], vaults: [...(before?.vaults ?? []), oldVault], files: [...lockedFiles] }, [nonces(), nonces(), nonces()]);
  await write(c, retiredPath(p.to), retiredText, (await read(c, retiredPath(p.to)))?.rev ?? null);

  // Sealed only to a key pinned before this rotation began: one first seen now may be the revoked device's.
  const reached: string[] = [];
  const unreached: string[] = [];
  const entries: Record<string, StagedEntry> = {};
  const ownSig = await ownSigningPub(c);
  const sigPins: Pins = { ids: bare(p.pins), under: bare(), vouched: [], sigs: bare(p.sigs ?? {}) };
  for (const e of await rosterOf(c, oldKey)) {
    if (p.revoke.includes(e.id) || !e.signed) continue;
    if (e.id === id) {
      entries[id] = { name: e.name, pairedAt: e.pairedAt, pub: own.pub, sig: ownSig, speaks: speaksText() };
      continue;
    }
    if (e.pub === undefined || p.pins[e.id] !== e.pub) {
      unreached.push(e.id);
      continue;
    }
    reached.push(e.id);
    // Only a signing key this device had pinned is signed again under the new key, as with the device key itself.
    const sig = pinnedSig(sigPins, e);
    entries[e.id] = { name: e.name, pairedAt: e.pairedAt, pub: e.pub, ...(sig === undefined ? {} : { sig }), ...(e.speaks === undefined ? {} : { speaks: e.speaks }) };
  }
  // Each handover names the unreached ids, so its receiver keeps every other pin fixed under the new key.
  for (const rid of reached) {
    const text = await sealHandover({ deviceId: rid, from: id, revoked: p.revoke, unreached, key: newKey, vaultKey: newVault, oldVaultKey: oldVault, devicePub: (entries[rid] as StagedEntry).pub, sender: own.privateKey });
    await write(c, handoverPath(p.to, rid), text, (await read(c, handoverPath(p.to, rid)))?.rev ?? null);
  }
  p.staged = { reached, unreached, entries };
  await savePending(c, p);
};
// Writes a file under the new key unless the same bytes are there; repeating it after a crash writes nothing twice.
const copyInto = async (c: Ctx, to: SyncProvider, name: string, file: { bytes: Uint8Array; modifiedAt: number }) => {
  const there = await c.withToken((token) => to.read(token, name));
  if (there && there.bytes.length === file.bytes.length && there.bytes.every((b, i) => b === file.bytes[i])) return;
  await c.withToken((token) => to.write(token, name, new Uint8Array(file.bytes), there?.rev ?? null, file.modifiedAt));
};
const filesStore = (c: Ctx): FilesKeyStore => ({ provider: c.root, withToken: c.withToken, now: c.now, floors: c.filesFloors });
const finish = async (c: Ctx, p: Pending, keys: { oldKey: Uint8Array | undefined; newKey: Uint8Array; newVault: Uint8Array }): Promise<SyncRevocation> => {
  const { oldKey, newKey, newVault } = keys;
  await c.kv.set(c.heldKeyId, p.to);
  await retire(c, p.retired);
  const pins = await unpin(c, p.revoke);
  // Fixed pins but an unreached device's stay fixed under the new key: a device stolen later holds that key too.
  confirmPins(pins, p.from, p.to, p.staged?.unreached ?? []);
  await c.kv.set(c.pinsEntry, JSON.stringify(pins));
  c.unlocked = { keyId: p.to, key: newVault };
  const own = (await ownDeviceKey(c)) ?? (await keepDeviceKey(c));
  const id = await me(c);
  const to = under(c, newKey);
  // Only what staging read is signed again: an entry planted since, or one whose key was not pinned, stays unsigned.
  for (const r of p.revoke) {
    const path = `devices/${r}.json`;
    if (await c.withToken((token) => to.read(token, path))) await c.withToken((token) => to.remove(token, path));
  }
  for (const [eid, e] of Object.entries(p.staged?.entries ?? {})) {
    const path = `devices/${eid}.json`;
    const text = await rosterEntryOf(newKey, { id: eid, name: e.name, pairedAt: e.pairedAt, pub: eid === id ? own.pub : e.pub, sig: e.sig, speaks: e.speaks });
    await c.withToken(async (token) => to.write(token, path, utf8(text), (await to.read(token, path))?.rev ?? null, c.now()));
  }
  const raw = c.raw;
  if (raw && oldKey) {
    const from = under(c, oldKey);
    const oldKeys = await sealKeysOf(oldKey);
    for (const e of await c.withToken((token) => from.list(token))) {
      if (e.name.startsWith('keys/') || e.name.startsWith('pairing/') || isFilesPath(e.name)) continue;
      if (isDocument(e.name)) await c.withToken(async (token) => raw.write(token, await sealName(oldKeys, e.name), new Uint8Array(RETIRED_MARK), e.rev, c.now())).catch(() => undefined);
      else await c.withToken((token) => from.remove(token, e.name));
    }
  }
  for (const e of await c.withToken((token) => c.root.list(token))) {
    const stale = (e.name.startsWith('keys/handover/') && !e.name.startsWith(`keys/handover/${p.to}/`)) || (e.name.startsWith('keys/retired/') && e.name !== retiredPath(p.to));
    if (stale) await remove(c, e.name);
  }
  let recoveryCode: string;
  try {
    recoveryCode = await writeRecovery(c, newKey, newVault);
  } catch (e) {
    if (!(e instanceof SyncError && e.code === 'conflict')) throw e;
    recoveryCode = await writeRecovery(c, newKey, newVault);
  }
  // The Files key was readable to every device holding the old account key, the revoked ones included.
  if (oldKey) await carryFilesKey(filesStore(c), newKey, oldKey);
  if (oldKey) await resealPins(c, newKey, oldKey);
  await c.kv.set(c.rotationEntry, '');
  if (oldKey) await store(c).delete(p.from);
  c.upgraded = p.to;
  // The founder's record was bound under the old key, which a device that reads it first no longer holds. Left
  // unbound on any failure, reading the roster included: the rotation is done, and the next renewal binds it.
  try {
    await bindFounder(await memberDeps(c));
  } catch {}
  return { recoveryCode, revoked: p.revoke, reached: p.staged?.reached ?? [], unreached: p.staged?.unreached ?? [], pinRemoved: p.pinRemoved };
};
const retiredAccountKeys = (c: Ctx) => async (): Promise<Uint8Array[]> => (await retiredKeys(c)).keys.map((k) => k.accountKey).reverse();
const rotate = async (c: Ctx, p: Pending): Promise<SyncRevocation> => {
  const newKey = await held(c, p.to);
  const oldKey = await held(c, p.from);
  let vaults: Uint8Array | null = null;
  try {
    if (newKey) vaults = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(p.vaults.nonce), additionalData: pendingAad(p.to) }, await pendingKey(newKey), fromB64url(p.vaults.sealed)));
  } catch {}
  if (!newKey || vaults?.length !== 64) {
    await abandon(c, p, newKey);
    throw new SyncError('conflict', 'the unfinished key change on this device can no longer be completed; start it again');
  }
  const newVault = vaults.slice(0, 32);
  const oldVault = vaults.slice(32);
  const account = await readAccount(c);
  if (account?.keyId === p.from && account.rev === p.rev && oldKey) {
    await stage(c, p, { oldKey, newKey, oldVault, newVault });
    try {
      await write(c, ACCOUNT, await accountFile(newKey, p.to, await vaultIdOf(newVault), p.pin, p.retired), p.rev);
    } catch (e) {
      if (!(e instanceof SyncError && e.code === 'conflict')) throw e;
      await abandon(c, p, newKey);
      throw new SyncError('conflict', 'another device changed the account key or its PIN at the same moment; try again');
    }
  } else if (account?.keyId !== p.to || !(await signedBy(newKey, account))) {
    await abandon(c, p, newKey);
    throw new SyncError('conflict', 'another device changed the account key first; try again');
  }
  return finish(c, p, { oldKey, newKey, newVault });
};

const keyStatus = async (c: Ctx): Promise<SyncKeyStatus> => {
  const status = await statusOf(c);
  if (status === 'paired' || status === 'rotated') await confirmKept(c);
  return status;
};
const statusOf = async (c: Ctx): Promise<SyncKeyStatus> => {
  const own = await mine(c);
  let account: Account | null;
  try {
    account = await readAccount(c);
  } catch (e) {
    if (own) return 'changed';
    throw e;
  }
  // Kept keys not yet confirmed may meet another account here, which this device then joins as a new device.
  const kept = await isKept(c);
  // A device that holds a key never reads a missing or foreign file as an invitation to set up again.
  if (!account) return own && !kept ? 'changed' : 'unset';
  if (kept && (await belongsElsewhere(c, account))) return 'unpaired';
  // A device that has moved past that key holds a newer one, so to it the file is a changed account.
  if (await wasRetired(c, account.keyId)) return own === account.keyId ? 'rotated' : 'changed';
  const key = await current(c, account);
  if (key) return (await signedBy(key, account)) ? 'paired' : 'changed';
  if (own) return Array.isArray(account.retired) && account.retired.includes(own) ? 'rotated' : 'changed';
  return 'unpaired';
};
// A setup the account file was written for but that has not stored its recovery file yet keeps both of its keys here,
// so calling setup again finishes it: the vault key is otherwise held in memory only, and nothing could recover it.
const setupKeyId = (c: Ctx) => `${c.heldKeyId}:setup-key`;
const setupVaultId = (c: Ctx) => `${c.heldKeyId}:setup-vault`;
const unfinishedSetup = async (c: Ctx): Promise<{ key: Uint8Array; vaultKey: Uint8Array } | null> => {
  const [key, vaultKey] = await Promise.all([store(c).get(setupKeyId(c)), store(c).get(setupVaultId(c))]);
  return key && vaultKey ? { key, vaultKey } : null;
};
const dropSetup = async (c: Ctx, keyId?: string) => {
  await store(c).delete(setupKeyId(c));
  await store(c).delete(setupVaultId(c));
  if (keyId) await store(c).delete(keyId);
};
const setUpAccountKey = async (c: Ctx, deviceName: string): Promise<string> => {
  if (await isKept(c)) {
    const found = await readAccount(c);
    if (!found) await forgetDevice(c);
    else if (await belongsElsewhere(c, found)) throw new SyncError('already-set-up', 'another account is set up in this folder: pair this device or recover it with that account\'s code');
  }
  const own = await mine(c);
  const unfinished = await unfinishedSetup(c);
  if (own && (!unfinished || (await keyIdOf(unfinished.key)) !== own)) {
    if (unfinished) await dropSetup(c);
    throw new SyncError('already-set-up', `this device holds an account key for this folder; restore ${ACCOUNT} rather than make another`);
  }
  const { key, vaultKey } = unfinished ?? { key: crypto.getRandomValues(new Uint8Array(32)), vaultKey: crypto.getRandomValues(new Uint8Array(32)) };
  const keyId = await keyIdOf(key);
  if (!unfinished) {
    await store(c).set(setupKeyId(c), key);
    await store(c).set(setupVaultId(c), vaultKey);
  }
  const vaultId = await vaultIdOf(vaultKey);
  let account = await readAccount(c);
  if (!account) {
    try {
      await write(c, ACCOUNT, await accountFile(key, keyId, vaultId, null), null);
    } catch (e) {
      // The write may have landed and its answer been lost, which the file itself tells: it names this key or it does not.
      const found = await readAccount(c).then(
        (a) => ({ a }),
        () => null,
      );
      // Not knowing leaves the keys in place for the next call to settle; knowing it did not land is the failure it looks like.
      if (!found) throw e;
      if (!found.a) {
        await dropSetup(c);
        throw e;
      }
      account = found.a;
    }
    account ??= await readAccount(c);
  }
  if (!account || account.keyId !== keyId || account.vaultId !== vaultId || !(await signedBy(key, account))) {
    await dropSetup(c);
    throw new SyncError('already-set-up', 'another device already set up this account key');
  }
  await keep(c, keyId, key);
  c.unlocked = { keyId, key: vaultKey };
  const device = (await ownDeviceKey(c)) ?? (await keepDeviceKey(c));
  await enroll(c, key, deviceName, c.now(), device.pub);
  c.upgraded = keyId;
  const code = await writeRecovery(c, key, vaultKey);
  await dropSetup(c);
  return code;
};
const recoverAccountKey = async (c: Ctx, code: string, deviceName: string): Promise<void> => {
  const account = await readAccount(c);
  const keyId = account?.keyId ?? null;
  const file = await read(c, RECOVERY);
  const bytes = fromBase32(code, SECRET);
  if (!account || keyId === null || !file) throw new SyncError('not-paired', 'this account has no recovery file');
  if (!bytes) throw new SyncError('wrong-code', 'a recovery code is 26 characters');
  let key: Uint8Array | null = null;
  let vaultKey: Uint8Array | null = null;
  let vaultId: unknown;
  const stated = formatOf(file.bytes);
  if (isNewer('recovery-file', stated)) throw updateNeeded('recovery-file', stated, RECOVERY);
  try {
    // Both ids are bound as associated data, so a file sealed for another account does not open.
    const r = JSON.parse(fromUtf8(file.bytes)) as { format?: unknown; vaultId?: unknown; nonce?: string; sealed?: string };
    vaultId = r.vaultId;
    if (r.format === 1 && typeof vaultId === 'string' && r.nonce && r.sealed) {
      const raw = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64url(r.nonce), additionalData: recoveryAad(keyId, vaultId) }, await aesKey(await hkdf(bytes, 'keepwell recovery v1')), fromB64url(r.sealed)));
      [key, vaultKey] = [raw.slice(0, 32), raw.slice(32)];
    }
  } catch {}
  if (!key || !vaultKey || (await keyIdOf(key)) !== keyId || (await vaultIdOf(vaultKey)) !== vaultId) throw new SyncError('wrong-code', 'the recovery code does not open this account key');
  await signed(key, account);
  if (account.vaultId !== vaultId) throw new SyncError('wrong-code', "the recovery file's vault is not this account's");
  await takeUp(c, account);
  await keep(c, keyId, key);
  c.unlocked = { keyId, key: vaultKey };
  // The install's own device key stays, so the devices that pinned it still reach this one.
  const own = (await ownDeviceKey(c)) ?? (await keepDeviceKey(c));
  await enroll(c, key, deviceName, c.now(), own.pub);
  await pinRoster(c, await rosterOf(c, key), keyId);
  c.upgraded = keyId;
};
// An invite's slot comes from its secret alone, so an earlier try of the same invite may have left its request there:
// this device replaces it, unless a grant shows the invite was already used.
const writeRequest = async (c: Ctx, slot: string, text: string, invite: boolean): Promise<void> => {
  const name = `pairing/${slot}.req`;
  try {
    await write(c, name, text, null);
  } catch (e) {
    if (!invite || !(e instanceof SyncError && e.code === 'conflict')) throw e;
    if (await read(c, `pairing/${slot}.grant`)) throw new SyncError('conflict', 'this invite was already used by a device');
    await write(c, name, text, (await read(c, name))?.rev ?? null);
  }
};
const requestPairing = async (c: Ctx, deviceName: string, invite?: string, sealName = false): Promise<SyncPairingRequest> => {
  const parts = invite === undefined ? null : splitInvite(invite);
  if (invite !== undefined && !parts) throw new SyncError('wrong-code', 'an invite code is 36 characters');
  // A new request replaces the one this device was waiting on, whose secret is about to be forgotten.
  const old = c.pending;
  c.pending = null;
  if (old) await c.withToken((token) => c.root.remove(token, `pairing/${old.slot}.req`));
  const secret = parts?.secret ?? crypto.getRandomValues(new Uint8Array(SECRET));
  // Extractable, because once paired this pair is the device key, whose scalar goes to the key store.
  const keys = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  const pub = new Uint8Array(await crypto.subtle.exportKey('raw', keys.publicKey));
  const requestId = await requestIdOf(pub);
  const devicePub = b64url(pub);
  const createdAt = c.now();
  // The MAC covers the stand-in, not the sealed name, which sits outside it as the format's rules ask; its own
  // authentication is the AES-GCM tag under the code's secret.
  const fields = { requestId, devicePub, deviceName: sealName ? SEALED_NAME_STAND_IN : deviceName, createdAt };
  const mac = b64url(new Uint8Array(await crypto.subtle.sign('HMAC', await macKeyOf(secret), requestMac(fields))));
  const sealedName = sealName ? { sealedName: await sealRequestName(secret, fields, deviceName) } : {};
  const slot = parts ? await inviteSlot(secret) : requestId;
  await writeRequest(c, slot, JSON.stringify({ format: PAIRING_FORMAT, ...fields, mac, ...sealedName }), parts !== null);
  // The secret and private key stay in memory only: a request outlives neither a restart nor ten minutes.
  c.pending = { requestId, slot, secret, keys, expiresAt: createdAt + PAIRING_MS, deviceName };
  if (invite !== undefined) return { code: invite, expiresAt: c.pending.expiresAt };
  const code = new Uint8Array(REQUEST_ID + SECRET);
  code.set(fromHex(requestId));
  code.set(secret, REQUEST_ID);
  return { code: group(toBase32(code)), expiresAt: c.pending.expiresAt };
};
const checkPairing = async (c: Ctx): Promise<'waiting' | 'paired'> => {
  const p = c.pending;
  if (!p) throw new SyncError('expired', 'no pairing request is waiting on this device');
  const grant = await read(c, `pairing/${p.slot}.grant`);
  if (!grant) {
    if (c.now() <= p.expiresAt) return 'waiting';
    c.pending = null;
    await c.withToken((token) => c.root.remove(token, `pairing/${p.slot}.req`));
    throw new SyncError('expired', 'the pairing request expired before another device approved it');
  }
  const opened = await openGrant(fromUtf8(grant.bytes), p.requestId, p.secret, p.keys.privateKey);
  // A grant that fails is left for the next check: it may be a forgery beside a real grant still to come.
  const granted = formatOf(grant.bytes);
  if (!opened && isNewer('pairing', granted)) throw updateNeeded('pairing', granted, 'the pairing grant');
  if (!opened) throw new SyncError('wrong-code', 'the pairing grant was not made by a device that read this code');
  const { key, vaultKey, members } = opened;
  const keyId = await keyIdOf(key);
  const account = await readAccount(c);
  if (account?.keyId !== keyId) throw new SyncError('wrong-code', 'the granted key is not this account key');
  await signed(key, account);
  if (account.vaultId !== (await vaultIdOf(vaultKey))) throw new SyncError('wrong-code', "the granted vault key is not this account's");
  await takeUp(c, account);
  await keep(c, keyId, key);
  c.unlocked = { keyId, key: vaultKey };
  c.pending = null;
  // A locked store serves this device on the approver's pass until it is a member, and the pass is keyed by this.
  if (members !== undefined && c.storeLock) {
    const join = { secret: (await lockJoinSecret(members.joinedKey)).secret, until: c.now() + PASS_MS };
    await noteLock(c, (n) => ({ ...n, join }));
  }
  for (const f of [`pairing/${p.slot}.grant`, `pairing/${p.slot}.req`]) await c.withToken((token) => c.root.remove(token, f));
  // The approver read this key under the code's MAC, so it is the one key a rotation will seal to.
  const own = await keepDeviceKey(c, p.keys);
  await enroll(c, key, p.deviceName, c.now(), own.pub);
  await pinRoster(c, await rosterOf(c, key), keyId);
  c.upgraded = keyId;
  // The founder the approving device trusts, read under the code's MAC, before this device reads one from the folder.
  if (members !== undefined) {
    const { admit } = await adoptVouched({ load: () => c.kv.get(c.membersEntry), save: (text) => c.kv.set(c.membersEntry, text) }, members.text);
    if (admit) {
      const [deviceId, sig] = [await me(c), await ownSigningPub(c)];
      const mac = b64url(new Uint8Array(await crypto.subtle.sign('HMAC', await hmacKey(b64url(members.joinedKey), 'sign'), joinedMac(p.slot, deviceId, sig))));
      await write(c, joinedPath(p.slot), JSON.stringify({ format: 1, deviceId, sig, mac }), (await read(c, joinedPath(p.slot)))?.rev ?? null);
    }
  }
  return 'paired';
};
const approvePairing = async (c: Ctx, code: string, options: SyncPairingOptions): Promise<{ deviceName: string }> => {
  const bytes = fromBase32(code, REQUEST_ID + SECRET);
  if (!bytes) throw new SyncError('wrong-code', 'a pairing code is 39 characters');
  const requestId = hex(bytes.slice(0, REQUEST_ID));
  mustUnlock(c, (await mustHold(c)).keyId);
  const file = await read(c, `pairing/${requestId}.req`);
  if (!file) throw new SyncError('expired', 'no pairing request has this code');
  return grantRequest(c, file.bytes, requestId, bytes.slice(REQUEST_ID), requestId, options);
};
/**
 * Checks a request against the secret and writes the grant beside it. With an invite the code names no request id,
 * so the id is the request's own, and its device key is trusted on the secret alone.
 */
const grantRequest = async (c: Ctx, text: Uint8Array, expectedId: string | null, secret: Uint8Array, slot: string, options: SyncPairingOptions): Promise<{ deviceName: string }> => {
  const { key, keyId } = await mustHold(c);
  const members = await memberDeps(c);
  const founded = await mayApprove(members, options.admit, options);
  // The new device gets the vault key too, so it never needs the PIN.
  const vaultKey = mustUnlock(c, keyId);
  let req: { format?: unknown; requestId?: unknown; devicePub?: unknown; deviceName?: unknown; createdAt?: unknown; mac?: unknown; sealedName?: unknown };
  try {
    const parsed: unknown = JSON.parse(fromUtf8(text));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new TypeError('not an object');
    req = parsed;
  } catch {
    throw new SyncError('wrong-code', 'the pairing request is damaged');
  }
  const { requestId, devicePub, deviceName, createdAt, mac } = req;
  if (req.format === 1) throw otherOutdated('the new device runs an older keepwell: update it, then pair again');
  if (isNewer('pairing', req.format)) throw updateNeeded('pairing', req.format, 'the pairing request');
  if (req.format !== PAIRING_FORMAT || typeof requestId !== 'string' || (expectedId !== null && requestId !== expectedId) || typeof devicePub !== 'string' || typeof deviceName !== 'string' || typeof createdAt !== 'number' || typeof mac !== 'string') throw new SyncError('wrong-code', 'the pairing request is damaged');
  let macBytes: Uint8Array<ArrayBuffer>;
  let pubBytes: Uint8Array<ArrayBuffer>;
  try {
    [macBytes, pubBytes] = [fromB64url(mac), fromB64url(devicePub)];
  } catch {
    throw new SyncError('wrong-code', 'the pairing request is damaged');
  }
  // The public key is trusted only once the code's secret checks it: whoever holds the folder could swap it.
  if (!(await crypto.subtle.verify('HMAC', await macKeyOf(secret), macBytes, requestMac({ requestId, devicePub, deviceName, createdAt })))) throw new SyncError('wrong-code', 'the pairing request does not match this code');
  // Whoever saw the code could re-sign a swapped key; the id it hashes to is what they cannot match.
  if ((await requestIdOf(pubBytes)) !== requestId) throw new SyncError('wrong-code', "the pairing request's device key does not match this code");
  if (Math.abs(c.now() - createdAt) > PAIRING_MS) throw new SyncError('expired', 'the pairing request is more than ten minutes old');
  // A name that does not open leaves the MAC's own, which is only ever shown, never trusted for anything.
  const shown = (await openRequestName(secret, { requestId, devicePub, createdAt }, req.sealedName)) ?? deviceName;
  const vouch = founded ? await vouchFor(members, options.admit !== undefined) : undefined;
  const joinedKey = crypto.getRandomValues(new Uint8Array(JOINED_KEY));
  // Before the grant, so a store that refuses the pass leaves no grant for a device it would then turn away.
  if (vouch !== undefined) await passToStore(c, joinedKey);
  const grant = await sealGrant(key, vaultKey, requestId, secret, pubBytes, undefined, vouch === undefined ? undefined : { text: vouch, joinedKey });
  await write(c, `pairing/${slot}.grant`, grant, (await read(c, `pairing/${slot}.grant`))?.rev ?? null);
  // The request carries no device id, so the key waits here until a roster entry names one.
  const pins = await pinsOf(c);
  pins.vouched = [...pins.vouched.filter((v) => v.pub !== devicePub), { pub: devicePub, at: c.now() }].slice(-16);
  await c.kv.set(c.pinsEntry, JSON.stringify(pins));
  if (options.admit !== undefined) await planAdmission(members, slot, b64url(joinedKey), options.admit, options);
  return { deviceName: shown };
};
const startInvite = async (c: Ctx, joinCode: string, options: SyncPairingOptions): Promise<SyncInvite> => {
  const { keyId } = await mustHold(c);
  mustUnlock(c, keyId);
  await mayApprove(await memberDeps(c), options.admit, options);
  const secret = crypto.getRandomValues(new Uint8Array(SECRET));
  const parts = splitInvite(joinCode + toBase32(secret));
  if (!parts) throw new SyncError('wrong-code', "the account server's join code is 10 characters");
  c.invite = { slot: await inviteSlot(secret), secret, expiresAt: c.now() + PAIRING_MS, options };
  return { code: group(parts.joinCode + toBase32(secret)), expiresAt: c.invite.expiresAt };
};
const checkInvite = async (c: Ctx): Promise<'waiting' | { deviceName: string }> => {
  const inv = c.invite;
  if (!inv) throw new SyncError('expired', 'no invite is open on this device');
  // Checked before the slot is read, so a request written late cannot be granted.
  if (c.now() > inv.expiresAt) {
    c.invite = null;
    throw new SyncError('expired', 'the invite expired before a device used it');
  }
  const file = await read(c, `pairing/${inv.slot}.req`);
  if (!file) return 'waiting';
  // One invite lets one device in; a request that fails leaves the invite open, since it may be a forgery.
  const joined = await grantRequest(c, file.bytes, null, inv.secret, inv.slot, inv.options);
  c.invite = null;
  return joined;
};
const currentKey = async (c: Ctx): Promise<Uint8Array> => {
  const heldId = c.keyStore ? await c.kv.get(c.heldKeyId) : undefined;
  // A held key is used only against an account file it checks: an unreadable or missing file is no reason to
  // fall back to it, since a rollback or a deletion is exactly what a revoked device would try.
  const account = await readAccount(c);
  const key = account ? await current(c, account) : undefined;
  if (!account || !key || !(await signedBy(key, account))) {
    if (heldId && (await held(c, heldId))) throw new SyncError('not-paired', account ? 'the account key changed and this device did not receive the new one: pair it again' : `${ACCOUNT} is missing, so this device will not use its key`);
    throw new SyncError('not-paired', 'Tiamat Drive needs the account key on this device: set it up, recover it or pair');
  }
  await confirmKept(c);
  await retire(c, account.retired);
  if (c.pinnedAt?.keyId !== account.keyId || c.now() - c.pinnedAt.at > PAIRING_MS) {
    c.pinnedAt = { keyId: account.keyId, at: c.now() };
    await pinRoster(c, await rosterOf(c, key), account.keyId);
  }
  return key;
};
const devices = async (c: Ctx): Promise<SyncDevice[]> => {
  const { key, keyId } = await mustHold(c);
  const own = await me(c);
  const roster = await rosterOf(c, key);
  const pins = await pinRoster(c, roster, keyId);
  const out = roster.map((e): SyncDevice => {
    const moved = e.pub !== undefined && pins.ids[e.id] !== undefined && pins.ids[e.id] !== e.pub;
    return { deviceId: e.id, name: e.name, pairedAt: e.pairedAt, signed: e.signed && !moved, thisDevice: e.id === own, keyed: e.signed && e.pub !== undefined && pins.ids[e.id] === e.pub, signingKey: e.signed ? pinnedSig(pins, e) : undefined, speaks: e.signed && !moved && e.speaks !== undefined ? parseSpeaks(e.speaks) : null };
  });
  return out.sort((a, b) => a.pairedAt - b.pairedAt || (a.deviceId < b.deviceId ? -1 : 1));
};
const removeDevice = async (c: Ctx, id: string): Promise<void> => {
  const path = entryPath(id);
  await mustHold(c);
  await mayRevoke(await memberDeps(c), [id]);
  await c.withToken((token) => c.root.remove(token, path));
  // A device that pairs again under this id brings a new key, which a stale pin would leave unreached.
  await unpin(c, [id]);
};
const revokeDevices = async (c: Ctx, ids: readonly string[], options: SyncRevokeOptions): Promise<SyncRevocation> => {
  const unfinished = await readPending(c);
  if (unfinished) return rotate(c, unfinished);
  for (const id of ids) entryPath(id);
  const own = await me(c);
  if (ids.length === 0) throw new SyncError('invalid-name', 'name at least one device to remove');
  if (ids.includes(own)) throw new SyncError('invalid-name', 'a device cannot remove itself; remove it from another device');
  // Taken before this call reads the roster, which pins what it has not seen: none of that is sealed to.
  const { ids: pinned, sigs: pinnedSigs } = await pinsOf(c);
  const { key, keyId, account } = await mustHold(c);
  await mayRevoke(await memberDeps(c), ids);
  const oldVault = mustUnlock(c, keyId);
  if (account.pin && options.pin === undefined) throw new SyncError('locked', 'this account has a PIN: pass it to keep it, or null to remove it');
  if (options.pin && account.pin) {
    const opened = await openPin(account.pin, { accountKey: key, keyId, vaultId: account.vaultId, pin: options.pin.pin, argon2id: options.pin.argon2id }).catch(() => null);
    if (!opened) throw new SyncError('wrong-code', 'wrong PIN for this vault');
  }
  const newKey = crypto.getRandomValues(new Uint8Array(32));
  const newVault = crypto.getRandomValues(new Uint8Array(32));
  const to = await keyIdOf(newKey);
  const params = options.pin?.params ?? (account.pin ? account.pin.kdf : SYNC_PIN_PARAMS);
  const pin = options.pin ? await sealPin({ vaultKey: newVault, accountKey: newKey, keyId: to, pin: options.pin.pin, argon2id: options.pin.argon2id, params: { memoryKiB: params.memoryKiB, iterations: params.iterations, parallelism: params.parallelism }, salt: newSalt(), nonce: crypto.getRandomValues(new Uint8Array(12)) }) : null;
  const nonce = crypto.getRandomValues(new Uint8Array(12));
  const both = new Uint8Array(64);
  both.set(newVault);
  both.set(oldVault, 32);
  const vaults = { nonce: b64url(nonce), sealed: b64url(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: pendingAad(to) }, await pendingKey(newKey), both))) };
  await store(c).set(to, newKey);
  const p: Pending = { from: keyId, to, rev: account.rev, revoke: [...new Set(ids)], retired: [...(account.retired ?? []), keyId], pin, pinRemoved: account.pin !== null && pin === null, vaults, pins: pinned, sigs: pinnedSigs };
  await savePending(c, p);
  return rotate(c, p);
};
const retiredKeys = async (c: Ctx): Promise<SyncRetiredKeys> => {
  const { key, keyId, account } = await mustHold(c);
  if (!account.retired?.length) return { keys: [], lockedFiles: new Set() };
  const file = await read(c, retiredPath(keyId));
  const vaultKey = c.unlocked?.keyId === keyId ? c.unlocked.key : undefined;
  const r = file && (await openRetired(file.bytes, key, vaultKey));
  const stated = file ? formatOf(file.bytes) : undefined;
  if (!r && isNewer('retired-keys', stated)) throw updateNeeded('retired-keys', stated, retiredPath(keyId));
  if (!r) throw new SyncError('unreadable', `${retiredPath(keyId)} is missing or does not open with this account key`);
  return { keys: r.ids.map((id, i) => ({ keyId: id, accountKey: r.accounts[i] as Uint8Array, vaultKey: r.vaults[i] })), lockedFiles: new Set(r.files) };
};
const unlockVault = async (c: Ctx, pin: string, options: { argon2id: SyncArgon2id }): Promise<void> => {
  const { key, keyId, account: vault } = await mustHold(c);
  if (!vault.pin) throw new SyncError('locked', 'this account has no vault PIN');
  let vaultKey: Uint8Array | null;
  try {
    vaultKey = await openPin(vault.pin, { accountKey: key, keyId, vaultId: vault.vaultId, pin, argon2id: options.argon2id });
  } catch (e) {
    throw new SyncError('unreadable', `${ACCOUNT}: ${(e as Error).message}`);
  }
  if (!vaultKey) throw new SyncError('wrong-code', 'wrong PIN for this vault');
  c.unlocked = { keyId, key: vaultKey };
};
const setVaultPin = async (c: Ctx, options: { pin: string; argon2id: SyncArgon2id; params?: SyncPinParams } | null): Promise<void> => {
  const { key, keyId, account: vault } = await mustHold(c);
  const vaultKey = mustUnlock(c, keyId);
  const params = options?.params ?? SYNC_PIN_PARAMS;
  if (!inRange(params)) throw new TypeError('PIN work factors out of range');
  const pin = options && (await sealPin({ vaultKey, accountKey: key, keyId, pin: options.pin, argon2id: options.argon2id, params, salt: newSalt(), nonce: crypto.getRandomValues(new Uint8Array(12)) }));
  await write(c, ACCOUNT, await accountFile(key, keyId, vault.vaultId, pin, vault.retired), vault.rev);
};
const unlockVaultWithBiometric = async (c: Ctx, key: SyncBiometricKey): Promise<void> => {
  const { keyId, account: { vaultId } } = await mustHold(c);
  const entry = readEntry(await c.kv.get(c.biometricEntry));
  // An entry for an older vault, as after an account merge, is no unlock at all.
  if (entry?.vaultId !== vaultId) throw new SyncError('locked', 'this device has no biometric unlock for this vault');
  const vaultKey = await key.open(entry.sealed);
  if ((await vaultIdOf(vaultKey)) !== vaultId) throw new SyncError('unreadable', 'the biometric unlock opened another key');
  c.unlocked = { keyId, key: vaultKey.slice() };
};

// Membership as this device takes part in it: its files under the current account key, its signatures this device's own.
const memberDeps = async (c: Ctx): Promise<MemberDeps> => {
  const { key, keyId } = await mustHold(c);
  const via = under(c, key);
  const roster = await devices(c);
  const self = roster.find((d) => d.thisDevice);
  return {
    list: () => c.withToken((token) => via.list(token)),
    read: (name) => c.withToken((token) => via.read(token, name)),
    write: async (name, text, ifRev) => {
      // Noted before the write: a crash between the two must leave the copy owed, never the folder ahead unnoticed.
      if (LOCK_COPIED.test(name)) await oweLock(c);
      await c.withToken((token) => via.write(token, name, utf8(text), ifRev, c.now()));
    },
    remove: (name) => c.withToken((token) => via.remove(token, name)).then(() => undefined),
    load: () => c.kv.get(c.membersEntry),
    save: (text) => c.kv.set(c.membersEntry, text),
    now: c.now,
    deviceId: await me(c),
    deviceName: self?.name ?? '',
    signingKey: await ownSigningPub(c),
    sign: async (data) => signAsDevice(await ownSigningKey(c), data),
    pinned: async (id) => {
      const d = roster.find((e) => e.deviceId === id);
      return d?.signingKey === undefined ? undefined : { signingKey: d.signingKey, name: d.name };
    },
    joined: async (slot, raw) => {
      try {
        const file = await read(c, joinedPath(slot));
        const j = file ? (JSON.parse(fromUtf8(file.bytes)) as { format?: unknown; deviceId?: unknown; sig?: unknown; mac?: unknown }) : {};
        if (j.format !== 1 || typeof j.deviceId !== 'string' || typeof j.sig !== 'string' || typeof j.mac !== 'string') return undefined;
        // A damaged note is no note; only a failed read is passed on.
        const mac = (() => {
          try {
            return fromB64url(j.mac as string);
          } catch {
            return null;
          }
        })();
        if (!mac) return undefined;
        return (await crypto.subtle.verify('HMAC', await hmacKey(raw, 'verify'), mac, joinedMac(slot, j.deviceId, j.sig))) ? { deviceId: j.deviceId, sig: j.sig } : undefined;
      } catch (e) {
        if (e instanceof SyncError) throw e;
        return undefined;
      }
    },
    clearJoined: (slot) => c.withToken((token) => c.root.remove(token, joinedPath(slot))).then(() => undefined),
    bound: { keyId, key: await boundKeyOf(key), required: true },
    vouches: async (id, sig) => (await rosterOf(c, key)).some((e) => e.id === id && e.sig === sig) || (await pinsOf(c)).sigs[id]?.sig === sig,
  };
};

const areaDeps = async (c: Ctx): Promise<AreaDeps> => {
  const m = await memberDeps(c);
  const box = (await ownDeviceKey(c)) ?? (await keepDeviceKey(c));
  return { list: m.list, read: m.read, write: m.write, remove: m.remove, load: () => c.kv.get(c.areasEntry), save: (text) => c.kv.set(c.areasEntry, text), now: c.now, deviceId: m.deviceId, sign: m.sign, box, view: async () => memberView(await memberDeps(c)) };
};
const policyDeps = async (c: Ctx): Promise<PolicyDeps> => {
  const m = await memberDeps(c);
  return { list: m.list, read: m.read, write: m.write, load: () => c.kv.get(c.policyEntry), save: (text) => c.kv.set(c.policyEntry, text), now: c.now, deviceId: m.deviceId, sign: m.sign, view: async () => memberView(await memberDeps(c)) };
};
const peopleDeps = async (c: Ctx): Promise<PeopleDeps> => {
  const m = await memberDeps(c);
  return { list: m.list, read: m.read, write: m.write, load: () => c.kv.get(c.peopleEntry), save: (text) => c.kv.set(c.peopleEntry, text), now: c.now, deviceId: m.deviceId, sign: m.sign, view: async () => memberView(await memberDeps(c)) };
};
// A membership signed with no time named lasts as long as the policy says.
const withDays = async <T extends SyncMemberOptions>(c: Ctx, options: T | undefined): Promise<T | SyncMemberOptions> => (options?.validDays !== undefined ? options : { ...options, validDays: (await policy(await policyDeps(c))).memberDays });
// The key changes a removal or a lowering leaves owed are made at once when they can be; when they cannot, as while
// the account key is between two values, the next syncAreas makes them.
const settleAreas = async (c: Ctx): Promise<void> => {
  try {
    await syncAreas(await areaDeps(c));
  } catch (e) {
    if (!(e instanceof SyncError)) throw e;
  }
};

// The membership files a locked store keeps a copy of (SPEC.md "Store lock").
const LOCK_COPIED = /^members\/(founder|device-[^/]+|removed-[^/]+)\.json$/;
// The store serves a pass a day from when it takes it, by its own clock; a day more here covers a clock behind it.
const PASS_MS = LOCK_JOIN_SERVES_MS + 86_400_000;

/** What this device keeps about a locked store between calls. */
interface LockNotes {
  /** The secret of the pass this device was paired with, and when the pass ends. */
  join?: { secret: string; until: number };
  /** True while the folder may hold membership files the store's copy does not. */
  owed?: boolean;
  /** True once this device has seen the store locked, until it sees it unlocked. */
  locked?: boolean;
  /** Files written to the copy alone, by a device the store would not serve, that the folder is still owed; null text: a removal. */
  folder?: { name: string; text: string | null }[];
}
const lockNotes = async (c: Ctx): Promise<LockNotes> => {
  try {
    const n = JSON.parse((await c.kv.get(c.lockEntry)) || '{}') as LockNotes | null;
    return n && typeof n === 'object' ? n : {};
  } catch {
    return {};
  }
};
const noteLock = async (c: Ctx, change: (n: LockNotes) => LockNotes): Promise<void> => c.kv.set(c.lockEntry, JSON.stringify(change(await lockNotes(c))));
const oweLock = async (c: Ctx): Promise<void> => {
  if (c.storeLock && !(await lockNotes(c)).owed) await noteLock(c, (n) => ({ ...n, owed: true }));
};
const sawLock = async (c: Ctx, locked: boolean): Promise<void> => {
  if (Boolean((await lockNotes(c)).locked) !== locked) await noteLock(c, ({ locked: _locked, ...n }) => (locked ? { ...n, locked } : n));
};
const signer = (c: Ctx) => async (data: Uint8Array) => signAsDevice(await ownSigningKey(c), data);
const refusedByLock = (e: unknown): boolean => e instanceof SyncError && e.code === 'not-member' && e.status === 403;

/**
 * The store's copy as a membership folder: reads come from the copy, and writes are gathered to offer to it. The copy
 * is clear and nothing seals it to the account, so what the membership code would remember from it is held in
 * `remembered` and kept only once the store has taken what the call signed and serves this device for it. `only`
 * narrows the copy to the files named, for a device that has nothing of its own to check the rest against.
 */
const copyDeps = async (c: Ctx, lock: SyncStoreLock, written: Map<string, string | null>, remembered: { text?: string }, only?: readonly string[]): Promise<MemberDeps> => {
  const files = new Map((await lock.files()).filter((f) => !only || only.includes(f.name)).map((f) => [f.name, f.text]));
  const { sigs } = await pinsOf(c);
  const keyId = await mine(c);
  const key = keyId ? await held(c, keyId) : undefined;
  return {
    list: async () => [...files.keys()].map((name) => ({ name })),
    read: async (name) => {
      const text = files.get(name);
      return text === undefined ? null : { bytes: utf8(text), rev: '' };
    },
    write: async (name, text) => {
      files.set(name, text);
      written.set(name, text);
    },
    remove: async (name) => {
      files.delete(name);
      written.set(name, null);
    },
    load: async () => remembered.text ?? (await c.kv.get(c.membersEntry)),
    save: async (text) => {
      remembered.text = text;
    },
    now: c.now,
    deviceId: await me(c),
    // The roster is sealed in the store this device cannot read yet; a record renewed here keeps the name it had.
    deviceName: '',
    signingKey: await ownSigningPub(c),
    sign: signer(c),
    // The roster cannot be read either, so this device vouches only for the signing keys it pinned while it could:
    // one that never saw the roster keeps no member a takeover would have to sign again, and admits them afterwards.
    pinned: async (id) => {
      const sig = Object.hasOwn(sigs, id) ? sigs[id]?.sig : undefined;
      return sig === undefined ? undefined : { signingKey: sig, name: '' };
    },
    joined: async () => undefined,
    clearJoined: async () => undefined,
    // What is written here is bound, since it is owed to the folder too. Not required at first sight: the store keeps
    // a record it holds over one of the same version bound since, so the copy's may carry no binding or an earlier key's.
    ...(keyId && key ? { bound: { keyId, key: await boundKeyOf(key), required: false } } : {}),
  };
};
/** How long the founder's record in the copy was made to last, so one written from the copy lasts as long. */
const daysInCopy = async (d: MemberDeps): Promise<SyncMemberOptions> => {
  try {
    const file = await d.read('members/founder.json');
    const r = file ? (JSON.parse(fromUtf8(file.bytes)) as { issuedAt?: unknown; validUntil?: unknown }) : {};
    const days = typeof r.issuedAt === 'number' && typeof r.validUntil === 'number' ? Math.round((r.validUntil - r.issuedAt) / 86_400_000) : 0;
    return days >= 1 ? { validDays: days } : {};
  } catch {
    return {};
  }
};
/**
 * Hands the store what a call against the copy wrote, notes it as owed to the folder, and proves this device again.
 * What the call remembered is kept only when the store then serves this device: its real copy took what was signed,
 * which a copy made up for this device alone would not have led to.
 */
const offerWritten = async (c: Ctx, lock: SyncStoreLock, group: string, token: string, written: Map<string, string | null>, remembered: { text?: string }): Promise<boolean> => {
  if (written.size === 0) return false;
  const folder = [...written].map(([name, text]) => ({ name, text }));
  await noteLock(c, (n) => ({ ...n, folder: [...(n.folder ?? []).filter((f) => !written.has(f.name)), ...folder] }));
  await lock.offer(folder.filter((f): f is { name: string; text: string } => f.text !== null && LOCK_COPIED.test(f.name)));
  const served = await lock.prove({ proof: await lockProof(signer(c), group, await me(c), lock.binds ?? token) });
  if (served && remembered.text !== undefined) await c.kv.set(c.membersEntry, remembered.text);
  // Unserved, nothing signed here stands, so the folder is owed none of it.
  if (!served) await noteLock(c, ({ folder: noted, ...n }) => {
    const left = (noted ?? []).filter((f) => written.get(f.name) !== f.text);
    return left.length > 0 ? { ...n, folder: left } : n;
  });
  return served;
};

/** The signing key of the founder this device holds its membership against, if it holds one. */
const founderHeld = async (c: Ctx): Promise<string | undefined> => {
  try {
    const founder = (JSON.parse((await c.kv.get(c.membersEntry)) || '{}') as { anchor?: { founder?: unknown } }).anchor?.founder;
    return typeof founder === 'string' ? founder : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Proves this device to a locked store for one access token: as a member, else on the pass it was paired with, else,
 * for the founder whose own record ran out, by signing that record again against the store's copy. Resolves whether
 * the store now serves the token. Runs inside a token's call, so it uses the token it is given and never asks for one.
 */
const proveToStore = async (c: Ctx, token: string): Promise<boolean> => {
  if (!c.storeLock || !c.keyStore) return false;
  const lock = c.storeLock(token);
  const status = await lock.status();
  await sawLock(c, status.locked);
  if (!status.locked || status.group === null) return false;
  // Another call of this device proved the token while this one was being refused.
  if (status.member !== null || status.joining) return true;
  const group = status.group;
  if (await lock.prove({ proof: await lockProof(signer(c), group, await me(c), lock.binds ?? token) })) return true;
  const { join } = await lockNotes(c);
  if (join && c.now() < join.until && (await lock.prove({ joining: await lockJoining(signer(c), group, join.secret, await ownSigningPub(c), lock.binds ?? token) }))) return true;
  if ((await founderHeld(c)) !== (await ownSigningPub(c))) return false;
  const written = new Map<string, string | null>();
  const remembered: { text?: string } = {};
  const d = await copyDeps(c, lock, written, remembered);
  await renewMembers(d, await daysInCopy(d));
  return offerWritten(c, lock, group, token, written, remembered);
};

/** Makes one membership call against the store's copy, for a device the locked store will not serve until it has. */
const viaCopy = async (c: Ctx, cause: unknown, act: (d: MemberDeps, days: SyncMemberOptions) => Promise<void>): Promise<void> => {
  const lockOf = c.storeLock;
  if (!lockOf || !refusedByLock(cause)) throw cause;
  await c.withToken(async (token) => {
    const lock = lockOf(token);
    const status = await lock.status();
    if (!status.locked || status.group === null) throw cause;
    const written = new Map<string, string | null>();
    const remembered: { text?: string } = {};
    // A device that holds no founder of its own has only the copy's word for who the founder is, and the copy is
    // the store's to write. It takes that record alone, and only one the founder code's key vouches for or the first
    // founder's; nothing the record's signer signed is taken over, and how long its own record lasts is not copied.
    const bare = (await founderHeld(c)) === undefined;
    const d = await copyDeps(c, lock, written, remembered, bare ? ['members/founder.json'] : undefined);
    if (bare) {
      const founder = await d.read('members/founder.json');
      if (!founder || !(await founderRecordStands(founder.bytes))) throw cause;
    }
    await act(d, bare ? {} : await daysInCopy(d));
    // No status on this one: a refusal here is final, and one with 403 would have the call made again.
    if (!(await offerWritten(c, lock, status.group, token, written, remembered))) throw new SyncError('not-member', 'the locked store did not take what this device signed');
  });
};

/** Hands a locked store the pass that lets the device being paired in until it is a member. */
const passToStore = async (c: Ctx, joinedKey: Uint8Array): Promise<void> => {
  const lockOf = c.storeLock;
  if (!lockOf) return;
  const give = () =>
    c.withToken(async (token) => {
      const lock = lockOf(token);
      let status: SyncStoreLockStatus;
      try {
        status = await lock.status();
      } catch (e) {
        // A store never seen locked that cannot say so now does not hold up a pairing; one seen locked would refuse
        // the new device without the pass, so there the approval fails and is made again.
        if (refusedByLock(e) || (await lockNotes(c)).locked) throw e;
        return true;
      }
      await sawLock(c, status.locked);
      if (!status.locked || status.group === null) return true;
      return lock.join(await lockJoinPass(signer(c), status.group, await me(c), (await lockJoinSecret(joinedKey)).hash, c.now() + PASS_MS));
    });
  if (await give()) return;
  // The copy may not hold this device's own record yet.
  await settleLock(c);
  if (!(await give())) throw new SyncError('not-member', 'the locked store did not take this device\'s pass for the new device');
};

/**
 * Brings a locked store's copy level with the membership folder, and the folder level with what was written to the
 * copy alone. Owed until it succeeds: a failure is left for the next call, since the change it follows already stands.
 */
const settleLock = async (c: Ctx): Promise<void> => {
  const lockOf = c.storeLock;
  if (!lockOf) return;
  const notes = await lockNotes(c);
  if (!notes.owed && !notes.folder?.length) return;
  try {
    const via = under(c, (await mustHold(c)).key);
    const versionOf = (text: string): number => {
      try {
        const v = (JSON.parse(text) as { version?: unknown }).version;
        return typeof v === 'number' ? v : -1;
      } catch {
        return -1;
      }
    };
    for (const f of notes.folder ?? []) {
      const there = await c.withToken((token) => via.read(token, f.name));
      if (f.text === null) {
        if (there) await c.withToken((token) => via.remove(token, f.name));
        continue;
      }
      // A record the folder already holds a later version of stays: another device signed it since.
      const text = f.text;
      if (there && (fromUtf8(there.bytes) === text || versionOf(fromUtf8(there.bytes)) > versionOf(text))) continue;
      await c.withToken((token) => via.write(token, f.name, utf8(text), there?.rev ?? null, c.now()));
    }
    const status = await c.withToken((token) => lockOf(token).status());
    await sawLock(c, status.locked);
    if (status.locked) {
      const held = new Map(status.files.map((f) => [f.name, f.hash]));
      const send: { name: string; text: string }[] = [];
      for (const { name } of await c.withToken((token) => via.list(token))) {
        if (!LOCK_COPIED.test(name)) continue;
        const file = await c.withToken((token) => via.read(token, name));
        if (!file || file.bytes.length > LOCK_FILE_BYTES || held.get(name) === hex(await sha256(file.bytes as Uint8Array<ArrayBuffer>))) continue;
        send.push({ name, text: fromUtf8(file.bytes) });
      }
      // The founder's record first: the copy checks every other file against it.
      send.sort((a, b) => Number(b.name === 'members/founder.json') - Number(a.name === 'members/founder.json'));
      for (let i = 0; i < send.length; i += LOCK_OFFER_FILES) await c.withToken((token) => lockOf(token).offer(send.slice(i, i + LOCK_OFFER_FILES)));
    }
    // Only what this run settled: a file noted for the folder while it ran is still owed.
    const settled = new Set((notes.folder ?? []).map((f) => `${f.name}\n${f.text}`));
    await noteLock(c, ({ owed: _owed, folder, ...rest }) => {
      const left = (folder ?? []).filter((f) => !settled.has(`${f.name}\n${f.text}`));
      return left.length > 0 ? { ...rest, folder: left } : rest;
    });
  } catch {
    // Whatever went wrong, the debt stands and the change it follows already holds, so the call that led here does too.
  }
};

const mustLock = (c: Ctx): ((token: string) => SyncStoreLock) => {
  if (!c.storeLock) throw new TypeError('this provider has no store lock: Sync.storeLock resolves null for it');
  return c.storeLock;
};
const lockStore = async (c: Ctx): Promise<SyncStoreLockStatus> => {
  const lockOf = mustLock(c);
  const via = under(c, (await mustHold(c)).key);
  const files: { name: string; text: string }[] = [];
  for (const { name } of await c.withToken((token) => via.list(token))) {
    if (!LOCK_COPIED.test(name)) continue;
    const file = await c.withToken((token) => via.read(token, name));
    if (file && file.bytes.length <= LOCK_FILE_BYTES) files.push({ name, text: fromUtf8(file.bytes) });
  }
  const founder = files.find((f) => f.name === 'members/founder.json');
  let group: unknown;
  try {
    group = founder ? (JSON.parse(founder.text) as { group?: unknown }).group : undefined;
  } catch {}
  if (typeof group !== 'string') throw new SyncError('not-member', 'no membership is founded in this account, so there is nothing to lock the store to');
  // A member on a build without the lock cannot prove itself, so the store would refuse it from the moment it locks.
  const view = await membership(await memberDeps(c));
  if (view.role !== 'founder') throw new SyncError('not-member', 'only the founder device can lock the store');
  const format = await c.withToken(async (token) => lockOf(token).format ?? 'store-lock');
  const roster = new Map((await devices(c)).map((d) => [d.deviceId, d.speaks]));
  const behind = view.members.filter((m) => !m.expired && !m.thisDevice && !syncReads(roster.get(m.deviceId) ?? null, format as SyncFormat, 1));
  if (behind.length > 0) {
    const one = behind.length === 1;
    const names = behind.map((m) => m.name || m.deviceId).join(', ');
    // A member missing from the device list, or whose entry does not check, says nothing either, so it is held the same.
    throw otherOutdated(`${names} ${one ? 'is a member that' : 'are members that'} cannot prove ${one ? 'itself' : 'themselves'} to a locked store, on an older keepwell or no longer on this account's device list: update ${one ? 'it' : 'them'} or remove ${one ? 'it' : 'them'} as ${one ? 'a member' : 'members'}, then lock`);
  }
  const first = [founder as { name: string; text: string }, ...files.filter((f) => f !== founder)];
  const deviceId = await me(c);
  return c.withToken(async (token) => {
    const lock = lockOf(token);
    // A store that counts its changes, so partners apply each once and in order, takes the founder's word for this one.
    const counted = (await lock.status()).changes;
    const change = counted === undefined ? undefined : await lockChange(signer(c), group, deviceId, counted + 1, true);
    const answer = await lock.on(first.slice(0, LOCK_OFFER_FILES), await lockProof(signer(c), group, deviceId, lock.binds ?? token), change);
    if (answer === 'not-founder') throw new SyncError('not-member', 'only the founder device can lock the store');
    for (let i = LOCK_OFFER_FILES; i < first.length; i += LOCK_OFFER_FILES) await lock.offer(first.slice(i, i + LOCK_OFFER_FILES));
    await lock.prove({ proof: await lockProof(signer(c), group, deviceId, lock.binds ?? token) });
    const status = await lock.status();
    await sawLock(c, status.locked);
    return status;
  });
};
const unlockStore = async (c: Ctx): Promise<void> => {
  const lockOf = mustLock(c);
  const deviceId = await me(c);
  await c.withToken(async (token) => {
    const lock = lockOf(token);
    const status = await lock.status();
    if (!status.locked || status.group === null) return;
    const change = status.changes === undefined ? undefined : await lockChange(signer(c), status.group, deviceId, status.changes + 1, false);
    if (!(await lock.off(await lockRelease(signer(c), status.group, deviceId, lock.binds ?? token), change))) throw new SyncError('not-member', 'only the founder device can unlock the store');
  });
  // Files signed against the copy alone are still the folder's: an unlocked store takes them from any device.
  await noteLock(c, ({ owed: _owed, locked: _locked, ...rest }) => rest);
  await settleLock(c);
};

/** Forgets what this sync holds in memory: the unlocked vault key, a pairing in progress and what was read of the roster. */
const forgetMemory = (c: Ctx): void => {
  c.unlocked = null;
  c.pending = null;
  c.invite = null;
  c.rosterCache = null;
  c.upgraded = null;
  c.heal = null;
  c.pinnedAt = null;
};
/** Takes an unfinished setup's two keys out of the key store: they belong to the storage the setup began in, not to the device. */
const forgetSetup = async (c: Ctx): Promise<void> => {
  if (!c.keyStore) return;
  await c.keyStore.delete(setupKeyId(c));
  await c.keyStore.delete(setupVaultId(c));
};
/** Takes this device's account key, a rotation's staged keys and every pairing and signing key it made out of the key store, and forgets the vault key held in memory. */
const forgetKeys = async (c: Ctx): Promise<void> => {
  forgetMemory(c);
  await deleteKeys(c);
};
/** Takes out of the key store every key the device's `kv` names under this storage key: a key store cannot be listed. */
const deleteKeys = async (c: Ctx): Promise<void> => {
  await forgetSetup(c);
  if (!c.keyStore) return;
  for (const id of await keyIdsOf(c)) await c.keyStore.delete(id);
};
/** Every key id this storage key's `kv` names in the key store, apart from an unfinished setup's two. */
const keyIdsOf = async (c: Ctx): Promise<Set<string>> => {
  const ids = new Set<string>();
  const heldId = await c.kv.get(c.heldKeyId);
  if (heldId) ids.add(heldId);
  const pending = await readPending(c);
  if (pending) for (const id of [pending.from, pending.to]) ids.add(id);
  ids.add(await deviceKeyId(c));
  ids.add(await signKeyId(c));
  for (const id of await ownIdsOf(c)) {
    ids.add(`device:${id}`);
    ids.add(`sign:${id}`);
  }
  return ids;
};

export function accountOf(deps: AccountDeps) {
  const c: Ctx = { ...deps, unlocked: null, pending: null, invite: null, rosterCache: null, upgraded: null, heal: null, pinnedAt: null };
  const { serial, kv, biometricEntry } = c;
  return {
    keyStatus: (): Promise<SyncKeyStatus> => serial(() => keyStatus(c)),
    setUpAccountKey: (deviceName: string): Promise<string> => serial(() => setUpAccountKey(c, deviceName)),
    newRecoveryCode: (): Promise<string> =>
      serial(async () => {
        const { key, keyId } = await mustHold(c);
        return writeRecovery(c, key, mustUnlock(c, keyId));
      }),
    recoverAccountKey: (code: string, deviceName: string): Promise<void> => serial(() => recoverAccountKey(c, code, deviceName)),
    requestPairing: (deviceName: string, options: { invite?: string; sealName?: boolean } = {}): Promise<SyncPairingRequest> => serial(() => requestPairing(c, deviceName, options.invite, options.sealName === true)),
    checkPairing: (): Promise<'waiting' | 'paired'> => serial(() => checkPairing(c)),
    approvePairing: (code: string, options: SyncPairingOptions = {}): Promise<{ deviceName: string }> => serial(async () => approvePairing(c, code, options.admit === undefined ? options : await withDays(c, options))),
    startInvite: (joinCode: string, options: SyncPairingOptions = {}): Promise<SyncInvite> => serial(async () => startInvite(c, joinCode, options.admit === undefined ? options : await withDays(c, options))),
    checkInvite: (): Promise<'waiting' | { deviceName: string }> => serial(() => checkInvite(c)),
    proveToStore: (token: string): Promise<boolean> => proveToStore(c, token),
    // Not queued: the engine calls it from inside its own queued calls.
    settleStoreLock: (): Promise<void> => settleLock(c),
    storeLock: (): Promise<SyncStoreLockStatus | null> => serial(async () => (c.storeLock ? c.withToken((token) => mustLock(c)(token).status()) : null)),
    lockStore: (): Promise<SyncStoreLockStatus> => serial(() => lockStore(c)),
    unlockStore: (): Promise<void> => serial(() => unlockStore(c)),
    accountKey: (): Promise<Uint8Array> => serial(async () => (await mustHold(c)).key),
    filesKey: (): Promise<SyncFilesKey> => serial(async () => obtainFilesKey(filesStore(c), (await mustHold(c)).key, retiredAccountKeys(c))),
    rekeyFilesKey: (): Promise<SyncFilesKey> => serial(async () => rekeyFilesKey(filesStore(c), (await mustHold(c)).key, retiredAccountKeys(c))),
    currentKey: (): Promise<Uint8Array> => currentKey(c),
    trimFilesKey: (key: SyncFilesKey): Promise<SyncFilesKey> => serial(async () => trimFilesKey(filesStore(c), (await mustHold(c)).key, key)),
    // Not queued: the engine calls it from inside its own queued sign-out.
    forgetKeys: (): Promise<void> => forgetKeys(c),
    // Not queued, for the same reason: a move calls them from inside the queues of both syncs.
    ownerKey: (): Promise<string | null> => ownerOf(c),
    keyIds: (): Promise<Set<string>> => keyIdsOf(c),
    dropKeys: (ids: Iterable<string>): Promise<void> => dropKeys(c, ids),
    writerId: (): Promise<string> => writerId(c),
    // A keep leaves an unfinished setup with the keys it belongs to, so the same account can still finish it.
    forgetSession: async (options: { setup: boolean }): Promise<void> => {
      forgetMemory(c);
      if (options.setup) await forgetSetup(c);
    },
    devices: (): Promise<SyncDevice[]> => serial(() => devices(c)),
    signAsDevice: (data: Uint8Array): Promise<Uint8Array> =>
      serial(async () => {
        await mustHold(c);
        return signAsDevice(await ownSigningKey(c), data);
      }),
    verifyDevice: (deviceId: string, data: Uint8Array, signature: Uint8Array): Promise<boolean> =>
      serial(async () => {
        const signingKey = (await devices(c)).find((d) => d.deviceId === deviceId)?.signingKey;
        return signingKey !== undefined && verifyDeviceSignature(signingKey, signature, data);
      }),
    members: (): Promise<SyncMembership> => serial(async () => membership(await memberDeps(c))),
    foundMembership: (options?: SyncMemberOptions): Promise<SyncFounding> =>
      serial(async () => {
        const code = crypto.getRandomValues(new Uint8Array(SECRET));
        await foundMembership(await memberDeps(c), code, options);
        return { founderCode: group(toBase32(code)) };
      }),
    becomeFounder: (founderCode: string, options?: SyncMemberOptions): Promise<void> =>
      serial(async () => {
        const code = fromBase32(founderCode, SECRET);
        try {
          await becomeFounder(await memberDeps(c), code, await withDays(c, options));
        } catch (e) {
          // A locked store serves no device that is not a member, so the founder's code is used against its copy.
          await viaCopy(c, e, (d, days) => becomeFounder(d, code, options?.validDays !== undefined ? options : { ...options, ...days }));
        }
        await settleLock(c);
      }),
    admitMember: (deviceId: string, role: Exclude<SyncRole, 'founder'>, options?: SyncMemberOptions): Promise<void> =>
      serial(async () => {
        await owedAfter(await areaDeps(c), deviceId);
        await admitMember(await memberDeps(c), deviceId, role, await withDays(c, options));
        await settleLock(c);
        await settleAreas(c);
      }),
    areas: (): Promise<SyncArea[]> => serial(async () => areas(await areaDeps(c))),
    syncAreas: (): Promise<SyncArea[]> =>
      serial(async () => {
        const list = await syncAreas(await areaDeps(c));
        await keepPolicy(await policyDeps(c));
        return list;
      }),
    setArea: (area: string, options: { readonly reads: SyncAreaReads }): Promise<void> => serial(async () => setArea(await areaDeps(c), area, options.reads)),
    areaKeys: (area: string): Promise<SyncAreaKeys> => serial(async () => areaKeys(await areaDeps(c), area)),
    rekeyArea: (area: string): Promise<void> => serial(async () => rekeyArea(await areaDeps(c), area)),
    renewMembers: (options?: SyncMemberOptions): Promise<string[]> =>
      serial(async () => {
        const renewed = await renewMembers(await memberDeps(c), await withDays(c, options));
        await settleLock(c);
        return renewed;
      }),
    policy: (): Promise<SyncPolicy> => serial(async () => policy(await policyDeps(c))),
    setPolicy: (change: SyncPolicyChange): Promise<SyncPolicy> => serial(async () => setPolicy(await policyDeps(c), change)),
    people: (): Promise<SyncPeople> => serial(async () => people(await peopleDeps(c))),
    linkPerson: (deviceId: string, person: SyncPerson | null): Promise<void> => serial(async () => linkPerson(await peopleDeps(c), deviceId, person)),
    claimPerson: (person: SyncPerson | null): Promise<void> => serial(async () => claimPerson(await peopleDeps(c), person)),
    removeMember: (deviceId: string, options: SyncRevokeOptions = {}): Promise<SyncRevocation> =>
      serial(async () => {
        // Everything the key change will refuse is refused first, so a removal is not left signed with the key unchanged.
        const { keyId, account } = await mustHold(c);
        mustUnlock(c, keyId);
        if (account.pin && options.pin === undefined) throw new SyncError('locked', 'this account has a PIN: pass it to keep it, or null to remove it');
        await owedAfter(await areaDeps(c), deviceId);
        await removeMember(await memberDeps(c), deviceId);
        // At once: the store refuses the removed device from the moment its copy holds the removal.
        await settleLock(c);
        const revocation = await revokeDevices(c, [deviceId], options);
        await settleAreas(c);
        return revocation;
      }),
    removeDevice: (id: string): Promise<void> => serial(() => removeDevice(c, id)),
    revokeDevices: (ids: readonly string[], options: SyncRevokeOptions = {}): Promise<SyncRevocation> => serial(() => revokeDevices(c, ids, options)),
    retiredKeys: (): Promise<SyncRetiredKeys> => serial(() => retiredKeys(c)),
    vaultStatus: (): Promise<SyncVaultStatus> =>
      serial(async () => {
        const { keyId, account: vault } = await mustHold(c);
        const entry = readEntry(await kv.get(biometricEntry));
        return { unlocked: c.unlocked?.keyId === keyId, pin: vault.pin !== null, biometric: entry?.vaultId === vault.vaultId };
      }),
    unlockVault: (pin: string, options: { argon2id: SyncArgon2id }): Promise<void> => serial(() => unlockVault(c, pin, options)),
    setVaultPin: (options: { pin: string; argon2id: SyncArgon2id; params?: SyncPinParams } | null): Promise<void> => serial(() => setVaultPin(c, options)),
    enableBiometricUnlock: (key: SyncBiometricKey): Promise<void> =>
      serial(async () => {
        const { keyId } = await mustHold(c);
        const vaultKey = mustUnlock(c, keyId);
        await kv.set(biometricEntry, entryOf(await vaultIdOf(vaultKey), await key.seal(vaultKey.slice())));
      }),
    unlockVaultWithBiometric: (key: SyncBiometricKey): Promise<void> => serial(() => unlockVaultWithBiometric(c, key)),
    disableBiometricUnlock: (): Promise<void> => serial(() => kv.set(biometricEntry, '')),
    lockVault: (): Promise<void> =>
      serial(async () => {
        c.unlocked = null;
      }),
    vaultKey: (): Promise<Uint8Array> =>
      serial(async () => {
        const { keyId } = await mustHold(c);
        return mustUnlock(c, keyId).slice();
      }),
  };
}
