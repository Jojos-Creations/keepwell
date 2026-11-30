/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** The recovery copy: the user's recovery code, locked on the device, kept by the Tiamat account server. */
import { prfSealer } from './biometric.js';
import { aesKey, b64url, fromB64url, fromUtf8, randomBytes, utf8 } from './bytes.js';
import { bearer, type Call } from './http.js';
import { isNewer, updateNeeded } from './formats.js';
import { SyncError, type SyncProvider } from './types.js';

/**
 * How a recovery copy is locked: `passkey` by a synced passkey's PRF output, `pin` by a key held in a PIN vault.
 * @public
 */
export type SyncRecoveryLockKind = 'passkey' | 'pin';

/**
 * Whether the server keeps a recovery copy for this account.
 * @public
 */
export interface SyncRecoveryCopyStatus {
  readonly stored: boolean;
  readonly kind: SyncRecoveryLockKind | null;
  /** When the current copy was stored, epoch ms, or null. */
  readonly storedAt: number | null;
}

/**
 * A recovery copy as downloaded, still locked. `hint` is what the app stored beside it to find the right passkey or
 * vault, such as a credential id and PRF salt.
 * @public
 */
export interface SyncLockedRecoveryCopy {
  readonly kind: SyncRecoveryLockKind;
  readonly hint: string;
  readonly storedAt: number;
  /** The locked bytes, opaque to the app. */
  readonly sealed: string;
}

/**
 * A lock made from a passkey that syncs between the user's devices (iCloud Keychain, Google Password Manager), so a
 * new device can open the copy after every old one is lost. Same shape as {@link SyncBiometricKey}. Apps do not lock
 * new copies with it (SPEC.md "Recovery copy"); it remains so a copy already locked this way opens.
 * @public
 */
export interface SyncPasskeyLock {
  seal(plain: Uint8Array): Promise<Uint8Array>;
  open(sealed: Uint8Array): Promise<Uint8Array>;
}

/**
 * A PIN vault the host runs, such as a Juicebox client over several independent realms: it keeps a 32-byte key that
 * only the right PIN recovers, and stops answering after the guesses allowed at `register`. Its errors (wrong PIN,
 * no guesses left, realm unreachable) reach the caller unchanged. The host feeds it `pinTokens()`. The copy is out of
 * the account server's reach only while the realms are run by others than the server's owner; one party running them
 * all could try every PIN.
 * @public
 */
export interface SyncPinVault {
  register(pin: string, secret: Uint8Array): Promise<void>;
  recover(pin: string): Promise<Uint8Array>;
  delete(): Promise<void>;
}

/**
 * The calls on the user's recovery copy, which apps keep on by default and the user may switch off. The code is
 * locked on the device before it is sent, so the server cannot open it without the PIN, which the vault lets anyone try
 * only a few times. That holds only while the vault's realms are run by others than the account server's owner.
 * SPEC.md "Recovery copy" is the API and the rules for apps.
 * @public
 */
export interface SyncRecoveryCopy {
  status(): Promise<SyncRecoveryCopyStatus>;
  /**
   * Locks `code` with the passkey and stores it, replacing any copy.
   * @deprecated Apps should not lock new copies with a passkey: whoever owns its domain can open them. Use
   * {@link SyncRecoveryCopy.lockWithPin}. Opening an existing passkey copy with `open` still works.
   */
  lockWithPasskey(code: string, lock: SyncPasskeyLock, hint?: string): Promise<SyncRecoveryCopyStatus>;
  /**
   * Locks `code` under a fresh key kept in `vault` behind `pin`, and stores it, replacing any copy. Rejects when the
   * vault cannot take the key (a copy stored before stays and opens as it did) or when the copy cannot be stored
   * (the vault then holds the new key, so a copy stored before is removed, best effort, rather than left unopenable):
   * lock again before the app moves on.
   */
  lockWithPin(code: string, pin: string, vault: SyncPinVault, hint?: string): Promise<SyncRecoveryCopyStatus>;
  /** Downloads the locked copy; the server emails the account that it did. Rejects with `not-stored` when there is none. */
  read(): Promise<SyncLockedRecoveryCopy>;
  /** Opens a downloaded copy into the recovery code. Rejects with `wrong-code` when the passkey or vault key does not open it. */
  open(copy: SyncLockedRecoveryCopy, unlock: { readonly passkey: SyncPasskeyLock } | { readonly pin: string; readonly vault: SyncPinVault }): Promise<string>;
  /** Deletes the copy, and the vault's key when `vault` is given. The app then makes a new recovery code. */
  remove(vault?: SyncPinVault): Promise<void>;
  /** Short-lived tokens for the PIN vault's realms, by realm id. Rejects with `http` 503 until the server has realms. */
  pinTokens(): Promise<Record<string, string>>;
}

/**
 * A passkey lock from a WebAuthn PRF output, as {@link prfBiometricKey} but under its own key, so the same passkey
 * used for both never seals one under the other's key. `prf` asks the passkey with user verification required and the
 * salt kept in the copy's hint.
 * @deprecated Apps should not lock new copies with a passkey: whoever owns its domain can open them. Use
 * {@link SyncRecoveryCopy.lockWithPin}. Opening an existing passkey copy with this still works.
 * @public
 */
