/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * Web allow: a phone that holds the Files key lets a browser page open the Files list, by the page showing a QR code and
 * the phone scanning it. SPEC.md "Web allow" holds the format.
 */
import { b64url, concat, fields, fromB64url, hex, hkdf, randomBytes } from './bytes.js';
import { isNewer, updateNeeded } from './formats.js';
import { deriveKeyPair, openFrom, sealTo } from './hpke.js';
import { SyncError, type SyncKv } from './types.js';

const FORMAT = 1;
const PREFIX = 'tw';
const ID_BYTES = 16;
const SECRET_BYTES = 16;
const READ_BYTES = 32;
const ACCOUNT_ID_MAX = 256;
const PUB_BYTES = 32;
const KEY_BYTES = 32;
const LIMIT_MS = 120_000;
const POLL_MS = 1500;
const HOUR_MS = 3_600_000;
const MAX_FAILURES = 3;
const FAILURES_ENTRY = 'web-allow-failures';
// `tw` and a version number, then a dot: a reader can tell a later version from a foreign code before it decodes anything.
const PAYLOAD = /^tw([0-9]{1,4})\.([\s\S]*)$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const REQUEST_ID = /^[0-9a-f]{32}$/;
const GRANT_MAC_INFO = 'keepwell web-allow v1 mac';

/** The most a page waits for a grant, in ms, from the moment it shows the code. */
export const SYNC_WEB_ALLOW_MS = LIMIT_MS;

/**
 * The phone's answer, as the account server carries it: `v` is the format version and the rest is base64url.
 * @public
 */
export interface SyncWebAllowGrant {
  /** The `web-allow` format version, 1. */
  readonly v: number;
  /** The id of the account whose phone answered. The page learns the account from here, and only a grant whose tag holds is believed. */
  readonly accountId: string;
  /** HPKE's `enc`, 32 bytes. */
  readonly enc: string;
  /** The Files key sealed to the page's one-time public key. */
  readonly sealed: string;
  /** The tag only a holder of the QR code's secret can make, over the format, request id, `accountId`, `enc` and `sealed`. */
  readonly mac: string;
}

/**
 * A request a page has started. It holds a one-time private key and secret in memory until the first good grant, the
 * end of the wait or two minutes, whichever is first.
 * @public
 */
export interface SyncWebAllowRequest {
  /** 32 lowercase hex digits. The page tells the account server this id; the server and the phone use it as the request's name. */
  readonly requestId: string;
  /** The text to show as a QR code. It carries the one-time secret, so the page shows it and sends it nowhere. */
  readonly qrPayload: string;
  /** Epoch ms, by the page's clock, when the request stops being open. */
  readonly expiresAt: number;
  /**
   * 64 lowercase hex digits, a 32-byte secret that the page keeps to itself and shows the account server on each ask for
   * the grant. It is not in the code, so a bystander who photographs the QR code cannot ask for the grant.
   */
  readonly readSecret: string;
  /** 64 lowercase hex digits: SHA-256 of the 32 raw bytes of `readSecret`. The page tells the server this when it starts, and never the secret. */
  readonly readHash: string;
  /** True until the private key and secret have been dropped. */
  readonly open: boolean;
  /**
   * Asks `fetchGrant` for the phone's grant until one opens, and resolves with the 32-byte Files key and the id of the
   * account that approved, which the page shows to the person: the page named no account, so this is the only place it
   * learns one, and the grant must have a valid tag to be believed. A grant that does not check is skipped and the wait goes on, since one forged beside the real one must not end it. A grant in
   * a later `web-allow` version rejects with `update-needed` and leaves the request open. An error from `fetchGrant`
   * rejects and leaves it open too. The wait rejects with `expired` at the limit and with the signal's reason when
   * `signal` aborts, and the request is closed either way.
   */
  waitForGrant(fetchGrant: (signal?: AbortSignal) => Promise<SyncWebAllowGrant | null>, options?: SyncWebAllowWaitOptions): Promise<SyncWebAllowOpened>;
}

/**
 * How a page waits for a grant.
 * @public
 */
export interface SyncWebAllowWaitOptions {
  /** Ends the wait and closes the request. */
  readonly signal?: AbortSignal;
  /** How long the request may stay open, from when it was started. Default and most: 120000. */
  readonly timeoutMs?: number;
  /** How long between asks, in ms. Default 1500. */
  readonly pollMs?: number;
}

/**
 * What a page has when a grant opens: the Files key and the account whose phone approved.
 * @public
 */
export interface SyncWebAllowOpened {
  /** The 32-byte Files key. */
  readonly filesKey: Uint8Array;
  /**
   * The account that approved. It is whoever's phone scanned first, not necessarily the person at the screen, so show it
   * and let the person stop if it is not theirs.
   */
  readonly accountId: string;
}

