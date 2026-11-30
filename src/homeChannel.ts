/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * The sealed messages between a device and a home computer. Each request is sealed to the home's key with HPKE in
 * auth mode from the device's key, and its body and the answer are also keyed to ephemeral keys that are gone once the
 * exchange is over, so a later leak of either static key opens nothing recorded. The same bytes travel over the home
 * network or through the Tiamat relay, which sees only ciphertext. Layout: SPEC.md "Sealed messages".
 */
import { aesKey, concat, fromUtf8, hex, hkdf, randomBytes, same, utf8 } from './bytes.js';
import { SYNC_FORMATS, SYNC_KEEPWELL_VERSION, type SyncSpeaks, otherOutdated, readSpeaks, updateNeeded } from './formats.js';
import { ENC_BYTES, openFrom, sealTo } from './hpke.js';
import { SyncError } from './types.js';

const MAGIC = utf8('kwh3');
const MAGIC_V2 = utf8('kwh2');
const REQUEST = 0;
const RESPONSE = 1;
// Every version keeps its magic, a kind byte and the 16-byte request id at the front, so a side that cannot open a
// message can still say so to the request that sent it.
const FAMILY = utf8('kwh');
const NOTICE_MAGIC = utf8('kwh0');
const NOTICE = 2;
const SENDS = 3;
const MAX_NOTICE_BYTES = 4096;
const REQUEST_ID_BYTES = 16;
const KEY_BYTES = 32;
const SESSION_ID_BYTES = 8;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
// magic, kind, request id, send time, the device's ephemeral key, the session key id (zeros for none), HPKE's enc, the device key.
const ID_AT = MAGIC.length + 1;
const TIME_AT = ID_AT + REQUEST_ID_BYTES;
const EPHEMERAL_AT = TIME_AT + 8;
const SESSION_AT = EPHEMERAL_AT + KEY_BYTES;
const ENC_AT = SESSION_AT + SESSION_ID_BYTES;
const DEVICE_AT = ENC_AT + ENC_BYTES;
const REQUEST_HEADER = DEVICE_AT + KEY_BYTES;
// magic, kind, request id, a status byte, the home's ephemeral key, then the current session key's id and public key.
const STATUS_AT = ID_AT + REQUEST_ID_BYTES;
const HOME_EPHEMERAL_AT = STATUS_AT + 1;
const ANSWER_SESSION_AT = HOME_EPHEMERAL_AT + KEY_BYTES;
const ANSWER_HEADER = ANSWER_SESSION_AT + SESSION_ID_BYTES + KEY_BYTES;
const ANSWERED = 0;
const SESSION_UNKNOWN = 1;
const INFO = utf8('keepwell home v3');
const REQUEST_LABEL = 'keepwell home request v3';
const RESPONSE_LABEL = 'keepwell home response v3';
// Each request has its own key, since the HPKE secret and the device's ephemeral key are both fresh, so a fixed nonce never repeats under one key.
const REQUEST_NONCE = new Uint8Array(NONCE_BYTES);
/** How long a session key is current; the previous one still opens requests for one more period, then it is wiped. */
export const SESSION_PERIOD_MS = 10 * 60_000;
/** Bytes an answer adds to its body: header, nonce and the AES-GCM tag. */
export const ANSWER_OVERHEAD = ANSWER_HEADER + NONCE_BYTES + TAG_BYTES;

// Only for a home computer to open requests from a device that has not updated; the answer is sealed in kwh2 too.
const V2_INFO = utf8('keepwell home v2');
const V2_RESPONSE_LABEL = utf8('keepwell home response v2');
const V2_RESPONSE_HEADER = MAGIC_V2.length + 1 + REQUEST_ID_BYTES;
const V2_REQUEST_HEADER = V2_RESPONSE_HEADER + 8 + ENC_BYTES + KEY_BYTES;

export interface HomeKeyPair {
  readonly privateKey: CryptoKey;
  readonly publicKey: Uint8Array<ArrayBuffer>;
}

/** The home computer's current session key as a device holds it: the key that later requests are encrypted to. */
export interface HomeSessionKey {
  readonly id: Uint8Array<ArrayBuffer>;
  readonly publicKey: Uint8Array<ArrayBuffer>;
}

/** The home computer's answer says it does not hold the session key the request named; the answer's own key replaces it. */
export class SessionUnknownError extends SyncError {
  constructor() {
    super('http', 'the home computer no longer holds this session key');
  }
}