export function prfPasskeyLock(prf: () => Promise<Uint8Array>): SyncPasskeyLock {
  return prfSealer(prf, 'keepwell recovery copy v1 prf');
}

// The PIN path seals under a key only the vault holds, so neither the vault nor our server alone has the code.
const PIN_AAD = utf8('keepwell recovery copy v1 pin');

async function sealWithKey(key: Uint8Array, plain: Uint8Array): Promise<Uint8Array> {
  const nonce = randomBytes(12);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce, additionalData: PIN_AAD }, await aesKey(key), new Uint8Array(plain)));
  const out = new Uint8Array(12 + sealed.length);
  out.set(nonce);
  out.set(sealed, 12);
  return out;
}

const openWithKey = async (key: Uint8Array, sealed: Uint8Array) =>
  new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: sealed.slice(0, 12), additionalData: PIN_AAD }, await aesKey(key), sealed.slice(12)));

/** The recovery-copy calls at `origin` for one access token. */
export function recoveryCopyAt(call: Call, origin: string, token: string): SyncRecoveryCopy {
  const base = `${origin}/v1/recovery-copy`;
  const status = async (res: Response) => (await res.json()) as SyncRecoveryCopyStatus;
  const put = async (kind: SyncRecoveryLockKind, hint: string, sealed: Uint8Array) =>
    status(await call(base, { method: 'PUT', headers: { ...bearer(token), 'Content-Type': 'application/json' }, body: JSON.stringify({ kind, box: JSON.stringify({ format: 1, hint, sealed: b64url(sealed) }) }) }));
  return {
    status: async () => status(await call(base, { headers: bearer(token) })),
    lockWithPasskey: async (code, lock, hint = '') => put('passkey', hint, await lock.seal(utf8(code))),
    lockWithPin: async (code, pin, vault, hint = '') => {
      const key = randomBytes(32);
      await vault.register(pin, key);
      try {
        return await put('pin', hint, await sealWithKey(key, utf8(code)));
      } catch (error) {
        // The vault now holds the new key, so a copy stored before is sealed under a key nothing opens: do not leave it standing as a way back.
        await call(base, { method: 'DELETE', headers: bearer(token) }).catch(() => undefined);
        throw error;
      }
    },
    read: async () => {
      const res = await call(`${base}/box`, { headers: bearer(token) }, [404]);
      if (res.status === 404) throw new SyncError('not-stored', 'this account has no recovery copy', 404);
      const r = (await res.json()) as { kind: SyncRecoveryLockKind; storedAt: number; box: string };
      const box = JSON.parse(r.box) as { format?: unknown; hint?: unknown; sealed?: unknown };
      if (isNewer('recovery-copy', box.format)) throw updateNeeded('recovery-copy', box.format, 'the recovery copy');
      if (box.format !== 1 || typeof box.sealed !== 'string') throw new SyncError('unreadable', 'the recovery copy is not in a format this version reads');
      return { kind: r.kind, storedAt: r.storedAt, hint: typeof box.hint === 'string' ? box.hint : '', sealed: box.sealed };
    },
    open: async (copy, unlock) => {
      const sealed = fromB64url(copy.sealed);
      let plain: Uint8Array;
      if ('passkey' in unlock) {
        if (copy.kind !== 'passkey') throw new SyncError('wrong-code', 'this recovery copy is locked with a PIN');
        try {
          plain = await unlock.passkey.open(sealed);
        } catch {
          throw new SyncError('wrong-code', 'this passkey does not open the recovery copy');
        }
      } else {
        if (copy.kind !== 'pin') throw new SyncError('wrong-code', 'this recovery copy is locked with a passkey');
        // A wrong PIN is the vault's own error, so the app can show the guesses left.
        const key = await unlock.vault.recover(unlock.pin);
        try {
          plain = await openWithKey(key, sealed);
        } catch {
          throw new SyncError('wrong-code', "the vault's key does not open the recovery copy");
        }
      }
      return fromUtf8(plain);
    },
    remove: async (vault) => {
      await vault?.delete();
      await call(base, { method: 'DELETE', headers: bearer(token) });
    },
    pinTokens: async () => ((await (await call(`${base}/pin-tokens`, { method: 'POST', headers: bearer(token) })).json()) as { tokens: Record<string, string> }).tokens,
  };
}

/** The provider's recovery-copy calls, each made with the sync's current access token, or undefined without them. */
export function recoveryCopyOf(provider: SyncProvider, withToken: <T>(task: (token: string) => Promise<T>) => Promise<T>): SyncRecoveryCopy | undefined {
  const at = provider.recoveryCopy?.bind(provider);
  if (!at) return undefined;
  return {
    status: () => withToken((t) => at(t).status()),
    lockWithPasskey: (code, lock, hint) => withToken((t) => at(t).lockWithPasskey(code, lock, hint)),
    lockWithPin: (code, pin, vault, hint) => withToken((t) => at(t).lockWithPin(code, pin, vault, hint)),
    read: () => withToken((t) => at(t).read()),
    open: (copy, unlock) => withToken((t) => at(t).open(copy, unlock)),
    remove: (vault) => withToken((t) => at(t).remove(vault)),
    pinTokens: () => withToken((t) => at(t).pinTokens()),
  };
}
