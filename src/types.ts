/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * The contracts of keepwell: what a host supplies (a device store), what a provider implements, and the one
 * error type. Nothing here knows an app's data shape.
 */
import type { SyncRecoveryCopy } from './recoveryCopy.js';

/**
 * A string key-value store on the device, where sync keeps its sign-in tokens and last-seen revisions, and also
 * document names, pinned keys and counters, and with a session the unsent and held documents themselves, unsealed.
 * Keep it where the user's documents are kept.
 * An empty string reads the same as a missing key.
 * @public
 */
export interface SyncKv {
  /** The stored value, or undefined. */
  get(key: string): Promise<string | undefined>;
  /** Stores `value`; an empty string clears the key. */
  set(key: string, value: string): Promise<void>;
}

/**
 * The OAuth 2 endpoints and client a provider signs in with. Sign-in always uses PKCE.
 * @public
 */
export interface SyncOAuth {
  /** The provider's authorization endpoint. */
  readonly authorizeUrl: string;
  /** The provider's token endpoint, which must allow cross-origin requests. */
  readonly tokenUrl: string;
  /** The app's public client id at the provider. */
  readonly clientId: string;
  /** Sent with token requests only where the provider requires one from public clients (Google). It is not a secret. */
  readonly clientSecret?: string;
  /** The space-separated scopes; absent uses the app's configured permissions. */
  readonly scope?: string;
  /** Extra query parameters for the authorize URL, such as the one that asks for a refresh token. */
  readonly authorizeParams?: Readonly<Record<string, string>>;
  /**
   * Set when the scopes ask for an OpenID Connect ID token: sign-in then sends a nonce and keeps the ID token the
   * token endpoint returns, for {@link Sync.identity}. Names who issues the token.
   */
  readonly identity?: SyncIdentityProvider;
}

/**
 * Who issues an ID token: `google`, `microsoft`, `dropbox`, or `tiamat` for the Tiamat account server.
 * @public
 */
export type SyncIdentityProvider = 'google' | 'microsoft' | 'dropbox' | 'tiamat';

/**
 * Who signed in, as the provider's ID token states it.
 * @public
 */
export interface SyncIdentity {
  /** Who issued the token. */
  readonly provider: SyncIdentityProvider;
  /** The ID token itself, for a server to check with `verifyIdToken` from `@jojos-creations/keepwell/node`. */
  readonly idToken: string;
  /**
   * The provider's id for the person (`sub`), the value to key a user by. Google's, Dropbox's and Tiamat's are the
   * same in every app; Microsoft's differs from app to app, and `claims.oid` with `claims.tid` is the one that is
   * the same across apps.
   */
  readonly subject: string;
  /** The email address, or null when the token has none, as for a Tiamat account that has no email. */
  readonly email: string | null;
  /**
   * True only when the provider says it has checked the address: Google, Dropbox and Tiamat say so in the token.
   * Always false for Microsoft, which does not check it.
   */
  readonly emailVerified: boolean;
  /** The person's display name, or null when the token has none. Tiamat states no name. */
  readonly name: string | null;
  /** Every claim in the token, as the provider wrote it. */
  readonly claims: Readonly<Record<string, unknown>>;
}

/**
 * One file in the provider's app folder, by name, with the provider's opaque revision.
 * @public
 */
export interface SyncRemoteEntry {
  /** The file's name in the app folder, or its path for a file in a subfolder. */
  readonly name: string;
  /** The provider's revision, compared only for equality. */
  readonly rev: string;
  /** Epoch ms of the edit the file holds, as its writer gave it (whole seconds on Dropbox). */
  readonly modifiedAt: number;
  /** The file's size in bytes, where the provider's listing reports it. */
  readonly size?: number;
}

/**
 * A remote file's bytes and revision.
 * @public
 */
export interface SyncRemoteFile extends SyncRemoteEntry {
  /** The file's whole content. */
  readonly bytes: Uint8Array;
}

/**
 * A storage provider: an app folder that lists, reads and writes whole files. Every call gets a current access token.
 * @public
 */