export async function newHomeKeyPair(): Promise<HomeKeyPair & { readonly pkcs8: Uint8Array<ArrayBuffer> }> {
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, true, ['deriveBits'])) as CryptoKeyPair;
  return {
    privateKey: pair.privateKey,
    publicKey: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)),
    pkcs8: new Uint8Array(await crypto.subtle.exportKey('pkcs8', pair.privateKey)),
  };
}

export async function importHomeKeyPair(pkcs8: Uint8Array<ArrayBuffer>, publicKey: Uint8Array<ArrayBuffer>): Promise<HomeKeyPair> {
  return { privateKey: await crypto.subtle.importKey('pkcs8', pkcs8, { name: 'X25519' }, false, ['deriveBits']), publicKey };
}

const startsWith = (bytes: Uint8Array, magic: Uint8Array): boolean => magic.every((b, i) => bytes[i] === b);
const importAes = (secret: Uint8Array<ArrayBuffer>) => crypto.subtle.importKey('raw', secret, 'AES-GCM', false, ['encrypt', 'decrypt']);

/** A key pair that lives only as long as its holder keeps the private key; the private key cannot be exported. */
async function ephemeralPair(): Promise<{ privateKey: CryptoKey; publicKey: Uint8Array<ArrayBuffer> }> {
  const pair = (await crypto.subtle.generateKey({ name: 'X25519' }, false, ['deriveBits'])) as CryptoKeyPair;
  return { privateKey: pair.privateKey, publicKey: new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)) };
}

async function dh(own: CryptoKey, peer: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const pub = await crypto.subtle.importKey('raw', new Uint8Array(peer), { name: 'X25519' }, false, []);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'X25519', public: pub }, own, 256));
}

/**
 * Proof that the holder of `own` made `message` for the holder of `peer`: only the two of them can compute it. Two
 * holders of one partner group share the home key, so this is what tells one of them from another.
 */
export async function holderProof(own: CryptoKey, peer: Uint8Array, message: string): Promise<string> {
  // The message goes in the info, where HKDF is keyed by the shared secret; as the salt it would be the key itself.
  return hex(await hkdf(await dh(own, peer), `keepwell holder proof v1\n${message}`));
}

/** An AES key from the HPKE exported secret and a Diffie-Hellman result that only the two ephemeral keys' holders can compute. */
const mixedKey = async (secret: Uint8Array, shared: Uint8Array, label: string) => aesKey(await hkdf(concat(secret, shared), label));

/** The home computer's session keys, in memory only: a new pair each period, the previous one kept for one more. */
export class HomeSessions {
  private cur: Held | undefined;
  private prev: Held | undefined;

  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(private readonly now: () => number) {}

  /** The current key's id and public key, for an answer to carry. */
  async current(): Promise<HomeSessionKey> {
    this.rotate();
    if (!this.cur) {
      this.cur = newHeld(this.now());
      this.wipeLater();
    }
    const held = this.cur;
    return { id: held.id, publicKey: (await held.pair).publicKey };
  }

  /** The private key named by `id`, or null when it is unknown or has been wiped. */
  async find(id: Uint8Array): Promise<CryptoKey | null> {
    this.rotate();
    const held = [this.cur, this.prev].find((h) => h !== undefined && same(h.id, id));
    return held ? (await held.pair).privateKey : null;
  }

  /** Drops every key that has outlived its period, as a request would; it also runs on a timer so an idle home wipes its keys. */
  expire(): void {
    this.rotate();
  }

  /** Cancels the wipe timers; keys already held stay until they expire. */
  stop(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
  }

  // One timer per key, set for when the key is past its last use. Under Node it is unref'd so it never keeps a process
  // alive; in a web view a timer is a number and has nothing to unref.
  private wipeLater(): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      this.expire();
    }, 2 * SESSION_PERIOD_MS);
    if (typeof timer === 'object') timer.unref();
    this.timers.add(timer);
  }

  private rotate(): void {
    const t = this.now();
    if (this.cur && t - this.cur.bornAt >= SESSION_PERIOD_MS) {
      this.prev = this.cur;
      this.cur = undefined;
    }
    if (this.prev && t - this.prev.bornAt >= 2 * SESSION_PERIOD_MS) this.prev = undefined;
  }
}

interface Held {
  readonly bornAt: number;
  readonly id: Uint8Array<ArrayBuffer>;
  readonly pair: Promise<{ privateKey: CryptoKey; publicKey: Uint8Array<ArrayBuffer> }>;
}

function newHeld(bornAt: number): Held {
  const id = randomBytes(SESSION_ID_BYTES);
  // An all-zero id means "no session" in a request header.
  id[0] = (id[0] ?? 0) | 1;
  return { bornAt, id, pair: ephemeralPair() };
}

