/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Sealing a pool's settings under the account key, kept apart so the pool and its settings can both use it. */
import { fromUtf8, randomBytes, utf8 } from './bytes.js';
import type { SyncPoolCopies } from './pool.js';
import type { SyncPoolSettings, SyncPoolSettingsDrive } from './poolSettings.js';
import { isNewer, updateNeeded } from './formats.js';
import { SyncError } from './types.js';

/** Where the settings live on each drive, beside the pool's lease and outside the account's namespace. */
export const SETTINGS_FILE = 'pool/settings.sealed';
const FORMAT = 1;

const keyOf = async (accountKey: Uint8Array): Promise<CryptoKey> => {
  const base = await crypto.subtle.importKey('raw', new Uint8Array(accountKey), 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(), info: utf8('keepwell pool settings v1') }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
};

export async function sealSettings(accountKey: Uint8Array, settings: SyncPoolSettings): Promise<Uint8Array<ArrayBuffer>> {
  const iv = randomBytes(12);
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8(SETTINGS_FILE) }, await keyOf(accountKey), utf8(JSON.stringify({ format: FORMAT, ...settings }))));
  const out = new Uint8Array(12 + body.length);
  out.set(iv);
  out.set(body, 12);
  return out;
}

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;

export async function openSettings(accountKey: Uint8Array, bytes: Uint8Array): Promise<SyncPoolSettings> {
  let parsed: unknown;
  try {
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: new Uint8Array(bytes.subarray(0, 12)), additionalData: utf8(SETTINGS_FILE) }, await keyOf(accountKey), new Uint8Array(bytes.subarray(12)));
    parsed = JSON.parse(fromUtf8(new Uint8Array(plain)));
  } catch {
    throw new SyncError('unreadable', 'the pool settings were not sealed with this account key');
  }
  const s = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as Partial<SyncPoolSettings> & { format?: unknown };
  const isFlag = (v: unknown) => v === undefined || typeof v === 'boolean';
  const drivesOk =
    Array.isArray(s.drives) &&
    s.drives.length > 0 &&
    new Set(s.drives.map((d: { id?: unknown } | null) => d?.id)).size === s.drives.length &&
    s.drives.every(
      (d: Partial<SyncPoolSettingsDrive> | null) =>
        typeof d === 'object' &&
        d !== null &&
        typeof d.id === 'string' &&
        typeof d.provider === 'string' &&
        isCount(d.limitBytes) &&
        isFlag(d.balancing) &&
        isFlag(d.removing) &&
        (d.maxFileBytes === undefined || isCount(d.maxFileBytes)),
    );
  const isCopies = (n: unknown) => Number.isInteger(n) && (n as number) >= 1;
  const c = s.copies as unknown;
  const copiesOk =
    isCopies(c) ||
    (typeof c === 'object' && c !== null && isCopies((c as SyncPoolCopies).smallCopies) && isCopies((c as SyncPoolCopies).largeCopies) && isCount((c as SyncPoolCopies).largeFromBytes));
  if (isNewer('pool-settings', s.format)) throw updateNeeded('pool-settings', s.format, 'the pool settings');
  if (s.format !== FORMAT || !drivesOk || !copiesOk || !isCount(s.updatedAt) || (s.balanceEveryMs !== undefined && !isCount(s.balanceEveryMs))) {
    throw new SyncError('unreadable', 'the pool settings are not in a format this version reads');
  }
  const { format: _format, ...settings } = s;
  return settings as SyncPoolSettings;
}