export interface SyncProvider {
  /**
   * The same registration at the account folder, for a provider kept in an app folder: where the account key, pairing
   * and device files every app shares live. Absent when the provider is at the account folder already.
   */
  readonly account?: SyncProvider | undefined;
  /** The app folder this provider keeps its files in, or undefined when it uses the account folder itself. */
  readonly folder?: string | undefined;
  /**
   * True for a store that holds the account but must never read it, such as {@link tiamat}. `createSync` then seals
   * every file under the account key before the provider sees it, names included, and the provider keeps one flat
   * namespace for the whole account. Such a sync needs a `keyStore`, and until this device holds the key it reaches
   * only the account's key and pairing files: anything else, a listing of the app folder included, rejects with
   * `not-paired`.
   */
  readonly sealed?: boolean;
  /** A stable id such as `dropbox`, used in the host's own storage keys. */
  readonly id: string;
  /** How the provider signs in. */
  readonly oauth: SyncOAuth;
  /** Every file in the app folder and its subfolders, a subfolder's files named by their path (`tombstones/x.jsonl`). */
  list(token: string): Promise<SyncRemoteEntry[]>;
  /** Resolves null when the file does not exist. */
  read(token: string, name: string): Promise<SyncRemoteFile | null>;
  /**
   * Writes the whole file, stamped with `modifiedAt` (epoch ms), and resolves its new revision. It rejects with a
   * `conflict` {@link SyncError} when the remote revision is not `ifRev`; an `ifRev` of null means the file must not
   * exist yet.
   */
  write(token: string, name: string, bytes: Uint8Array<ArrayBuffer>, ifRev: string | null, modifiedAt: number): Promise<string>;
  /**
   * Deletes the file; resolves quietly when it is already gone. A provider that can check `ifRev` deletes only that
   * revision and rejects with a `conflict` {@link SyncError} when the file has moved on; one that cannot ignores it.
   */
  remove(token: string, name: string, ifRev?: string): Promise<void>;
  /**
   * Optional: creates several files in one commit, where the service limits how often it commits writes. A file whose
   * name is already taken is left as it is. Stream chunks use it; without it they are written one at a time.
   */
  writeNew?(token: string, files: readonly { readonly name: string; readonly bytes: Uint8Array<ArrayBuffer>; readonly modifiedAt: number }[]): Promise<void>;
  /**
   * Optional, with `waitForChange`: a cursor for the folder as it is now, or null when the folder does not exist yet.
   */
  changeCursor?(token: string): Promise<string | null>;
  /**
   * Optional, with `changeCursor`: waits until something in the folder changes after `cursor`, or the service's own
   * wait ends, and resolves whether it changed and how long the service asks to wait before the next call. Rejects
   * when the cursor is no longer valid, and with the signal's reason when aborted.
   */
  waitForChange?(cursor: string, signal?: AbortSignal): Promise<{ readonly changed: boolean; readonly backoffMs: number }>;
  /**
   * Optional, for a provider that pairs with a code instead of an OAuth sign-in, such as {@link home}: pairs and
   * resolves the tokens {@link Sync.signInWithCode} stores.
   */
  signInWithCode?(code: string): Promise<SyncTokens>;
  /**
   * Optional, for a provider whose credential is renewed by its own means rather than an OAuth refresh, such as
   * {@link home} renewing its relay ticket: called in place of the OAuth refresh when the stored tokens are about to
   * expire. Rejecting with a `signed-out` {@link SyncError} signs the device out; any other rejection is passed on.
   */
  refresh?(tokens: SyncTokens): Promise<SyncTokens>;
  /**
   * Optional, true for a provider whose stored access token is this device's own credential, such as {@link home}'s
   * pairing: {@link Sync.accessToken} refuses to hand it out, since it is no bearer token for anything else.
   */
  readonly credentialOnly?: true;
  /**
   * Optional: tells the provider this device is leaving, such as a home computer dropping the device from its list.
   * Best effort: {@link Sync.signOut} forgets the tokens whether or not it succeeds.
   */
  signOut?(token: string): Promise<void>;
  /** Optional: bytes `start` up to but not including `end` of a file, or null when it does not exist. Only {@link home} has it. */
  readRange?(token: string, name: string, start: number, end: number): Promise<Uint8Array | null>;
  /**
   * Optional: the space the drive itself has, all of it rather than the app folder's share, or null when the sign-in
   * does not allow reading it (Dropbox needs the `account_info.read` permission). {@link pool} keeps within it.
   */
  space?(token: string): Promise<{ readonly freeBytes: number; readonly totalBytes: number } | null>;
  /** Optional: the server's recovery-copy calls for one access token. Only {@link tiamat} has them. */
  recoveryCopy?(token: string): SyncRecoveryCopy;
  /**
   * Optional: the store's lock calls for one access token, on a store that can refuse devices that are not members.
   * {@link tiamat} and {@link home} have them. Such a store rejects a call from a sign-in it does not serve with a `not-member`
   * {@link SyncError} of status 403.
   */
  storeLock?(token: string): SyncStoreLock;
}

/**
 * What a locked store says of itself to one sign-in.
 * @public
 */