export interface SealOptions {
  /** The home's session key, when the device has one. Without it only an empty request, a hello, can be sent. */
  readonly session?: HomeSessionKey;
  /** Called with the session key an authentic answer carries. */
  readonly onSession?: (session: HomeSessionKey) => void;
}

/** A sealed request and the key that opens its answer. */
export async function sealRequest(device: HomeKeyPair, homePublic: Uint8Array<ArrayBuffer>, body: Uint8Array, now: number, options: SealOptions = {}): Promise<{ bytes: Uint8Array<ArrayBuffer>; requestId: string; open: (answer: Uint8Array) => Promise<Uint8Array> }> {
  const { session, onSession } = options;
  if (!session && body.length > 0) throw new TypeError('a request without a session key must be empty');
  const sender = await sealTo({ to: homePublic, info: INFO, from: device.privateKey });
  const ephemeral = await ephemeralPair();
  const id = randomBytes(REQUEST_ID_BYTES);
  const time = new Uint8Array(8);
  new DataView(time.buffer).setBigUint64(0, BigInt(Math.trunc(now)));
  const header = concat(MAGIC, [REQUEST], id, time, ephemeral.publicKey, session?.id ?? new Uint8Array(SESSION_ID_BYTES), sender.enc, device.publicKey);
  const inner = session ? await encryptInner(sender, ephemeral.privateKey, session, body, header) : body;
  const secret = await sender.secret(utf8(RESPONSE_LABEL));
  return {
    bytes: concat(header, await sender.seal(inner, header)),
    requestId: hex(id),
    open: (answer) => openAnswer(answer, id, ephemeral.privateKey, secret, onSession),
  };
}

async function encryptInner(sender: { secret(label: Uint8Array): Promise<Uint8Array<ArrayBuffer>> }, ephemeral: CryptoKey, session: HomeSessionKey, body: Uint8Array, header: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const key = await mixedKey(await sender.secret(utf8(REQUEST_LABEL)), await dh(ephemeral, session.publicKey), REQUEST_LABEL);
  return new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: REQUEST_NONCE, additionalData: new Uint8Array(header) }, key, new Uint8Array(body)));
}

async function openAnswer(answer: Uint8Array, id: Uint8Array, ephemeral: CryptoKey, secret: Uint8Array, onSession: SealOptions['onSession']): Promise<Uint8Array> {
  const outdated = noticeError(answer, id);
  if (outdated) throw outdated;
  if (answer.length < ANSWER_HEADER + NONCE_BYTES || !startsWith(answer, MAGIC) || answer[MAGIC.length] !== RESPONSE || !same(answer.subarray(ID_AT, STATUS_AT), id)) {
    throw new SyncError('http', 'the home computer sent an answer to another request');
  }
  const header = answer.slice(0, ANSWER_HEADER);
  let plain: Uint8Array;
  try {
    const key = await mixedKey(secret, await dh(ephemeral, header.subarray(HOME_EPHEMERAL_AT, ANSWER_SESSION_AT)), RESPONSE_LABEL);
    const iv = answer.slice(ANSWER_HEADER, ANSWER_HEADER + NONCE_BYTES);
    plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: header }, key, answer.slice(ANSWER_HEADER + NONCE_BYTES)));
  } catch {
    throw new SyncError('http', 'the answer was not sealed by the paired home computer');
  }
  // Even a "session unknown" answer carries the answering computer's current key, so the retry needs no hello; partners
  // each hold their own session key, and the one that answered is the one to use next.
  onSession?.({ id: header.slice(ANSWER_SESSION_AT, ANSWER_SESSION_AT + SESSION_ID_BYTES), publicKey: header.slice(ANSWER_SESSION_AT + SESSION_ID_BYTES, ANSWER_HEADER) });
  if (header[STATUS_AT] === SESSION_UNKNOWN) throw new SessionUnknownError();
  return plain;
}

/** A request as the home computer opened it, and how to seal its answer. */
export interface OpenedRequest {
  readonly requestId: string;
  readonly sentAt: number;
  readonly devicePublic: Uint8Array<ArrayBuffer>;
  readonly body: Uint8Array;
  /** True when the request named a session key this home computer no longer holds; its body is empty and was not read. */
  readonly sessionUnknown?: boolean;
  seal(answer: Uint8Array): Promise<Uint8Array<ArrayBuffer>>;
}