interface Live {
  readonly own: CryptoKey;
  readonly secret: Uint8Array<ArrayBuffer>;
}

const macKey = async (secret: Uint8Array, use: 'sign' | 'verify') => crypto.subtle.importKey('raw', await hkdf(secret, GRANT_MAC_INFO), { name: 'HMAC', hash: 'SHA-256' }, false, [use]);
const macInput = (requestId: string, accountId: string, enc: string, sealed: string) => fields('web-allow grant', FORMAT, requestId, accountId, enc, sealed);
// The same bindings go to HPKE as info and as associated data, so a seal made for one request or account opens for no other.
const binding = (requestId: string, accountId: string) => fields('keepwell web-allow', FORMAT, requestId, accountId);

const TIMED_OUT = Symbol('timed out');
function within<T>(ms: number, task: Promise<T>): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const lapse = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ms);
  });
  return Promise.race([task, lapse]).finally(() => clearTimeout(timer));
}

const pause = (ms: number, signal: AbortSignal | undefined) =>
  new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });

/** The Files key and account in a grant, or null when the grant does not check. A grant in a later version throws `update-needed`. */
async function openGrant(grant: unknown, requestId: string, live: Live): Promise<SyncWebAllowOpened | null> {
  if (grant === null || typeof grant !== 'object') return null;
  const { v, accountId, enc, sealed, mac } = grant as Partial<Record<keyof SyncWebAllowGrant, unknown>>;
  if (isNewer('web-allow', v)) throw updateNeeded('web-allow', v, 'the phone\'s answer');
  if (v !== FORMAT || typeof enc !== 'string' || typeof sealed !== 'string' || typeof mac !== 'string') return null;
  if (typeof accountId !== 'string' || accountId.length === 0 || accountId.length > ACCOUNT_ID_MAX) return null;
  try {
    // The MAC first, with the account id the grant names: nothing from the server, that id included, is believed until a phone that scanned the code vouches for it.
    if (!(await crypto.subtle.verify('HMAC', await macKey(live.secret, 'verify'), fromB64url(mac), macInput(requestId, accountId, enc, sealed)))) return null;
    const bound = binding(requestId, accountId);
    const key = await (await openFrom({ own: live.own, enc: fromB64url(enc), info: bound }))?.open(fromB64url(sealed), bound);
    return key?.length === KEY_BYTES ? { filesKey: key, accountId } : null;
  } catch {
    return null;
  }
}

/**
 * Starts a request: a one-time key pair, a secret, a request id and a read secret, and the text for the QR code. The
 * text is `tw1.` then base64url of the request id (16 bytes), the public key (32) and the secret (16): not a link, so no
 * phone opens it as one. The phone gets the key and the secret from the screen and never from the server. The page
 * names no account; it learns which one from the grant that opens.
 * @public
 */
export async function startWebAllow(): Promise<SyncWebAllowRequest> {
  const id = randomBytes(ID_BYTES);
  const secret = randomBytes(SECRET_BYTES);
  const seed = randomBytes(32);
  const pair = await deriveKeyPair(seed);
  seed.fill(0);
  const requestId = hex(id);
  const read = randomBytes(READ_BYTES);
  const readSecret = hex(read);
  const readHash = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', read)));
  read.fill(0);
  const qrPayload = `${PREFIX}${FORMAT}.${b64url(concat(id, pair.publicKey, secret))}`;
  const startedAt = Date.now();
  let live: Live | null = { own: pair.privateKey, secret };
  const current = (): Live | null => live;
  const close = () => {
    live?.secret.fill(0);
    live = null;
    clearTimeout(timer);
  };
  // The page's own clock ends the request, so a wait stuck in a call to the server cannot keep the key past the limit.
  const timer = setTimeout(close, LIMIT_MS);
  (timer as { unref?: () => void }).unref?.();
  const expired = () => new SyncError('expired', 'the web allow request has run out of time');

  return {
    requestId,
    qrPayload,
    readSecret,
    readHash,
    expiresAt: startedAt + LIMIT_MS,
    get open() {
      return current() !== null;
    },
    async waitForGrant(fetchGrant, { signal, timeoutMs = LIMIT_MS, pollMs = POLL_MS } = {}) {
      const deadline = startedAt + Math.min(timeoutMs, LIMIT_MS);
      const stop = (reason: unknown): never => {
        close();
        throw reason;
      };
      for (;;) {
        if (signal?.aborted) stop(signal.reason);
        const left = deadline - Date.now();
        if (current() === null || left <= 0) stop(expired());
        let grant: SyncWebAllowGrant | null | typeof TIMED_OUT;
        try {
          grant = await within(left, fetchGrant(signal));
        } catch (e) {
          // A failed ask leaves the request open for another call; an abort does not.
          if (signal?.aborted) stop(signal.reason);
          throw e;
        }
        if (signal?.aborted) stop(signal.reason);
        const own = current();
        if (own === null || Date.now() >= deadline) stop(expired());
        if (grant !== null && grant !== TIMED_OUT && own) {
          const opened = await openGrant(grant, requestId, own);
          if (opened) {
            close();
            return opened;
          }
        }
        await pause(Math.max(0, Math.min(pollMs, deadline - Date.now())), signal);
      }
    },
  };
}