export interface SyncStoreLockStatus {
  /** Whether the store refuses devices that are not members. */
  readonly locked: boolean;
  /** The membership the store is locked to, or null. */
  readonly group: string | null;
  /** The member device this sign-in has proved it is, or null. */
  readonly member: string | null;
  /** True while this sign-in is served on a join pass and not as a member. */
  readonly joining: boolean;
  /** The store's copy of the membership files: each name, and the SHA-256 of its text in hex. */
  readonly files: readonly { readonly name: string; readonly hash: string }[];
  /**
   * On a store that counts its lock changes, as partner home computers do: how many it has applied. Locking and
   * unlocking it then take the founder's signed change counted one above this.
   */
  readonly changes?: number;
}

/**
 * A store's lock calls for one access token, as SPEC.md "Store lock" lays them out. `createSync` makes them itself;
 * a host calls {@link Sync.lockStore}, {@link Sync.unlockStore} and {@link Sync.storeLock}.
 * @public
 */
export interface SyncStoreLock {
  /**
   * What proofs for this lock are bound to in place of the access token, for a store that tells sign-ins apart by
   * something steadier than the token, as a home computer does by the device's key. Absent: the token.
   */
  readonly binds?: string;
  /**
   * The format ("Versions") a member must state that it reads before the founder may lock this store. Absent:
   * `store-lock`.
   */
  readonly format?: string;
  /** What the store says of its lock and of this token. */
  status(): Promise<SyncStoreLockStatus>;
  /** The store's copy of the membership files. */
  files(): Promise<{ readonly name: string; readonly text: string }[]>;
  /** Offers membership files to the copy and resolves the names it kept, or null when the store is not locked. */
  offer(files: readonly { readonly name: string; readonly text: string }[]): Promise<string[] | null>;
  /** Locks the store on the founder's proof, with the founder's signed change on a store that counts them. */
  on(files: readonly { readonly name: string; readonly text: string }[], proof: unknown, change?: unknown): Promise<'locked' | 'already-locked' | 'not-founder'>;
  /** Sends a member's proof or a joining device's statement; resolves whether the store now serves this token. */
  prove(body: { readonly proof: unknown } | { readonly joining: unknown }): Promise<boolean>;
  /** Hands the store a join pass; resolves false when the store refuses it. */
  join(pass: unknown): Promise<boolean>;
  /** Unlocks the store on the founder's release, with the signed change on a store that counts them; false when the store refuses it. */
  off(release: unknown, change?: unknown): Promise<boolean>;
}

/**
 * What went wrong, as a {@link SyncError} carries it.
 * - `signed-out`: no account, or the provider revoked the sign-in.
 * - `conflict`: another device wrote the file first.
 * - `unauthorized`: the access token was refused (status 401; sync refreshes it once before reporting this), or the call
 *   is not allowed for this account or device (status 403, reported at once). Also: a server's `verifyIdToken` refused
 *   an ID token.
 * - `sign-in-failed`: the provider's redirect carried an error or a state this device did not start.
 * - `invalid-name`: a document or stream name sync cannot store.
 * - `unreadable`: a stream chunk does not hold what its name says (it is damaged, or the stream key is wrong), or an
 *   account file is not in a format this version reads.
 * - `not-paired`: this device does not hold the account key, the account has none to recover, or another device
 *   replaced the key without handing it to this one.
 * - `not-member`: the account has a membership and this device's place in it does not allow the call: it is not a
 *   member, its membership has lapsed, or its role is not above the member it would act on.
 * - `already-set-up`: another device set up the account key first; pair with it instead. Also: the account already
 *   has a founder.
 * - `wrong-code`: a pairing or recovery code does not match, or a pairing file was not made by a device that read the code.
 * - `expired`: the pairing request is gone or more than ten minutes old.
 * - `locked`: the vault is locked on this device, or a call that needs the PIN was not given it.
 * - `quota`: the store is full for this account's plan, or no drive in a {@link pool} has room. The refused write stored nothing, but a stream append made
 *   in several batches may have stored the earlier ones.
 * - `not-stored`: the server keeps no recovery copy for this account.
 * - `rolled-back`: the store handed back an older copy of a file than one this device has already read or
 *   written, or an account file naming a key this device has seen retired. On Tiamat Drive that is any file; on every
 *   store it is a Files list entry, a file's head or history, or the Files key file. Nothing from it reached the app; it is
 *   the store's doing, never the user's, so the app says so rather than offering to start over.
 * - `relay-not-allowed`: a home computer paired privately did not answer directly, and the app has not allowed the
 *   Tiamat relay (`home({ allowRelay })`); nothing reached the relay. Retrying tries the direct routes again.
 * - `moved`: the account was moved to another storage ({@link moveAccount}); `movedTo` names it. Reads and writes of the
 *   old storage reject with it alike. This storage keeps
 *   the old copy, and the device signs in to the new one to go on syncing.
 * - `not-shared`: a file share was revoked, its link is wrong, or the account shared with has not turned on sharing.
 * - `taken-down`: Tiamat took a file share down under its copyright policy.
 * - `key-changed`: the account server gave a person's email a sharing key other than the one this account pinned the
 *   first time it shared with them, so nothing was sealed to it. `keyChange` holds both keys. The person may have
 *   reset their account, or the server may be reading what is shared: the app asks the user to check with the person
 *   by another way than Tiamat, and only then passes `keyChange` to {@link SyncFileShares.acceptNewKey}.
 * - `update-needed`: two sides run keepwell versions that cannot work together, and `outdated` says which one to
 *   update. `this-device`: something in the account, or the home computer, uses a format newer than this version
 *   reads, so the app here needs an update; nothing from it reached the app. `other-device`: the device or home
 *   computer on the other end runs a version too old for this one. The store or the network can fake the sign this
 *   rests on, as it can damage a file, so it only ever stops a read and never makes this device accept anything.
 * - `http`: any other failure, from the provider, a home computer or the network on the way; `status` holds the HTTP
 *   status when there was one.
 * @public
 */