/** The request id of a sealed message or a version notice, without opening it, so a relay host can route the answer; null when malformed. */
export function requestIdOf(bytes: Uint8Array): string | null {
  return bytes.length >= STATUS_AT && (startsWith(bytes, MAGIC) || startsWith(bytes, MAGIC_V2) || isNotice(bytes)) ? hex(bytes.subarray(ID_AT, STATUS_AT)) : null;
}

/**
 * How many bytes from the front of a sealed request {@link HomeHost.senderOf} reads, in every version of the sealed
 * messages this build opens.
 * @public
 */
export const HOME_REQUEST_HEAD_BYTES = Math.max(REQUEST_HEADER, V2_REQUEST_HEADER);

/**
 * The device key a request names in its unencrypted header, or null when the bytes do not start a request this build
 * opens. Nothing is proved: anyone who saw a request can copy the key, which only opening the request checks.
 */
export function requestDeviceOf(head: Uint8Array): Uint8Array | null {
  if (head.length >= REQUEST_HEADER && startsWith(head, MAGIC) && head[MAGIC.length] === REQUEST) return head.slice(DEVICE_AT, REQUEST_HEADER);
  if (head.length >= V2_REQUEST_HEADER && startsWith(head, MAGIC_V2) && head[MAGIC_V2.length] === REQUEST) return head.slice(V2_REQUEST_HEADER - KEY_BYTES, V2_REQUEST_HEADER);
  return null;
}

const isNotice = (bytes: Uint8Array): boolean => bytes.length >= STATUS_AT && startsWith(bytes, NOTICE_MAGIC) && bytes[NOTICE_MAGIC.length] === NOTICE;

/**
 * What a home computer sends back, unsealed, for a request in a version of the sealed messages it does not open, so
 * the device hears "one of us needs an update" in place of silence; null for anything else, which gets no answer.
 * Nothing in the request was opened, so the notice says only which versions this build opens. Send it where an
 * answer would go, and on the home network as the body of the 400.
 * @public
 */
export function homeVersionNotice(request: Uint8Array): Uint8Array<ArrayBuffer> | null {
  if (request.length < STATUS_AT || !startsWith(request, FAMILY) || request[MAGIC.length] !== REQUEST) return null;
  const version = (request[FAMILY.length] as number) - 0x30;
  const [lowest, highest] = SYNC_FORMATS['home-channel'];
  if (version < 1 || version > 9 || (version >= lowest && version <= highest)) return null;
  const speaks: SyncSpeaks = { keepwell: SYNC_KEEPWELL_VERSION, formats: { 'home-channel': [lowest, highest] } };
  return concat(NOTICE_MAGIC, [NOTICE], request.subarray(ID_AT, STATUS_AT), utf8(JSON.stringify({ speaks })));
}

/**
 * The error a version notice for request `id` stands for, or null when `answer` is not one. The notice is unsealed,
 * so anyone on the path can send it: it only ever fails the request it names, as dropping the request would, and
 * never changes what this device sends.
 */
function noticeError(answer: Uint8Array, id: Uint8Array): SyncError | null {
  if (!isNotice(answer) || !same(answer.subarray(ID_AT, STATUS_AT), id) || answer.length > MAX_NOTICE_BYTES) return null;
  let speaks: SyncSpeaks | null = null;
  try {
    speaks = readSpeaks((JSON.parse(fromUtf8(answer.subarray(STATUS_AT))) as { speaks?: unknown } | null)?.speaks);
  } catch {}
  const opens = speaks && Object.hasOwn(speaks.formats, 'home-channel') ? speaks.formats['home-channel'] : undefined;
  if (!speaks || !opens) return null;
  if (opens[1] < SENDS) return otherOutdated(`the home computer runs keepwell ${speaks.keepwell}, which is too old for this app: update the app on the home computer`);
  if (opens[0] > SENDS) return updateNeeded('home-channel', opens[0], `the oldest the home computer (keepwell ${speaks.keepwell}) opens`);
  // It says it opens what was sent, so it is not the reason nothing opened.
  return null;
}