type Tally = { failures: number[]; blockedUntil: number };

async function readTally(kv: SyncKv): Promise<Tally> {
  try {
    const t = JSON.parse((await kv.get(FAILURES_ENTRY)) || '{}') as Partial<Tally>;
    const failures = Array.isArray(t.failures) ? t.failures.filter((n): n is number => typeof n === 'number') : [];
    return { failures, blockedUntil: typeof t.blockedUntil === 'number' ? t.blockedUntil : 0 };
  } catch {
    return { failures: [], blockedUntil: 0 };
  }
}

async function recordFailure(kv: SyncKv, now: number): Promise<number | null> {
  const t = await readTally(kv);
  const recent = [...t.failures.filter((at) => at > now - HOUR_MS && at <= now), now];
  const blocked = recent.length >= MAX_FAILURES;
  await kv.set(FAILURES_ENTRY, JSON.stringify(blocked ? { failures: [], blockedUntil: now + HOUR_MS } : { failures: recent, blockedUntil: t.blockedUntil }));
  return blocked ? now + HOUR_MS : null;
}

/**
 * When this phone stops refusing web approvals, in epoch ms, or null when it is not refusing any. Show it to the person
 * when an answer comes back `blocked`, and warn them when a block starts.
 * @public
 */
export async function webAllowBlockedUntil(failures: SyncKv, now: () => number = Date.now): Promise<number | null> {
  const { blockedUntil } = await readTally(failures);
  return blockedUntil > now() ? blockedUntil : null;
}

/**
 * What a phone needs to answer a scanned code.
 * @public
 */
export interface SyncWebAllowAnswerOptions {
  /** The text the camera read. */
  readonly qrPayload: string;
  /**
   * The request id the account server confirmed when this phone claimed the code, or null when none was. A scan of any
   * other valid id is a wrong scan and counts as a failure. A null, or a value that is not 32 lowercase hex digits, is
   * refused as `not-claimed` and counts as nothing: the phone has no pending request, so no scan can be wrong against it.
   */
  readonly pending: string | null | undefined;
  /** The 32-byte Files key this phone holds. */
  readonly filesKey: Uint8Array;
  /** The phone's own unlock, biometric or PIN. Resolve true only for a person who passed it; a rejection counts as no. */
  readonly unlock: () => Promise<boolean>;
  /** This phone's account id. */
  readonly accountId: string;
  /** Where the phone keeps its failure count, which has to survive the app closing. */
  readonly failures: SyncKv;
  /** The phone's clock in epoch ms. Default `Date.now`. */
  readonly now?: () => number;
}

/**
 * How a phone's answer to a scan came out. `grant` is what to send to the account server. A refusal carries why:
 * `blocked` (three failures in an hour; `blockedUntil` says when it lifts), `bad-scan` (not a web allow code),
 * `not-pending` (a code for a request other than the pending one), `not-claimed` (the phone has no valid pending id yet;
 * claim the code with `webAllowRequestId` first), `unlock-refused` (the person did not unlock) or `update-needed` (the
 * code is in a later version).
 * @public
 */
export type SyncWebAllowAnswer =
  | { readonly ok: true; readonly grant: SyncWebAllowGrant }
  | { readonly ok: false; readonly reason: 'blocked' | 'bad-scan' | 'not-pending' | 'not-claimed' | 'unlock-refused' | 'update-needed'; readonly blockedUntil?: number };

type Scan = { kind: 'ok'; requestId: string; pub: Uint8Array; secret: Uint8Array } | { kind: 'newer' } | { kind: 'bad' };

