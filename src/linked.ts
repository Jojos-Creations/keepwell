/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Linked devices: a Tiamat Drive account with no email, made by the app and joined by the user's other devices with a code. */
import type { SyncInvite } from './account.js';
import { splitInvite } from './account.js';
import { ACCOUNT_TIMEOUT_MS } from './auth.js';
import type { Sync } from './engine.js';
import { signedBy } from './shares.js';
import { SyncError } from './types.js';

/**
 * Options for {@link linkedDevices}.
 * @public
 */
export interface LinkedDevicesOptions {
  /** The account server's origin, the same as the {@link tiamat} provider's. Default `https://account.trytiamat.com`. */
  readonly origin?: string;
  /** This device's name as the account lists it. */
  readonly deviceName?: string;
  /** Replaces the global `fetch`, for tests. */
  readonly fetch?: typeof fetch;
}

/**
 * A device of a Linked devices account.
 * @public
 */
export interface LinkedDevice {
  readonly id: string;
  readonly label: string;
  /** ISO 8601. */
  readonly createdAt: string;
  /** ISO 8601, to the hour. */
  readonly lastUsedAt: string;
  /** True for the device asking. */
  readonly current: boolean;
}

/**
 * Linked devices for a {@link Sync} on the {@link tiamat} provider. Every call that signs in leaves the sync signed in
 * as after `finishSignIn`; the account key is then set up, recovered or paired as on any Tiamat account.
 * @public
 */
export interface LinkedDevices {
  /** Makes a new account with no email and signs this device in to it. */
  start(): Promise<void>;
  /** Signs this device in to the account another device's {@link LinkedDevices.code} came from. Rejects `wrong-code` for a used, expired or mistyped code. */
  join(code: string): Promise<void>;
  /** Makes a join code and opens an invite with it ({@link Sync.startInvite}): one code for a new device to sign in and get the keys with. Then call {@link Sync.checkInvite} every few seconds while it is shown. */
  invite(): Promise<SyncInvite>;
  /** Signs this device in with an invite's join part, then asks for the keys with its secret; call {@link Sync.checkPairing} every few seconds until it resolves `paired`. Rejects `wrong-code` for a used, expired or mistyped code. */
  joinInvite(code: string, deviceName: string): Promise<void>;
  /** A code for another device to join with: 10 characters, good once for ten minutes. Show it grouped, such as `ABCDE-FGHJK`; spaces, dashes and case are forgiven. Works on any Tiamat account, not only a Linked devices one, so a signed-in desktop can sign a phone in. */
  code(): Promise<{ readonly code: string; readonly expiresAt: number }>;
  devices(): Promise<LinkedDevice[]>;
  /** Signs another device out of the account. */
  removeDevice(id: string): Promise<void>;
  /** Deletes the account and everything stored in it, for every device; this device is then signed out. */
  deleteAll(): Promise<void>;
}

/**
 * Linked devices over `sync`, which must use the {@link tiamat} provider for the same origin. The account server
 * treats the account as any other for storage and the relay; only its sign-in differs.
 * @public
 */
export function linkedDevices(sync: Sync, { origin = 'https://account.trytiamat.com', deviceName, fetch: fetchFn = (...a) => fetch(...a) }: LinkedDevicesOptions = {}): LinkedDevices {
  const base = `${origin.replace(/\/$/, '')}/v1/linked`;
  const signed = signedBy(sync);
  async function once(path: string, body: unknown, token: string | null): Promise<Record<string, unknown>> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (token !== null) headers.Authorization = `Bearer ${token}`;
    const signal = AbortSignal.timeout(ACCOUNT_TIMEOUT_MS);
    const res = await fetchFn(`${base}/${path}`, body === undefined ? { headers, signal } : { method: 'POST', headers, body: JSON.stringify(body), signal });
    const reply = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (res.ok) return reply;
    if (reply.error === 'wrong_code') throw new SyncError('wrong-code', 'that code is not one the account server knows, or it was used or is more than ten minutes old', res.status);
    if (res.status === 401) throw new SyncError('unauthorized', 'the account server refused this device\'s sign-in', 401);
    // A locked store's refusal of a sign-in it does not serve, which the sync's token access proves for and asks again.
    if (res.status === 403 && reply.error === 'not_member') throw new SyncError('not-member', 'Tiamat Drive is locked to the account\'s member devices, and this sign-in has not proved it is one', 403);
    throw new SyncError('http', `the account server answered ${res.status}${typeof reply.error === 'string' ? ` ${reply.error}` : ''}`, res.status);
  }
  const call = (path: string, body?: unknown, signedIn = true): Promise<Record<string, unknown>> => (signedIn ? signed((token) => once(path, body, token)) : once(path, body, null));
  const signInThrough = async (path: string, extra: Record<string, unknown>) => {
    const reply = await call(path, { authorizeUrl: await sync.signInUrl(), ...(deviceName ? { deviceName } : {}), ...extra }, false);
    if (typeof reply.redirectTo !== 'string') throw new SyncError('http', 'the account server answered without a sign-in');
    await sync.finishSignIn(reply.redirectTo);
  };
  return {
    start: () => signInThrough('new', {}),
    join: (code) => signInThrough('join', { code }),
    async invite() {
      const reply = await call('code', {});
      return sync.startInvite(String(reply.code));
    },
    async joinInvite(code, name) {
      const parts = splitInvite(code);
      if (!parts) throw new SyncError('wrong-code', 'an invite code is 36 characters');
      await signInThrough('join', { code: parts.joinCode });
      await sync.requestPairing(name, { invite: code });
    },
    async code() {
      const reply = await call('code', {});
      return { code: String(reply.code), expiresAt: Date.parse(String(reply.expiresAt)) };
    },
    async devices() {
      return (await call('devices')).devices as LinkedDevice[];
    },
    async removeDevice(id) {
      await call('devices/remove', { id });
    },
    async deleteAll() {
      await call('delete', {});
      await sync.signOut().catch(() => undefined);
    },
  };
}