/** Opens a request sealed to this home computer, or null when it is malformed or was not sealed to this home's key. */
export async function openRequest(home: HomeKeyPair, sessions: HomeSessions, bytes: Uint8Array): Promise<OpenedRequest | null> {
  if (startsWith(bytes, MAGIC_V2)) return openRequestV2(home, bytes);
  if (bytes.length < REQUEST_HEADER || !startsWith(bytes, MAGIC) || bytes[MAGIC.length] !== REQUEST) return null;
  const header = bytes.slice(0, REQUEST_HEADER);
  const devicePublic = header.slice(DEVICE_AT, REQUEST_HEADER);
  // The device key in the header is the auth sender, so a request opens only for the device it names.
  const receiver = await openFrom({ own: home.privateKey, enc: header.slice(ENC_AT, DEVICE_AT), info: INFO, from: devicePublic });
  const inner = await receiver?.open(bytes.subarray(REQUEST_HEADER), header);
  if (!receiver || !inner) return null;
  const sessionId = header.subarray(SESSION_AT, ENC_AT);
  const known = sessionId.some((b) => b !== 0);
  // Without a session key nothing secret may travel, so only an empty request, a hello, is let through.
  if (!known && inner.length > 0) return null;
  const ephemeral = header.slice(EPHEMERAL_AT, SESSION_AT);
  const opened = {
    requestId: hex(header.subarray(ID_AT, TIME_AT)),
    sentAt: Number(new DataView(header.buffer, TIME_AT, 8).getBigUint64(0)),
    devicePublic,
  };
  const privateKey = known ? await sessions.find(sessionId) : null;
  const answer = (status: number) => sealer(sessions, header.slice(0, TIME_AT), ephemeral, receiver, status);
  if (known && !privateKey) return { ...opened, body: new Uint8Array(), sessionUnknown: true, seal: answer(SESSION_UNKNOWN) };
  const body = privateKey ? await decryptInner(receiver, privateKey, ephemeral, inner, header) : inner;
  return body ? { ...opened, body, seal: answer(ANSWERED) } : null;
}

async function decryptInner(receiver: { secret(label: Uint8Array): Promise<Uint8Array<ArrayBuffer>> }, session: CryptoKey, ephemeral: Uint8Array, inner: Uint8Array, header: Uint8Array): Promise<Uint8Array | null> {
  try {
    const key = await mixedKey(await receiver.secret(utf8(REQUEST_LABEL)), await dh(session, ephemeral), REQUEST_LABEL);
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: REQUEST_NONCE, additionalData: new Uint8Array(header) }, key, new Uint8Array(inner)));
  } catch {
    return null;
  }
}

/** Seals answers with a fresh ephemeral key each, whose private half is dropped as soon as the answer is sealed. */
function sealer(sessions: HomeSessions, head: Uint8Array, deviceEphemeral: Uint8Array, receiver: { secret(label: Uint8Array): Promise<Uint8Array<ArrayBuffer>> }, status: number) {
  return async (answer: Uint8Array): Promise<Uint8Array<ArrayBuffer>> => {
    const ephemeral = await ephemeralPair();
    const session = await sessions.current();
    const header = concat(MAGIC, [RESPONSE], head.subarray(ID_AT, TIME_AT), [status], ephemeral.publicKey, session.id, session.publicKey);
    const key = await mixedKey(await receiver.secret(utf8(RESPONSE_LABEL)), await dh(ephemeral.privateKey, deviceEphemeral), RESPONSE_LABEL);
    const iv = randomBytes(NONCE_BYTES);
    return concat(header, iv, new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: header }, key, new Uint8Array(answer))));
  };
}

async function openRequestV2(home: HomeKeyPair, bytes: Uint8Array): Promise<OpenedRequest | null> {
  if (bytes.length < V2_REQUEST_HEADER || bytes[MAGIC_V2.length] !== REQUEST) return null;
  const header = bytes.slice(0, V2_REQUEST_HEADER);
  const timeAt = ID_AT + REQUEST_ID_BYTES;
  const encAt = timeAt + 8;
  const deviceAt = encAt + ENC_BYTES;
  const id = header.slice(ID_AT, timeAt);
  const devicePublic = header.slice(deviceAt, deviceAt + KEY_BYTES);
  const receiver = await openFrom({ own: home.privateKey, enc: header.slice(encAt, deviceAt), info: V2_INFO, from: devicePublic });
  const body = await receiver?.open(bytes.subarray(V2_REQUEST_HEADER), header);
  if (!receiver || !body) return null;
  const response = await importAes(await receiver.secret(V2_RESPONSE_LABEL));
  const responseHeader = concat(MAGIC_V2, [RESPONSE], id);
  return {
    requestId: hex(id),
    sentAt: Number(new DataView(header.buffer, timeAt, 8).getBigUint64(0)),
    devicePublic,
    body,
    seal: async (answer) => {
      const iv = randomBytes(NONCE_BYTES);
      return concat(responseHeader, iv, new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: responseHeader }, response, new Uint8Array(answer))));
    },
  };
}