export type SyncErrorCode = 'signed-out' | 'conflict' | 'unauthorized' | 'sign-in-failed' | 'invalid-name' | 'unreadable' | 'not-paired' | 'not-member' | 'already-set-up' | 'wrong-code' | 'expired' | 'locked' | 'quota' | 'not-stored' | 'rolled-back' | 'relay-not-allowed' | 'moved' | 'not-shared' | 'taken-down' | 'key-changed' | 'update-needed' | 'http';
// A Record, so adding a code to the type without listing it here fails to compile.
const CODES: Record<SyncErrorCode, true> = { 'signed-out': true, 'conflict': true, 'unauthorized': true, 'sign-in-failed': true, 'invalid-name': true, 'unreadable': true, 'not-paired': true, 'not-member': true, 'already-set-up': true, 'wrong-code': true, 'expired': true, 'locked': true, 'quota': true, 'not-stored': true, 'rolled-back': true, 'relay-not-allowed': true, 'moved': true, 'not-shared': true, 'taken-down': true, 'key-changed': true, 'update-needed': true, 'http': true };
export const isSyncErrorCode = (code: unknown): code is SyncErrorCode => typeof code === 'string' && Object.hasOwn(CODES, code);

/**
 * What a {@link Sync} stores for a signed-in provider: the access token or credential, the refresh token (empty when
 * there is none) and when the access token expires, in epoch ms. The engine renews it shortly before then.
 * @public
 */
export interface SyncTokens {
  readonly access: string;
  readonly refresh: string;
  readonly expiresAt: number;
}

/**
 * A person's sharing key: the Tiamat account it belongs to and its X25519 public key, base64url.
 * @public
 */
export interface SyncShareKey {
  /** The person's Tiamat account id. */
  readonly account: string;
  /** The public key, 43 characters of base64url. */
  readonly publicKey: string;
}

/**
 * A person's sharing key that is not the one this account pinned for them, as a `key-changed` {@link SyncError}
 * carries it.
 * @public
 */
export interface SyncKeyChange {
  /** The email the share was addressed to, trimmed and in lowercase, as the pin is kept. */
  readonly email: string;
  /** The key this account pinned for the email. */
  readonly pinned: SyncShareKey;
  /** The key the account server gives for it now. */
  readonly offered: SyncShareKey;
}

/**
 * The only error sync throws on purpose, apart from a `TypeError` for a stream key that is not 32 bytes or an
 * account key call on a `Sync` made without a `keyStore`. Network
 * failures from `fetch` pass through unchanged. `message` can hold a document's name, a request URL and the server's own
 * text: show `describeSyncError(error)` to the user, log `code` and `status`, and keep `message` out of crash and
 * analytics reports.
 * @public
 */
export class SyncError extends Error {
  /** Which failure this is. */
  readonly code: SyncErrorCode;
  /** The HTTP status, where a provider response caused it. */
  readonly status: number | undefined;
  /** For `moved`: the id of the provider the account moved to, as the moving app named it, such as `dropbox`. */
  readonly movedTo: string | undefined;
  /** For `update-needed`: which side runs the older keepwell and needs the update. */
  readonly outdated: 'this-device' | 'other-device' | undefined;
  /** For `key-changed`: the key pinned for the person and the one offered now. */
  readonly keyChange: SyncKeyChange | undefined;
  constructor(code: SyncErrorCode, message: string, status?: number, movedTo?: string, outdated?: 'this-device' | 'other-device', keyChange?: SyncKeyChange) {
    super(message);
    this.name = 'SyncError';
    this.code = code;
    this.status = status;
    this.movedTo = movedTo;
    this.outdated = code === 'update-needed' ? (outdated ?? 'this-device') : undefined;
    this.keyChange = code === 'key-changed' ? keyChange : undefined;
  }
}