function readPayload(text: string): Scan {
  const m = PAYLOAD.exec(text);
  if (!m) return { kind: 'bad' };
  const version = Number(m[1]);
  if (version === 0) return { kind: 'bad' };
  if (version > FORMAT) return { kind: 'newer' };
  if (!BASE64URL.test(m[2] as string)) return { kind: 'bad' };
  try {
    const raw = fromB64url(m[2] as string);
    if (raw.length !== ID_BYTES + PUB_BYTES + SECRET_BYTES) return { kind: 'bad' };
    return { kind: 'ok', requestId: hex(raw.slice(0, ID_BYTES)), pub: raw.slice(ID_BYTES, ID_BYTES + PUB_BYTES), secret: raw.slice(ID_BYTES + PUB_BYTES) };
  } catch {
    return { kind: 'bad' };
  }
}

/**
 * True for a request id in the one form every part of web allow uses: exactly 32 lowercase hex digits. Check an id with
 * this before it goes in a request or a route.
 * @public
 */
export const isWebAllowRequestId = (text: unknown): text is string => typeof text === 'string' && REQUEST_ID.test(text);

/**
 * What reading a scanned code for its request id gave: the id to claim at the account server, or why there is none.
 * @public
 */
export type SyncWebAllowRequestIdResult = { readonly ok: true; readonly requestId: string } | { readonly ok: false; readonly reason: 'bad-scan' | 'update-needed' };

/**
 * Reads the request id from a scanned code without answering it, so a phone can claim the request at the account server
 * first and answer with the id the server confirmed as `pending`. It asks nothing of the person, touches no failure
 * count and trusts nothing in the code beyond its shape: a code in a later version is `update-needed`, and anything
 * else that is not a web allow code is `bad-scan`.
 * @public
 */
export function webAllowRequestId(qrPayload: string): SyncWebAllowRequestIdResult {
  const scan = readPayload(typeof qrPayload === 'string' ? qrPayload : '');
  if (scan.kind === 'newer') return { ok: false, reason: 'update-needed' };
  if (scan.kind === 'bad') return { ok: false, reason: 'bad-scan' };
  return { ok: true, requestId: scan.requestId };
}

/**
 * Answers a scanned code: refuses unless it is a web allow code for the pending request and the person unlocks, then
 * seals the Files key to the page's public key and signs it, with this phone's account id, using the code's secret. A
 * scan that is not a web allow code, or names a request other than a valid pending one, counts as a failure; three in
 * an hour block approvals on this phone for an hour. A plain refusal at the unlock does not count, a code in a later
 * version is neither counted nor answered, and a phone with no valid pending id refuses as `not-claimed` without counting.
 * @public
 */
export async function answerWebAllow(options: SyncWebAllowAnswerOptions): Promise<SyncWebAllowAnswer> {
  if (options.filesKey.length !== KEY_BYTES) throw new TypeError(`the Files key is ${KEY_BYTES} bytes, not ${options.filesKey.length}`);
  if (options.accountId.length === 0 || options.accountId.length > ACCOUNT_ID_MAX) throw new TypeError(`the account id is 1 to ${ACCOUNT_ID_MAX} characters`);
  const now = options.now ?? Date.now;
  const blockedUntil = await webAllowBlockedUntil(options.failures, now);
  if (blockedUntil !== null) return { ok: false, reason: 'blocked', blockedUntil };
  const fail = async (reason: 'bad-scan' | 'not-pending'): Promise<SyncWebAllowAnswer> => {
    const until = await recordFailure(options.failures, now());
    return until === null ? { ok: false, reason } : { ok: false, reason, blockedUntil: until };
  };

  const scan = readPayload(options.qrPayload);
  if (scan.kind === 'newer') return { ok: false, reason: 'update-needed' };
  if (scan.kind === 'bad') return fail('bad-scan');
  // Not claimed is the app's state, not a wrong scan, so it must not count toward the block; only a valid pending id that differs does.
  if (!isWebAllowRequestId(options.pending)) return { ok: false, reason: 'not-claimed' };
  if (options.pending !== scan.requestId) return fail('not-pending');

  let unlocked = false;
  try {
    unlocked = (await options.unlock()) === true;
  } catch {
    unlocked = false;
  }
  if (!unlocked) return { ok: false, reason: 'unlock-refused' };

  const bound = binding(scan.requestId, options.accountId);
  let sender: Awaited<ReturnType<typeof sealTo>>;
  try {
    sender = await sealTo({ to: scan.pub, info: bound });
  } catch {
    // Not a valid public key: the code was made up, not made by a page.
    return fail('bad-scan');
  }
  const enc = b64url(sender.enc);
  const sealed = b64url(await sender.seal(options.filesKey, bound));
  const mac = b64url(new Uint8Array(await crypto.subtle.sign('HMAC', await macKey(scan.secret, 'sign'), macInput(scan.requestId, options.accountId, enc, sealed))));
  return { ok: true, grant: { v: FORMAT, accountId: options.accountId, enc, sealed, mac } };
}
