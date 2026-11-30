/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** The sync engine: sign-in, and newest-edit-wins pull and push of whole documents as readable files. */
import { authorizeUrl, exchangeCode, readJsonKv, refreshTokens, type Tokens } from './auth.js';
import { b64url, bare, fromUtf8, hex, randomBytes, sha256, utf8 } from './bytes.js';
import type { Fetch } from './http.js';
import { readIdToken } from './identity.js';
import { accountOf, type SyncDevice, type SyncKeyStatus, type SyncKeyStore, type SyncInvite, type SyncPairingRequest, type SyncRetiredKeys, type SyncRevocation, type SyncRevokeOptions, type SyncVaultStatus } from './account.js';
import type { SyncArea, SyncAreaKeys, SyncAreaReads } from './areas.js';
import type { SyncPeople, SyncPerson } from './people.js';
import type { SyncPolicy, SyncPolicyChange } from './policy.js';
import type { SyncFounding, SyncMemberOptions, SyncMembership, SyncPairingOptions, SyncRole } from './members.js';
import type { SyncBiometricKey } from './biometric.js';
import type { SyncArgon2id, SyncPinParams } from './vault.js';
import { recoveryCopyOf, type SyncRecoveryCopy } from './recoveryCopy.js';
import { type SealMemory, sealedProvider } from './sealed.js';
import { filesOf, type SyncFileReadOptions, type SyncFileSource, type SyncFileUploadOptions, type SyncFileVersion, type SyncFileVersionEntry } from './files.js';
import { filesListOf, type SyncFilesList } from './filesList.js';
import { readersBehind } from './formats.js';
import type { SyncFilesKey } from './filesKey.js';
import { filesFloorsOf } from './filesFloors.js';
import { historyOf, type SyncFileHistory, type SyncFileKeepOptions, type SyncFileSweepResult } from './fileHistory.js';
import { headsOf, type SyncFileHead, type SyncShareCard } from './shares.js';
import { streamsOf, type SyncChunk, type SyncStreamOptions } from './streams.js';
import { SyncError, type SyncIdentity, type SyncKv, type SyncProvider, type SyncRemoteEntry, type SyncRemoteFile, type SyncStoreLockStatus } from './types.js';

// Refresh a little early so a token cannot expire between the check and the request.
const EXPIRY_MARGIN_MS = 60_000;
// A delete is remembered this long, after which a device that was offline throughout can bring the document back.
const TOMBSTONE_DAYS = 90;
const TOMBSTONES = 'tombstones/';
/** The note a move leaves in the storage it left, in each app folder and at the account folder. */
export const MOVED_NOTE = 'moved/to.json';
// A remote time further ahead than this is a clock set wrong: counted as now, so it cannot win every conflict.
const MAX_AHEAD_MS = 5 * 60_000;
// Reads in flight at once during a pull: enough to hide latency, few enough to stay under provider rate limits.
const PULL_READS = 4;

/**
 * The file a host's `readme` text is written to, once, beside the documents. `pull` never returns it.
 * @public
 */
export const SYNC_README_FILE = 'README - DO NOT DELETE.txt';

// A document name becomes a file name the user can read; anything a provider might refuse is percent-encoded.
// Capitals are encoded too: Dropbox names are case-insensitive, so `Work` and `work` would otherwise be one file.
// `*` is refused by OneDrive, and encoding `.` and `_` rules out its `.lock`, `desktop.ini` and `_vti_` names.
const pct = (c: string): string => `%${c.charCodeAt(0).toString(16).toUpperCase()}`;
// Windows device names and SharePoint's root `forms`, which OneDrive and SharePoint refuse as whole names.
const RESERVED_FILE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9]|forms)$/i;
const fileOf = (name: string): string => {
  const file = encodeURIComponent(name).replace(/%[0-9A-F]{2}|[A-Z*._]/g, (m) => (m.length === 3 ? m : pct(m)));
  return RESERVED_FILE.test(file) ? pct(file.charAt(0)) + file.slice(1) : file;
};
const nameOf = (file: string): string | null => {
  try {
    return decodeURIComponent(file);
  } catch {
    return null;
  }
};

/**
 * The longest file name a document may take, in characters after percent-encoding, so that its whole path stays
 * within OneDrive's 400 characters under an account folder of up to {@link SYNC_MAX_ACCOUNT_PATH} and an app folder.
 * @public
 */
export const SYNC_MAX_FILE_NAME = 235;

const checkedFileOf = (name: string): string => {
  if (name === '') throw new SyncError('invalid-name', 'a document needs a name');
  let file: string;
  try {
    file = fileOf(name);
  } catch {
    throw new SyncError('invalid-name', 'a document name holds a broken character (a lone UTF-16 surrogate)');
  }
  if (file.length > SYNC_MAX_FILE_NAME) throw new SyncError('invalid-name', `${name.slice(0, 64)}… is ${file.length} characters as a file name, over ${SYNC_MAX_FILE_NAME}`);
  return file;
};

/** Waits `ms`, or rejects with the signal's reason as soon as it aborts. */
const pause = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', stop);
      resolve();
    }, ms);
    const stop = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', stop, { once: true });
  });
const hashOf = async (bytes: Uint8Array): Promise<string> => b64url(await sha256(new Uint8Array(bytes)));

/**
 * How one conflict on a push was settled: `mine` is the edit being pushed, `theirs` the one another device saved
 * first. `copy` names the conflict copy the losing edit was saved as, when one was.
 * @public
 */
export interface SyncConflict {
  /** The document both edits are of. */
  readonly name: string;
  /** This device's edit. */
  readonly mine: SyncDoc;
  /** The other device's edit, as it was in the folder. */
  readonly theirs: SyncDoc;
  /** Which content the document now holds. */
  readonly kept: 'mine' | 'theirs' | 'merged';
  /** The name of the document the losing edit was saved as, when {@link SyncOptions.conflictCopies} kept one. */
  readonly copy?: string;
}

/**
 * Options for {@link createSync}.
 * @public
 */
export interface SyncOptions {
  /** The provider this account lives on. */
  readonly provider: SyncProvider;
  /** Where sync keeps its own state on this device. Its keys all start with `prefix`. */
  readonly kv: SyncKv;
  /** The redirect URI registered with the provider; the host delivers the URL it lands on to `finishSignIn`. */
  readonly redirectUri: string;
  /** Text for {@link SYNC_README_FILE}, written beside the documents on the first push when the file is missing. */
  readonly readme?: string;
  /**
   * Default `sync:<provider id>:<app folder>:` for a provider with an app folder, so two folders on one provider over
   * one `kv` keep their own sign-in, revisions and device id, and `sync:<provider id>:` without one.
   */
  readonly prefix?: string;
  /** Replaces the global `fetch`, for tests. */
  readonly fetch?: typeof fetch;
  /** Epoch ms for a document's `updatedAt` when `push` is given none. */
  readonly now?: () => number;
  /**
   * Combines two edits of one document that were made without seeing each other, returning the merged content, or
   * null to fall back to newest edit wins. Called only when the contents differ.
   */
  readonly merge?: (mine: SyncDoc, theirs: SyncDoc) => string | Uint8Array | null | Promise<string | Uint8Array | null>;
  /**
   * Default true: when newest edit wins a conflict, the losing edit is saved as a new document named
   * `<name> (conflicted copy YYYY-MM-DD HH.MM.SS <hash>)`, from the losing edit's time in UTC and a hash of its
   * content. Every device's next pull returns it, this one's included. False drops the losing edit.
   */
  readonly conflictCopies?: boolean;
  /** Called with every conflict a push settles, the ones this device wins included. */
  readonly onConflict?: (conflict: SyncConflict) => void;
  /** Where this device keeps the account key; needed only by the account key calls. Never the same store as `kv`. */
  readonly keyStore?: SyncKeyStore;
}

/**
 * One logical document: the app's own name and content, and when it last changed.
 * @public
 */
export interface SyncDoc {
  /** The app's own name for the document, unique within the account. It is also the file's name, percent-encoded. */
  readonly name: string;
  /** The content read as UTF-8. Meaningless for a document pushed as `bytes`. */
  readonly text: string;
  /** The content exactly as stored in the file. */
  readonly bytes: Uint8Array;
  /** Epoch ms of the edit, or of the delete. The newer of two wins. */
  readonly updatedAt: number;
  /** True when another device deleted the document; `text` and `bytes` are then empty. */
  readonly deleted?: true;
}

/**
 * What {@link Sync.push} uploads: a name and exactly one of `text` (stored as UTF-8) or `bytes` (stored unchanged).
 * @public
 */
export type SyncPushDoc = {
  readonly name: string;
  readonly updatedAt?: number;
  /**
   * True when the host never took the copy of this document that this device last pulled. The account's copy is then
   * settled against this edit as a conflict, instead of being overwritten as an edit made on top of it.
   */
  readonly unseen?: boolean;
} & (
  | { readonly text: string; readonly bytes?: undefined }
  | { readonly bytes: Uint8Array; readonly text?: undefined }
);

/**
 * Where this device stands: `signed-out` or `ready`.
 * @public
 */
export type SyncStatus = 'signed-out' | 'ready';

/**
 * A device's view of one account. Each document is one plain file in the provider's app folder, so the folder is
 * also a backup the user can read. Calls on one `Sync` run one at a time in the order made; two `Sync`s over the
 * same `kv` and prefix are not coordinated.
 * @public
 */
export interface Sync {
  /**
   * The provider's sign-in page. The host opens it and later hands the redirect's URL to `finishSignIn`.
   *
   * `nonce` is for a provider made with `identity`: a value the app's server issued for this sign-in, which the ID
   * token then carries (Dropbox's may not), so the server can tell the token answers the sign-in it started
   * (`verifyIdToken`). Without
   * one a random nonce is sent. Throws a `TypeError` for a nonce on a provider made without `identity`.
   */
  signInUrl(options?: { readonly nonce?: string }): Promise<string>;
  /**
   * Completes a sign-in from the URL the provider redirected to. Rejects with `sign-in-failed` when the redirect carries
   * an error, no code, or a state other than that of the latest {@link Sync.signInUrl} on this device; when the
   * provider refuses the code (HTTP 400 or 401) or answers with no refresh token; and when the ID token does not answer
   * this sign-in. Rejects with `http` for any other failed answer from the token endpoint. Every call uses up the
   * sign-in it answers, so the same redirect never completes twice, and a call that rejects leaves the tokens this
   * device already held as they were.
   */
  finishSignIn(callbackUrl: string): Promise<void>;
  /**
   * Signs in to a provider that pairs with a code instead of OAuth, such as {@link home} with an invite from the home
   * computer. Rejects with `sign-in-failed` when the provider has no such sign-in, and with the provider's error,
   * such as `expired`, when the code is refused.
   */
  signInWithCode(code: string): Promise<void>;
  /**
   * Forgets this device's tokens, telling a provider that wants to know (a home computer drops the device), and what
   * the device remembered in order to refuse an older copy: its rollback counters, the Files floors, the counters of
   * the pinned sharing keys and shared collection pins, what it remembered of the membership (the founder it first
   * read and the record versions it accepted), and the entries it took in the shared collections the account owns.
   * The vault key held in memory is forgotten. By default it also takes out of the `keyStore` the account key, an
   * unfinished setup's keys, a rotation's staged keys, and the pairing and signing keys of every device id this
   * device recorded under this storage, so the next sign-in has to pair again or recover with the recovery code; on a
   * device that is the account's only one, with no recovery code saved, the saved data cannot be opened again. Keys
   * made under a device id that an earlier release dropped at sign-out were never recorded and stay; removing that
   * id from the account's devices makes them useless. The account's files stay. A key store shared with another sync
   * of the same account loses the key for that one too.
   *
   * With `keepKeys: true` the account key and this device's own keys stay in the `keyStore`, and the device keeps who
   * it is: its device id, the keys it pinned and the keys it knows retired, a rotation in progress, an unfinished
   * setup (which {@link Sync.setUpAccountKey} then finishes) and its biometric unlock. Signing in to the same account on
   * this device again then needs no recovery code and no pairing, and the device returns as the same listed device
   * with its role; the vault is locked until the PIN or recovery code opens it. Anyone who can use this device's key
   * store can sign back in without a code, so offer it for a personal device, not a shared computer. The kept keys
   * belong to one account: signed in to another account on the same storage, the device reads as a new device
   * (`unset` or `unpaired`, see {@link SyncKeyStatus}), and setting up, pairing or recovering there, or moving an
   * account onto that storage ({@link moveAccount}), first forgets the kept keys and the device's identity, as this
   * call by default would. Until then the device writes nothing there under its kept id: {@link Sync.remove},
   * {@link Sync.appendChunks} and {@link Sync.writeSnapshot} reject with `not-paired`. Signing in alone forgets nothing,
   * and neither does a move there that fails, so a second keep-keys sign-out still leaves them. `signOut()` with no
   * options, signed in or signed out, deletes them.
   */
  signOut(options?: { keepKeys?: boolean }): Promise<void>;
  /**
   * A current access token for the signed-in provider, refreshed first when it is about to expire, such as for a home
   * computer's `connectHomeRelay`. Rejects with `signed-out`, and with `sign-in-failed` for a provider whose stored
   * token is the device's own credential ({@link home}). Do not store it: ask again when it is needed.
   */
  accessToken(): Promise<string>;
  /**
   * Who is signed in, for a provider made with `identity` ({@link googleDrive}, {@link onedrive}, {@link dropbox},
   * {@link tiamat}): the person's id, email and name, and the ID token a server checks with `verifyIdToken` from
   * `@jojos-creations/keepwell/node`.
   * Null for any other provider, and when the provider returned no ID token. The token is the latest the provider
   * gave: a new one is asked for when the sign-in is about to expire, where the provider returns one on a refresh.
   * The device does not check the token's signature, having received it from the provider itself; a server must.
   * Rejects with `signed-out`. Do not store the token: ask again when it is needed.
   */
  identity(): Promise<SyncIdentity | null>;
  /** Reads this device's stored state only; it makes no network call. */
  status(): Promise<SyncStatus>;
  /** The documents another device changed since this device last pulled or pushed them. */
  pull(): Promise<SyncDoc[]>;
  /**
   * Uploads one document. When another device saved a newer edit of it first, nothing is uploaded and that edit is
   * returned for the host to apply; with {@link SyncOptions.merge}, the merged content is uploaded and returned
   * instead. When another device deleted it later than this edit, nothing is uploaded and the delete is returned.
   * Otherwise resolves null. The losing edit of a conflict is kept as described at {@link SyncOptions.conflictCopies}. Rejects with `invalid-name` for an empty name or one
   * whose file name would pass {@link SYNC_MAX_FILE_NAME}.
   */
  push(doc: SyncPushDoc): Promise<SyncDoc | null>;
  /**
   * Deletes a document on every device: other devices' next pull returns it with `deleted: true`. A device whose own
   * edit is newer than the delete keeps it, and its next push brings it back. Rejects with `not-paired` on a storage
   * that is not the account this device kept its keys for (see {@link Sync.signOut}).
   */
  remove(name: string, deletedAt?: number): Promise<void>;
  /**
   * Adds changes to a stream in this device's own folder of it, in one commit where the provider batches, and resolves
   * one chunk per distinct content. Appending content the stream already holds from this device writes nothing new.
   * Rejects with `invalid-name` for an empty stream name or one too long for a folder name.
   */
  appendChunks(stream: string, chunks: readonly Uint8Array[], options?: SyncStreamOptions): Promise<SyncChunk[]>;
  /** Every chunk and snapshot of a stream, from every device, in no particular order. */
  listChunks(stream: string): Promise<SyncChunk[]>;
  /**
   * The name of every stream in the folder that holds a chunk, from every device, in no particular order. With
   * {@link Sync.documents} it finds every copy the folder holds, such as to remove the readable ones before encrypting.
   */
  listStreams(): Promise<string[]>;
  /**
   * Waits until anything in the folder changes, this device's own writes included, and resolves true, so the app pulls
   * and re-reads its streams; resolves false when the provider's wait ends with nothing changed. Resolves null at once
   * when the provider cannot watch, or its folder does not exist yet: poll instead. Only Dropbox watches today. It
   * holds no lock, so other calls run while it waits, and a change made before it resolves is never missed by the
   * next call. Rejects with the signal's reason when aborted.
   */
  waitForChange(options?: { readonly signal?: AbortSignal }): Promise<boolean | null>;
  /** The name of every document in the folder, from every device, in no particular order; deleted ones are left out. */
  documents(): Promise<string[]>;
  /**
   * This device's id, made on first use and kept in the `kv`: the id on its roster entry, and, lowercased, the device
   * folder of its stream chunks.
   */
  deviceId(): Promise<string>;
  /**
   * The contents of the given chunks, in the same order, with null for one already deleted by a snapshot; after a null,
   * list the stream again to find the snapshot that holds it. Rejects with `unreadable`, naming the file, when a
   * chunk's content does not match its hash, or does not open with the key.
   */
  readChunks(chunks: readonly SyncChunk[], options?: SyncStreamOptions): Promise<(Uint8Array | null)[]>;
  /**
   * Saves a snapshot holding everything in `replaces`, which may come from any device, then deletes those chunks.
   * Pass only chunks whose content the snapshot holds: a chunk appended after the caller listed stays. Two devices
   * may snapshot at once, so a reader merges every snapshot and chunk it finds, and must accept overlap.
   */
  writeSnapshot(stream: string, snapshot: Uint8Array, replaces: readonly SyncChunk[], options?: SyncStreamOptions): Promise<SyncChunk>;
  /**
   * Deletes chunks of any device, quietly when one is already gone. Call it only once a snapshot in the folder holds
   * their content, as {@link Sync.writeSnapshot} does for the chunks it replaces.
   */
  removeChunks(chunks: readonly SyncChunk[]): Promise<void>;
  /**
   * Writes one version of a file of any size at the account folder, `files/<fileId>/<version>/`, in chunks sealed
   * under `fileKey` (32 bytes), one store request per chunk, then its index, and resolves the complete version. The
   * file's id is 32 lowercase hex digits the app chooses. A version never changes once complete; replace a file by
   * writing a new version and removing the old one. An interrupted upload resumes when called again with the same
   * `options.version` and the same content: chunks already stored under their name are trusted and not sent again,
   * so a chunk the store damaged makes reads fail `unreadable` until the version is removed and written again.
   * Rejects with `conflict` when the version is already complete with other content or the source changes size
   * meanwhile, and with `quota` when the store is full; nothing is written after it rejects, and what it stored stays
   * for a resume.
   */
  uploadFileVersion(fileId: string, fileKey: Uint8Array, source: SyncFileSource, options?: SyncFileUploadOptions): Promise<SyncFileVersion>;
  /** A complete file version's size and chunking, or null when it has no index yet. Rejects with `unreadable` when the index does not open under `fileKey`. */
  fileVersionInfo(fileId: string, fileKey: Uint8Array, version: string): Promise<SyncFileVersion | null>;
  /**
   * Bytes of a complete file version, all of it or `options.start` up to `options.end`, fetching only the chunks the
   * range covers; null when the version has no index. Rejects with `unreadable` when a chunk is missing, damaged or
   * not sealed under `fileKey` for this file and version.
   */
  readFileVersion(fileId: string, fileKey: Uint8Array, version: string, options?: SyncFileReadOptions): Promise<Uint8Array | null>;
  /** The id of every file with anything stored under `files/`, in no particular order. */
  listFiles(): Promise<string[]>;
  /** Every version folder of a file, complete or still uploading, in no particular order. */
  listFileVersions(fileId: string): Promise<SyncFileVersionEntry[]>;
  /** Deletes a version's index and chunks, quietly when already gone. Deleting one still uploading on another device breaks that upload. */
  removeFileVersion(fileId: string, version: string): Promise<void>;
  /**
   * Which version of a file is current, from `files/<fileId>/head`, or null when the file has none. Rejects with
   * `unreadable` when the head is damaged or sealed under another key, which after a share's revoke means the file
   * moved to a new key, and `rolled-back` when the store hands back an older head than this device has seen; the
   * history and save calls reject the same way for an older head or history, before anything is written.
   */
  fileHead(fileId: string, fileKey: Uint8Array): Promise<SyncFileHead | null>;
  /**
   * Makes `version` the file's current one, sealing the head under `fileKey`. Pass the key the head is under now as
   * `previousKey` when moving the file to a new key. Rejects with `conflict` when another device switched the head
   * first, and `unreadable` when the head there opens with neither key.
   */
  setFileHead(fileId: string, fileKey: Uint8Array, version: string, previousKey?: Uint8Array): Promise<SyncFileHead>;
  /**
   * The card stored beside a file at `files/<fileId>/card`: its name, type, size and sender's name; null when there is
   * none or it does not open under `fileKey`. Rejects with `update-needed` for a card of a later format.
   */
  fileCard(fileId: string, fileKey: Uint8Array): Promise<SyncShareCard | null>;
  /** Stores or replaces a file's card, sealed under `fileKey`, so whoever the file is shared with sees what it is before downloading it. */
  setFileCard(fileId: string, fileKey: Uint8Array, card: SyncShareCard): Promise<void>;
  /**
   * What is kept of a file: its versions, newest first, each with when it stops being kept, and whether the file is
   * deleted. Null when the file has no history yet, which is every file until it is first replaced or deleted through
   * these calls. Rejects with `unreadable` when the history is damaged or under another key and `update-needed` for a
   * later format.
   */
  fileHistory(fileId: string, fileKey: Uint8Array): Promise<SyncFileHistory | null>;
  /**
   * Replaces a file's content: writes a new version as {@link Sync.uploadFileVersion} does, makes it the current one,
   * and keeps the version it replaced for `options.keepDays` (7, 30 or 90, or null for no limit; 30 when absent)
   * instead of removing it. Saving into a deleted file brings it back. `options.device` names this device in the list.
   * An older version becomes current again by saving its bytes, read with `readFileVersion`, as a new save: the old
   * version itself is left as it is.
   * Rejects as `uploadFileVersion` and `setFileHead` do, with `quota` when the history has no room, with `update-needed` or
   * `unreadable` for a history it cannot read, and with `TypeError` for a bad device name or `keepDays`.
   */
  saveFileVersion(fileId: string, fileKey: Uint8Array, source: SyncFileSource, options?: SyncFileUploadOptions & SyncFileKeepOptions & { readonly device?: string | null }): Promise<{ version: SyncFileVersion; head: SyncFileHead }>;
  /**
   * Keeps a version for good (`keep` true: a sweep never removes it) or lets it expire again, `options.keepDays` from
   * now. Rejects with `not-stored` when the history does not list the version.
   */
  keepFileVersion(fileId: string, fileKey: Uint8Array, version: string, keep: boolean, options?: SyncFileKeepOptions): Promise<void>;
  /** Removes a version that is not the current one, at once, whatever its time. Rejects with `conflict` for the current version. */
  deleteFileVersion(fileId: string, fileKey: Uint8Array, version: string): Promise<void>;
  /**
   * Puts a file in Recently deleted: nothing is removed, and `options.keepDays` from now a sweep removes it. Rejects
   * with `conflict` when it has no current version to keep.
   */
  trashFile(fileId: string, fileKey: Uint8Array, options?: SyncFileKeepOptions): Promise<SyncFileHistory>;
  /** Takes a file out of Recently deleted. Rejects with `not-stored` when it is not there. */
  restoreFile(fileId: string, fileKey: Uint8Array): Promise<SyncFileHistory>;
  /** Removes a file in Recently deleted for good, at once, and resolves the bytes it held. Rejects with `conflict` for a file that is not deleted. */
  purgeFile(fileId: string, fileKey: Uint8Array): Promise<number>;
  /**
   * Removes what has stayed past its time among the given files: versions with an `expires` that has passed (never
   * the current one or one kept for good) and deleted files whose time is up. Run it now and then, such as at start.
   * A file that fails is listed in `failed` and tried again next time, as is one whose history or head the store
   * handed back older than this device has seen, of which nothing is removed; `update-needed`, `signed-out` and
   * `moved` reject.
   */
  sweepFiles(files: readonly { readonly fileId: string; readonly fileKey: Uint8Array }[]): Promise<SyncFileSweepResult>;
  /**
   * The account's Files key, which seals the Files list: made on the first call and the same on every device that
   * holds the account key. Keep it in memory only. Rejects with `not-paired` on a device without the account key, with
   * `unreadable` when the key file opens under no key this device holds, `update-needed` for a later format, and
   * `rolled-back` when the store hands back an older key file than this device has seen, or none after it saw one; then
   * nothing is written. A key file left under a retired account key by a build that did not know it is replaced by a
   * new Files key, so nothing the removed device could read is trusted. `earlier` holds only keys the list may still
   * be under: none once a rekey's reseal has finished.
   */
  filesKey(): Promise<SyncFilesKey>;
  /**
   * Replaces the Files key with a new one and seals the whole Files list under it, then drops the earlier keys from the
   * key file and resolves it. After it the old key opens nothing in the list, and what it writes opens on no device.
   * When the reseal stops partway it rejects and keeps the earlier keys, and {@link SyncFilesList.reseal} finishes it.
   * It does not change any file's own key, so a holder of the old Files key still knows the file keys it read; see
   * DESIGN.md "Files list" for what must follow. {@link Sync.revokeDevices} does this.
   */
  rekeyFilesKey(): Promise<SyncFilesKey>;
  /**
   * The Files list: names, folders and each file's key for the things the user means as Files, with a bin that keeps
   * trashed entries 30 days. It uses the Files key from {@link Sync.filesKey}, or `options.key` when given, which is
   * how a session that holds only the Files key reads it. Making the list object makes no request.
   */
  filesList(options?: { readonly key?: SyncFilesKey }): SyncFilesList;
  /**
   * Whether the account has a key and this device holds it; `rotated` when another device replaced the key without
   * handing it to this one; or `changed` when the account file this device relied on is missing, names another key or
   * fails its signature. Takes a rotated key first when another device handed it over. After a keep-keys sign-out, a
   * storage that is not the kept account's reads `unset` or `unpaired`, as on a new device ({@link SyncKeyStatus}).
   */
  keyStatus(): Promise<SyncKeyStatus>;
  /**
   * Makes the account key on the first device, and resolves its recovery code, which the app shows once for the user
   * to write down. Rejects with `already-set-up` when another device made one first, or when this device already
   * holds a key for the folder (status `changed`). A call that rejects for any other reason, or whose answer was lost,
   * can be made again: it finishes the setup this device began, on the same key, and resolves a recovery code that
   * opens the account, also after a keep-keys sign-out and a sign-in to the same account. `already-set-up` is then a
   * refusal to make a second key and means nothing is left to finish. After a keep-keys sign-out, on a storage with no
   * account file it first forgets the kept keys and the device's identity and sets up a new account as a new device;
   * on a storage where another account is set up it rejects with `already-set-up` and forgets nothing, since pairing
   * or recovery is the way into that account.
   */
  setUpAccountKey(deviceName: string): Promise<string>;
  /**
   * Replaces the recovery code from a paired device with the vault unlocked; the old code stops working. Rejects with
   * `not-paired` or `locked`, and with `conflict` when another device made a new code at the same moment, whose code
   * is then the one that works.
   */
  newRecoveryCode(): Promise<string>;
  /**
   * Gets the account key and the vault key back with the recovery code, on a device with no paired device to ask, and
   * leaves the vault unlocked. Rejects with `wrong-code`.
   */
  recoverAccountKey(code: string, deviceName: string): Promise<void>;
  /**
   * Starts pairing on a device without the key, and resolves the code a paired device approves it with. The request
   * lives in memory only, for ten minutes: a restart starts again. With `invite`, a code from {@link Sync.startInvite}
   * on a paired device, nobody needs to approve: that device grants the keys on its next {@link Sync.checkInvite}.
   * Sign in first with the code's join part ({@link LinkedDevices.joinInvite} does both). Rejects `wrong-code` for a
   * malformed invite.
   *
   * The device name goes into the request in the clear, where the store can read it, unless `sealName` is true: then
   * the request holds `Device` where an older keepwell reads a name, and the real name sealed under the code's
   * secret, so only a device that has the code reads it. An approver on an older keepwell shows `Device` for that
   * request, and every device still writes the real name into its own sealed roster entry. Turn it on once every
   * approver you ship is on this release or later.
   */
  requestPairing(deviceName: string, options?: { readonly invite?: string; readonly sealName?: boolean }): Promise<SyncPairingRequest>;
  /**
   * Checks once whether a paired device approved the request; call it every few seconds while the code is shown.
   * Resolves `paired` once the key is stored, with the vault unlocked. Rejects with `expired` after ten minutes, and with `wrong-code` for a
   * grant that was not made with the code, leaving the request open.
   */
  checkPairing(): Promise<'waiting' | 'paired'>;
  /**
   * Approves another device's request from its code, on a paired device with the vault unlocked, and resolves the name
   * it asked under. The grant carries the vault key, so the new device starts unlocked. In an account with a
   * membership only a current `sub-admin` or above approves; the new device is told the founder this device trusts,
   * and with `options.admit` it becomes a member in that role on this device's next {@link Sync.renewMembers}.
   * Rejects with `locked`, with `wrong-code` when the request in the folder was not made with this code, `expired`
   * after ten minutes, and `not-member` when this device's membership does not allow the approval or the role, or
   * `admit` is given in an account without a membership.
   */
  approvePairing(code: string, options?: SyncPairingOptions): Promise<{ deviceName: string }>;
  /**
   * Opens an invite on a paired device with the vault unlocked: one code that both signs a new device in and gets it
   * the keys, so nothing is typed back. `joinCode` is the account server's (see {@link LinkedDevices.invite}, which
   * passes it). The invite lives in memory only, for ten minutes, and lets one device in; a new one replaces it.
   * `options` are as for {@link Sync.approvePairing}. Rejects with `locked`, and `not-member` as
   * {@link Sync.approvePairing} does.
   */
  startInvite(joinCode: string, options?: SyncPairingOptions): Promise<SyncInvite>;
  /**
   * Checks once whether a device has asked to join through the open invite; call it every few seconds while the code
   * is shown. Grants the keys and resolves the name it asked under, or `waiting`. Rejects with `expired` after ten
   * minutes, and with `wrong-code` for a request not made with the code, leaving the invite open.
   */
  checkInvite(): Promise<'waiting' | { deviceName: string }>;
  /**
   * The account key, for deriving the app's own keys. Rejects with `not-paired`. Do not store it anywhere else. It
   * changes when a device is revoked: what the app sealed under keys derived from an earlier one opens with
   * {@link Sync.retiredKeys}, and anything new is sealed under the current one.
   */
  accountKey(): Promise<Uint8Array>;
  /**
   * The account's device roster, oldest pairing first, for a devices list. Each entry says whether it is signed under
   * the account key and whether it is this device. Rejects with `not-paired`.
   */
  devices(): Promise<SyncDevice[]>;
  /**
   * Signs `data` with this device's own signing key, which it makes on first use and publishes in its roster entry.
   * Resolves a 64-byte P-256 signature (r then s) that {@link Sync.verifyDevice} checks on another device. The key
   * never leaves this device and is not the account key: a signature says which device made it. A signature is not
   * unique (a second valid form of it exists), so never use one as an id. Rejects with `not-paired`, or `unreadable`
   * when the key store no longer holds this device's signing key: it signs again once the store has the key back,
   * or after the device pairs again, which makes a new one.
   */
  signAsDevice(data: Uint8Array): Promise<Uint8Array>;
  /**
   * True when `signature` is `deviceId`'s signature over `data`, checked against the signing key this device has
   * pinned for it ({@link SyncDevice.signingKey}). False for a wrong or malformed signature, an unknown device, and
   * a device with no pinned signing key. The pinned key is the first one this device read for `deviceId`, taken on
   * trust: someone who holds the account key could have written it first. Rejects with `not-paired`.
   */
  verifyDevice(deviceId: string, data: Uint8Array, signature: Uint8Array): Promise<boolean>;
  /**
   * The account's membership: whether one is founded, this device's role, and every member whose record leads back
   * to the founder this device trusts. Until a device calls {@link Sync.foundMembership} the account has none and
   * every paired device is equal. A device trusts the first founder it reads and never another. A record whose
   * signer lacks the role for it, a record a removal reaches, and one for another account are left out. A member
   * holds the highest role any such record gives it, so nothing a member signs lowers an equal or anyone above it.
   * Membership decides who may pair and revoke devices; it does not yet decide what a device reads: a device that
   * is not a member still holds the account key.
   * Rejects with `not-paired`.
   */
  members(): Promise<SyncMembership>;
  /**
   * Makes this device the account's founder, the one member above all others, and starts its membership. Resolves
   * the founder code, which the app shows once for the user to write down: it is kept nowhere, it cannot be made
   * again, and whoever holds it and a paired device can become the founder with {@link Sync.becomeFounder}. Rejects
   * with `already-set-up` when the account has a founder, and `not-paired`.
   */
  foundMembership(options?: SyncMemberOptions): Promise<SyncFounding>;
  /**
   * Makes this device the founder in place of the present one, with the founder code written down at founding: for
   * a founder whose device is lost or broken. The device must already be paired, and must have read the membership
   * ({@link Sync.members}) while the founder's record was in the folder. Members the earlier founder had admitted
   * keep their place when they are on this device's roster, its removals still hold, and the earlier founder's
   * device is no longer a member; every device that reads the change follows it and does not go back. The same
   * code works again afterwards. This does not cut the earlier device off from the account key, and until it is
   * cut off it is still the founder to any device that has not read the change: call {@link Sync.revokeDevices}
   * for a lost one at once. Rejects with `wrong-code`, `not-member` when the account has no
   * membership, `already-set-up` when this device is the founder, `conflict` when another device took the
   * founder's place at the same moment, and `not-paired`.
   */
  becomeFounder(founderCode: string, options?: SyncMemberOptions): Promise<void>;
  /**
   * Admits a device on the roster as a member in `role`, or changes or renews the membership of one below this
   * device: the record is signed by this device and names the signing key it has pinned for `deviceId`. A founder
   * admits any other role, an `admin` admits `sub-admin` and `basic`, a `sub-admin` admits `basic`. Lowering a
   * member's role is signed as a removal of its earlier record, and this device signs again the removals that
   * member had signed and the memberships it had signed for devices on this device's roster. A lowered member still
   * holds any role a member between the two has signed for it. Each area the member no longer reads gets a new
   * reading key (see {@link Sync.areaKeys}); if that could not be done, this device's next {@link Sync.syncAreas}
   * does it. Rejects with `not-member` when this device's own
   * membership does not allow it or has lapsed, or when removals have barred `deviceId` from that role; `not-paired`
   * when `deviceId` has no signing key this device has pinned; and `invalid-name` for a malformed id.
   */
  admitMember(deviceId: string, role: Exclude<SyncRole, 'founder'>, options?: SyncMemberOptions): Promise<void>;
  /**
   * Removes a member below this device and cuts its device off. This device signs a numbered removal that is never
   * withdrawn: every device that reads it refuses that member's records from then on, whatever the folder holds
   * later, until a member above admits the device again. The removals the removed member had signed, and the
   * memberships it had signed for devices on this device's roster, this device signs again in its own name, so they
   * keep their place. Then the account key is replaced as {@link Sync.revokeDevices} does, with the same options
   * and result, and each area the member read gets a new reading key; a key change that could not be made then is
   * made by this device's next {@link Sync.syncAreas}. If the call rejects after the removal was signed, as when two devices change the key at once, the
   * device is no longer a member but still holds the key: finish with {@link Sync.revokeDevices}. Rejects with
   * `not-member` when this device's membership does not allow it or `deviceId` is not a member, and as
   * {@link Sync.revokeDevices} does.
   */
  removeMember(deviceId: string, options?: SyncRevokeOptions): Promise<SyncRevocation>;
  /**
   * Keeps memberships from lapsing; call it from every member now and then, as when the app syncs. A member past
   * half its time leaves a signed request, and a member above it renews each current member that left one, so a
   * device that stops running the app lapses on its own. The founder renews itself, and writes its record again
   * when the folder has lost it. A device this one let in with a role (see {@link SyncPairingOptions}) is admitted
   * here once it has finished pairing. Resolves the device ids this
   * call renewed; an account without membership resolves none. Rejects with `not-paired`.
   */
  renewMembers(options?: SyncMemberOptions): Promise<string[]>;
  /**
   * What the store says of its lock to this sign-in, or null on a provider whose store cannot lock (every provider
   * but {@link tiamat} and {@link home}). A locked store serves only sign-ins that have proved they are a current member device of
   * the account's membership; `createSync` proves this device by itself when the store asks, so an app reads this
   * only to show the state.
   */
  storeLock(): Promise<SyncStoreLockStatus | null>;
  /**
   * Locks the store to the account's member devices: from then on it refuses every device that is not a current
   * member, whatever it is signed in as, and a removed member is refused as soon as the removal reaches the store.
   * The store keeps a clear copy of the membership files to do it, so it learns each member device's id, name and
   * role and who admitted it. Only the founder device can lock. A device paired afterwards is served for up to a day
   * on the approving device's word and must be admitted as a member within it. Rejects with `not-member` on
   * any other device or in an account without a membership, with `not-paired` without the account key, with `http`
   * and status 404 on an account server that has no lock, with `already-set-up` on a home computer that copies with
   * holders on one network, with `update-needed` (`outdated: 'other-device'`) while a member device, the home computer or a partner of
   * it runs a keepwell without the lock, and with a `TypeError` on a provider whose store cannot lock.
   */
  lockStore(): Promise<SyncStoreLockStatus>;
  /**
   * Unlocks the store, which then serves every sign-in of the account again and deletes its copy of the membership
   * files. Only the founder device can; `not-member` on any other. Resolves quietly when the store is not locked.
   */
  unlockStore(): Promise<void>;
  /**
   * The account's areas as this device reads them, by name. An area is a part of the app's data that only members
   * of one role and up can read: it has a rule naming that role and a reading key of its own, which the app seals
   * that data under (see {@link Sync.areaKeys}). Data the app leaves outside any area is read by every paired device,
   * as before. This call writes nothing. Rejects with `not-member` in an account with no membership, and `not-paired`.
   */
  areas(): Promise<SyncArea[]>;
  /**
   * Makes an area, or changes the lowest role that reads one: `basic` for every member, `sub-admin`, or `admin`.
   * The founder reads every area. Only an admin or the founder may call it. The area gets a new reading key each
   * time its rule changes, sealed to each current member of that role and up that has run {@link Sync.syncAreas}
   * once; members who run it later are given the key by any reader's next {@link Sync.syncAreas}. A rule that lets
   * more members read gives them what was written before as well. `area` is 1 to 63 lowercase letters, digits and
   * dashes, not starting with a dash. Rejects with `not-member` when this device may not, `invalid-name` for a
   * malformed name, and `not-paired`.
   */
  setArea(area: string, options: { readonly reads: SyncAreaReads }): Promise<void>;
  /**
   * The reading keys of an area this device reads: `current` to seal new data under, and `earlier` for what was
   * sealed before a key change. keepwell never seals with them itself: pass one as the `key` of a stream, as a file
   * key, or to the app's own sealing, and keep the key's `generation` beside what it sealed. A member that stops
   * being a reader, by removal or by a lower role, keeps the keys it already held and so what was sealed under them;
   * it is given no later key. Rejects with `not-member` when the account has no such area, this device's role does
   * not read it, no reader has given this device the key yet, or the area is between two keys; and `not-paired`.
   */
  areaKeys(area: string): Promise<SyncAreaKeys>;
  /**
   * Keeps areas working; call it from every member now and then, as when the app syncs, beside
   * {@link Sync.renewMembers}. It publishes the public key that area keys are sealed to for this device, seals each
   * area's key to the readers that lack it, and, where this device's role allows, finishes a key change that a
   * removal left owed and signs again a rule whose signer was removed. Resolves the areas as {@link Sync.areas}
   * does. A device that is not a current member changes nothing. Rejects with `not-member` in an account with no
   * membership, and `not-paired`.
   */
  syncAreas(): Promise<SyncArea[]>;
  /**
   * Gives an area a new reading key now, sealed to its current readers, with the earlier keys this device holds
   * carried along. {@link Sync.removeMember} and a lowering by {@link Sync.admitMember} already do this for every
   * area the member read; call it when a reader's device may have been copied. Only a reader of the area that is a
   * `sub-admin` or above may. Rejects with `not-member` when this device may not or the area has no rule, and
   * `not-paired`.
   */
  rekeyArea(area: string): Promise<void>;
  /**
   * The account's policy: how long a membership lasts, and where each part of the data is to be kept. It is one
   * statement signed by an admin or the founder, and this device follows only one whose signature leads back to the
   * founder it trusts, and never an earlier one than it has read. keepwell applies `memberDays` itself, to every
   * membership signed with no `validDays`; the placements are for whatever stores the data to follow. An account with
   * no policy, or with no membership, resolves the defaults with `version` 0. This call writes nothing. Rejects with
   * `not-paired`.
   */
  policy(): Promise<SyncPolicy>;
  /**
   * Changes the policy, as an admin or the founder; a part left out of `change` stays as it is. Resolves the policy
   * now in force. Every device takes it the next time it reads the account, and an admin or founder that has read it
   * puts it back, from {@link Sync.syncAreas}, if the folder loses it. Rejects with `not-member` when this device may
   * not or the account has no membership, a `TypeError` for a value out of range, and `not-paired`.
   */
  setPolicy(change: SyncPolicyChange): Promise<SyncPolicy>;
  /**
   * Which person carries each member device, and each person's role. A link stands when a member above the device
   * signed it, or the founder for itself, and this device follows only one whose signature leads back to the founder
   * it trusts, and never an earlier one than it has read while its signer could still sign it. A person's role is
   * the highest among their devices whose membership is current. `claims` are devices' own unconfirmed words. Links
   * open and lock nothing: roles stay on devices, and keepwell does not check that the person is who the signer
   * says. An account with no membership resolves empty lists. This call writes nothing to the folder. Rejects with
   * `not-paired`.
   */
  people(): Promise<SyncPeople>;
  /**
   * States that a member device is carried by `person`, replacing what this account said before; `null` states that
   * it is carried by nobody named. Only a member above the device's role may, and the founder for its own device.
   * The statement falls if its signer stops being a member above the device, or the device changes its signing
   * key. Rejects with `not-member` when this device may not, the device is no member or the account has no
   * membership, `invalid-name` for a device id that is not one, a `TypeError` for a person out of range, and
   * `not-paired`.
   */
  linkPerson(deviceId: string, person: SyncPerson | null): Promise<void>;
  /**
   * Says of this device which person carries it, such as who {@link Sync.identity} resolves, for a member above it
   * to read in {@link Sync.people} `claims` and confirm with {@link Sync.linkPerson}; `null` takes the claim back.
   * On the founder's device it is the link itself. Rejects with `not-member` when this device is not a current
   * member or the account has no membership, a `TypeError` for a person out of range, and `not-paired`.
   */
  claimPerson(person: SyncPerson | null): Promise<void>;
  /**
   * Removes a device's roster entry, from a paired device. It revokes nothing: the device keeps the account key, and
   * its entry comes back if it pairs or recovers again. To cut a device off, use {@link Sync.revokeDevices}. In an
   * account with a membership only a current `sub-admin` or above may, and not for a member of its own role or
   * above. Rejects with `not-paired`, `not-member`, or `invalid-name` for a malformed id.
   */
  removeDevice(deviceId: string): Promise<void>;
  /**
   * Cuts devices off: replaces the account key and the vault key, hands the new ones to every other device on the
   * roster whose device key this device pinned before the call, removes the named devices from the roster, and
   * resolves a new recovery code to show once. Needs the vault unlocked.
   *
   * What the app may promise: a revoked device keeps whatever it already downloaded and whatever stays under a
   * retired key (old copies, provider history, locked spaces not saved since). After this resolves it cannot read
   * anything sealed under the new keys, and no device that took them accepts anything it writes under the old one.
   * Without a server ordering writes there are exceptions: a device offline throughout still trusts the revoked one
   * until it takes the new key, and takes a key the revoked device made if that device also deletes the real
   * handover; whoever can write the folder can delete it or roll it back (devices fail closed, but the data is gone);
   * a write under the old key while the rotation runs is not carried over; and a roster entry the revoked device
   * planted that this device already pinned is reached. So the app also revokes the device's sign-in: on Tiamat
   * Drive with the account server's `POST /api/devices/revoke`, which ends its OAuth chain; on a drive provider,
   * where plain documents were never under the account key, by telling the user to sign it out of the drive.
   *
   * Revoke a lost device before pairing its replacement: while it is still paired it can sign another key into the
   * replacement's entry. Other devices take the new key on their next call, without the recovery code; a device listed
   * in `unreached` pairs again, and is then reached by every device on the next rotation. Until it does, a device
   * holding the new key that is stolen later could take its place, so show it as unreached in the devices list. When the account has a PIN, pass it (or null to remove it) in `options.pin`. A crash part way is
   * finished by the next call on this device, which then resolves the unfinished revocation whatever ids it is given.
   * Rejects with `locked` when the vault is locked or the PIN option is missing, `wrong-code` for a wrong PIN,
   * `invalid-name` for a malformed id, none, or this device's own, `not-paired`, `conflict` when another device
   * changed the key or the account file first (try again), and, in an account with a membership, `not-member`
   * unless this device is a current `sub-admin` or above and every named device that is a member is below it.
   */
  revokeDevices(deviceIds: readonly string[], options?: SyncRevokeOptions): Promise<SyncRevocation>;
  /**
   * The account keys earlier rotations retired, oldest first, each with its vault key while the vault is unlocked,
   * and the locked space files they may open, for reading what is still sealed under them, such as a locked space not
   * saved since. Empty before any rotation.
   * Rejects with `not-paired`, or `unreadable` when the retired keys' file is missing or altered.
   */
  retiredKeys(): Promise<SyncRetiredKeys>;
  /** Whether the vault is unlocked on this device and whether a PIN can unlock it. Rejects with `not-paired`. */
  vaultStatus(): Promise<SyncVaultStatus>;
  /**
   * Unlocks the vault with its PIN. Rejects with `wrong-code` for a wrong PIN, `locked` when the account has no PIN,
   * and `not-paired`. The app slows repeated wrong PINs itself and runs this off the main thread.
   */
  unlockVault(pin: string, options: { argon2id: SyncArgon2id }): Promise<void>;
  /**
   * Sets, changes or, with `null`, removes the vault PIN, with the vault unlocked. Rejects with `locked` or
   * `not-paired`, and with `conflict` when another device changed the PIN at the same moment.
   */
  setVaultPin(options: { pin: string; argon2id: SyncArgon2id; params?: SyncPinParams } | null): Promise<void>;
  /**
   * Seals the vault key on this device under a biometric key, with the vault unlocked, so a fingerprint or face
   * unlocks it from then on. Call it again after the platform drops the key (new enrollment, cleared site data).
   * Rejects with `locked` or `not-paired`, or with the key's own error.
   */
  enableBiometricUnlock(key: SyncBiometricKey): Promise<void>;
  /**
   * Unlocks the vault with the biometric key; the platform shows its prompt. Rejects with `locked` when this device
   * has no biometric unlock for the current vault, `unreadable` when the key opens something else, or with the key's
   * own error (canceled, enrollment changed).
   */
  unlockVaultWithBiometric(key: SyncBiometricKey): Promise<void>;
  /** Removes this device's biometric unlock. */
  disableBiometricUnlock(): Promise<void>;
  /** Forgets the vault key on this device until the next unlock. */
  lockVault(): Promise<void>;
  /** The vault key, for opening and sealing locked spaces. Rejects with `locked` or `not-paired`. Do not store it. */
  vaultKey(): Promise<Uint8Array>;
  /**
   * The user's copy of their recovery code on the account server, signed in as this sync; undefined for a
   * provider without one, which is every drive provider. See {@link SyncRecoveryCopy}.
   */
  readonly recoveryCopy: SyncRecoveryCopy | undefined;
}

/**
 * Creates the sync engine for one provider. It needs `fetch` and WebCrypto, and nothing else.
 * @public
 */
export function createSync(options: SyncOptions): Sync {
  const { kv, redirectUri } = options;
  const fetchFn: Fetch = options.fetch ?? ((...a) => fetch(...a));
  const now = options.now ?? Date.now;
  const K = keysOf(options.prefix ?? defaultPrefix(options.provider));
  const counters = countersOf(kv, K.counters, options.provider, now);
  const filesFloors = filesFloorsOf(kv, K.filesFloors);
  const { serial, calls } = queueOf();
  const heldKey = heldKeyOf(calls, () => currentKey());
  const provider = options.provider.sealed ? sealedProvider(options.provider, heldKey, options.provider.folder, counters.memory) : options.provider;
  if (options.provider.sealed && !options.keyStore) throw new TypeError('createSync needs a keyStore for a sealed provider');
  const watch: Watch = { cursor: null };
  const storeLock = options.provider.storeLock?.bind(options.provider);
  const withToken = storeLock ? provingAccessOf(tokenAccessOf(kv, K.tokens, provider, fetchFn, now), (token) => proveToStore(token)) : tokenAccessOf(kv, K.tokens, provider, fetchFn, now);
  const deviceId = () => readDeviceId(kv, K.device);
  const moved = movedGuardOf(provider, withToken, now, kv, K.moved);
  // `held` goes last: while it stands, a try cut off part way still sees another account and clears the rest.
  const forgetDeviceState = async () => {
    for (const name of DEVICE_STATE) if (name !== 'held') await kv.set(K[name], '');
    await kv.set(K.held, '');
  };
  const engine: Engine = {
    kv,
    keys: K,
    provider,
    now,
    withToken,
    deviceId,
    writerId: () => writerId(),
    forgetCounter: counters.forget,
    ensureReadme: readmeWriter(provider, withToken, now, options.readme),
    moved,
    merge: options.merge,
    onConflict: options.onConflict,
    conflictCopies: options.conflictCopies ?? true,
  };
  const { currentKey, proveToStore, settleStoreLock, trimFilesKey, forgetKeys, forgetSession, ownerKey, keyIds, dropKeys, writerId, ...accountCalls } = accountOf({
    root: provider.account ?? provider,
    raw: options.provider.sealed ? (options.provider.account ?? options.provider) : undefined,
    withToken,
    serial,
    deviceId,
    now,
    keyStore: options.keyStore,
    kv,
    biometricEntry: K.biometric,
    heldKeyId: K.held,
    devicePubEntry: K.devicePub,
    deviceSigEntry: K.deviceSig,
    deviceIdsEntry: K.deviceIds,
    pinsEntry: K.pins,
    rotationEntry: K.rotation,
    keptEntry: K.kept,
    forgetDeviceState,
    membersEntry: K.members,
    areasEntry: K.areas,
    policyEntry: K.policy,
    peopleEntry: K.people,
    retiredEntry: K.retired,
    sharePinsEntry: K.sharePins,
    collectionPinsEntry: K.collectionPins,
    healEntry: K.heal,
    memory: counters.memory,
    storeLock,
    lockEntry: K.lock,
    filesFloors,
  });

  const fileCalls = filesOf({ provider: provider.account ?? provider, withToken, now, refuseIfMoved: moved.refuse });
  const headCalls = headsOf({ provider: provider.account ?? provider, withToken, now, floors: filesFloors });
  // How a sign-out ends: 'forget' deletes the keys too, 'keep' leaves them and the device's own state so it returns as
  // the same device, 'move' leaves the old storage whose device state was already copied to the new one, and 'drop'
  // leaves a storage signed in to for a move that did not happen, whose device state, kept or not, is as it was.
  const leave = async (mode: 'forget' | 'keep' | 'move' | 'drop') => {
    await counters.settled();
    await filesFloors.settled();
    // Best effort, and never a reason to stay signed in: the computer may be off.
    if (provider.signOut) {
      const t = await readJsonKv<Tokens>(kv, K.tokens);
      if (t) await provider.signOut(t.access).catch(() => undefined);
    }
    // Before the kv entries that name the keys are cleared.
    if (mode === 'forget') await forgetKeys();
    else await forgetSession({ setup: mode === 'move' });
    const kept = mode === 'keep' ? new Set<string>(KEPT.map((name) => K[name])) : mode === 'drop' ? new Set<string>([...KEPT, 'kept' as const].map((name) => K[name])) : new Set<string>();
    for (const key of Object.values(K)) if (!kept.has(key)) await kv.set(key, '');
    // Until the kept key checks against an account file, the next sign-in may be to another account.
    if (mode === 'keep') await kv.set(K.kept, '1');
    counters.unload();
    filesFloors.unload();
    watch.cursor = null;
    moved.reset();
  };
  const sync: Sync = {
    ...streamsOf({ provider, withToken, serial, deviceId: () => writerId(), fileOf, now, refuseIfMoved: moved.refuse }),
    ...fileCalls,
    ...headCalls,
    ...historyOf({ provider: provider.account ?? provider, withToken, now, refuseIfMoved: moved.refuse, floors: filesFloors, files: fileCalls, heads: headCalls }),
    ...accountCalls,
    filesList: (listOptions) => {
      const given = listOptions?.key;
      // A session that holds only the Files key cannot read the sealed note a move leaves, so it cannot be told of one.
      const refuseIfMoved = given ? () => moved.refuse().catch((e: unknown) => (e instanceof SyncError && e.code === 'not-paired' ? undefined : Promise.reject(e))) : moved.refuse;
      const key = given ? async () => given : () => sync.filesKey();
      const readersOfMark = async () => {
        const behind = readersBehind(await sync.devices(), 'files-list', 2, 'marking a file important');
        if (behind) throw behind;
      };
      return filesListOf({ provider: provider.account ?? provider, withToken, now, refuseIfMoved, key, floors: filesFloors, ...(given ? {} : { trim: trimFilesKey, readersOfMark }) });
    },
    // The raw provider: the sealed wrapper seals files, and the recovery copy is not a file.
    recoveryCopy: recoveryCopyOf(options.provider, withToken),
    deviceId: () => serial(deviceId),
    waitForChange: (waitOptions) => waitForChange(engine, serial, watch, waitOptions),
    signInUrl: (signInOptions) => serial(() => authorizeUrl(provider.oauth, redirectUri, kv, K.pending, signInOptions?.nonce)),
    finishSignIn: (callbackUrl) =>
      serial(async () => {
        const t = await exchangeCode(fetchFn, provider.oauth, redirectUri, callbackUrl, kv, K.pending);
        await kv.set(K.tokens, JSON.stringify(t));
        watch.cursor = null;
        moved.reset();
      }),
    signInWithCode: (code) =>
      serial(async () => {
        if (!provider.signInWithCode) throw new SyncError('sign-in-failed', `${provider.id} signs in through its own page, not with a code`);
        const t = await provider.signInWithCode(code);
        await kv.set(K.tokens, JSON.stringify({ access: t.access, refresh: t.refresh, expiresAt: t.expiresAt }));
        watch.cursor = null;
        moved.reset();
      }),
    signOut: (options) => serial(() => leave(options?.keepKeys === true ? 'keep' : 'forget')),
    accessToken: () => {
      if (provider.credentialOnly) return Promise.reject(new SyncError('sign-in-failed', `${provider.id} keeps this device's own credential, not an access token to hand out`));
      return withToken(async (token) => token);
    },
    identity: () =>
      withToken(async () => {
        const t = await readJsonKv<Tokens>(kv, K.tokens);
        return provider.oauth.identity && t?.idToken ? readIdToken(provider.oauth.identity, t.idToken) : null;
      }),
    status: async () => ((await kv.get(K.tokens)) ? 'ready' : 'signed-out'),
    pull: () =>
      serial(async () => {
        const pulled = await pull(engine);
        // What a membership change left owed to a locked store's copy is retried here; with nothing owed it makes no request.
        await settleStoreLock();
        return pulled;
      }),
    push: (doc) => serial(() => push(engine, doc)),
    documents: () => serial(() => documents(engine)),
    remove: (name, deletedAt = now()) => serial(() => remove(engine, name, deletedAt)),
  };
  INTERNALS.set(sync, { kv, keys: K, provider, root: provider.account ?? provider, withToken, serial, now, leave: () => serial(() => leave('move')), drop: () => serial(() => leave('drop')), ownerKey, keyIds, forgetDeviceState, dropKeys });
  return sync;
}

type Keys = SyncInternals['keys'];

// What a device keeps through a sign-out that keeps its keys: who it is, the keys it holds and what it pinned and
// retired, so it comes back as the same listed device. Tokens, revisions, counters and floors belong to the sign-in.
const KEPT = ['device', 'devicePub', 'deviceSig', 'deviceIds', 'held', 'pins', 'retired', 'rotation', 'biometric'] as const;
// What a device forgets before it joins another account under the same storage key: who it was in the one before.
export const DEVICE_STATE = [...KEPT, 'kept', 'members', 'areas', 'policy', 'people'] as const;

const keysOf = (prefix: string): Keys => ({
  tokens: `${prefix}tokens`,
  pending: `${prefix}pending`,
  revs: `${prefix}revs`,
  hashes: `${prefix}hashes`,
  device: `${prefix}device`,
  gone: `${prefix}gone`,
  biometric: `${prefix}biometric`,
  held: `${prefix}held`,
  devicePub: `${prefix}devicekey`,
  deviceSig: `${prefix}devicesig`,
  deviceIds: `${prefix}deviceids`,
  kept: `${prefix}kept`,
  pins: `${prefix}pins`,
  rotation: `${prefix}rotation`,
  members: `${prefix}members`,
  areas: `${prefix}areas`,
  policy: `${prefix}policy`,
  people: `${prefix}people`,
  counters: `${prefix}counters`,
  retired: `${prefix}retired`,
  lock: `${prefix}storelock`,
  sharePins: `${prefix}sharepins`,
  collectionPins: `${prefix}collectionpins`,
  heal: `${prefix}heal`,
  collectionSeen: `${prefix}collectionseen`,
  moved: `${prefix}moved`,
  filesFloors: `${prefix}filesfloors`,
  handoffHandled: `${prefix}handoffhandled`,
});

/** What a sync's document calls share: its device state, its provider, and the app's conflict rules. */
interface Engine {
  readonly kv: SyncKv;
  readonly keys: Keys;
  /** The app folder, sealed when the provider is. */
  readonly provider: SyncProvider;
  readonly now: () => number;
  readonly withToken: SyncInternals['withToken'];
  readonly deviceId: () => Promise<string>;
  /** The device id a write to the storage is made under: refused while a kept identity waits for its own account. */
  readonly writerId: () => Promise<string>;
  readonly forgetCounter: (file: string) => Promise<void>;
  readonly ensureReadme: () => Promise<void>;
  readonly moved: MovedGuard;
  readonly merge: SyncOptions['merge'];
  readonly onConflict: SyncOptions['onConflict'];
  readonly conflictCopies: boolean;
}

interface Counters {
  readonly memory: SealMemory;
  /** Forgets the counter of one file. */
  readonly forget: (file: string) => Promise<void>;
  /** Waits for the last save to settle, failed or not. */
  readonly settled: () => Promise<void>;
  /** Drops what was loaded, so the next call reads the device again. */
  readonly unload: () => void;
}

// The highest sealed counter this device has seen per path, loaded once and saved in order, so the parallel reads
// of a pull lose none of them.
function countersOf(kv: SyncKv, key: string, raw: SyncProvider, now: () => number): Counters {
  let counterLoad: Promise<Record<string, number>> | null = null;
  let counterSave: Promise<void> = Promise.resolve();
  const counters = (): Promise<Record<string, number>> => {
    counterLoad ??= readJsonKv<unknown>(kv, key).then((c) => (c && typeof c === 'object' && !Array.isArray(c) ? (c as Record<string, number>) : {}));
    const load = counterLoad;
    // A failed read is tried again on the next call rather than failing every sealed call until sign-out.
    load.catch(() => {
      if (counterLoad === load) counterLoad = null;
    });
    return load;
  };
  const saveCounters = (c: Record<string, number>): Promise<void> => {
    const text = JSON.stringify(c);
    counterSave = counterSave.catch(() => undefined).then(() => kv.set(key, text));
    return counterSave;
  };
  return {
    memory: {
      seen: async (path) => {
        const c = await counters();
        return Object.hasOwn(c, path) ? c[path] : undefined;
      },
      note: async (path, counter) => {
        const c = await counters();
        if (Object.hasOwn(c, path) && (c[path] as number) >= counter) return;
        c[path] = counter;
        await saveCounters(c);
      },
      now,
      forgetAfterMs: TOMBSTONE_DAYS * 86_400_000,
    },
    // Only after a real delete: a document made again later may come from a device whose clock is behind.
    forget: async (file) => {
      const path = raw.folder === undefined ? file : `${raw.folder}/${file}`;
      const c = await counters();
      if (!Object.hasOwn(c, path)) return;
      delete c[path];
      await saveCounters(c);
    },
    settled: () => counterSave.catch(() => undefined),
    unload: () => {
      counterLoad = null;
    },
  };
}

interface Queue {
  readonly serial: <T>(task: () => Promise<T>) => Promise<T>;
  /** How many calls have started. */
  readonly calls: () => number;
}

// One call at a time: pull writes back the revisions it saw, which would drop one a concurrent push recorded.
function queueOf(): Queue {
  let queue: Promise<unknown> = Promise.resolve();
  let calls = 0;
  return {
    serial: <T>(task: () => Promise<T>): Promise<T> => {
      const run = queue.then(() => {
        calls++;
        return task();
      });
      queue = run.catch(() => undefined);
      return run;
    },
    calls: () => calls,
  };
}

// The account key a sealed store is read and written under, checked against the account file once per call, so a
// device takes a rotated key before it writes anything under the retired one.
function heldKeyOf(calls: () => number, currentKey: () => Promise<Uint8Array>): () => Promise<Uint8Array> {
  let checked: { call: number; key: Promise<Uint8Array> } | null = null;
  return () => {
    if (checked?.call !== calls()) checked = { call: calls(), key: currentKey() };
    const pending = checked.key;
    pending.catch(() => {
      if (checked?.key === pending) checked = null;
    });
    return pending;
  };
}

/**
 * Token access for a store that can lock: a call the store refuses because this sign-in has not proved it is a member
 * device is made once more after `prove` resolves true. The refusal carries status 403, which a `not-member` the
 * library raises itself never does.
 */
function provingAccessOf(withToken: SyncInternals['withToken'], prove: (token: string) => Promise<boolean>): SyncInternals['withToken'] {
  return (task) =>
    withToken(async (token) => {
      try {
        return await task(token);
      } catch (e) {
        if (!(e instanceof SyncError && e.code === 'not-member' && e.status === 403) || !(await prove(token))) throw e;
        return task(token);
      }
    });
}

function tokenAccessOf(kv: SyncKv, key: string, provider: SyncProvider, fetchFn: Fetch, now: () => number): SyncInternals['withToken'] {
  const tokens = async (): Promise<Tokens> => {
    const t = await readJsonKv<Tokens>(kv, key);
    if (!t) throw new SyncError('signed-out', 'not signed in');
    return t;
  };
  // Concurrent pull reads share one refresh, so a provider that rotates refresh tokens sees each one used once.
  let refreshing: Promise<Tokens> | null = null;
  const refresh = (t: Tokens): Promise<Tokens> => {
    refreshing ??= (async () => {
      try {
        const current = await tokens();
        // Another read already refreshed the token this one was refused with.
        if (current.access !== t.access) return current;
        // A provider's own refresh returns no ID token; the last one still says who signed in.
        const fresh = provider.refresh ? { ...(t.idToken === undefined ? {} : { idToken: t.idToken }), ...(await provider.refresh(t)) } : await refreshTokens(fetchFn, provider.oauth, t);
        await kv.set(key, JSON.stringify(fresh));
        return fresh;
      } catch (e) {
        if (e instanceof SyncError && e.code === 'signed-out') await kv.set(key, '');
        throw e;
      } finally {
        refreshing = null;
      }
    })();
    return refreshing;
  };
  return async <T>(task: (token: string) => Promise<T>): Promise<T> => {
    let t = await tokens();
    if (t.expiresAt - EXPIRY_MARGIN_MS < now()) t = await refresh(t);
    try {
      return await task(t.access);
    } catch (e) {
      // A 403 refuses the call for this account or device, so a new token would be refused the same way.
      if (!(e instanceof SyncError && e.code === 'unauthorized') || e.status === 403) throw e;
      return task((await refresh(t)).access);
    }
  };
}

async function readDeviceId(kv: SyncKv, key: string): Promise<string> {
  let id = await kv.get(key);
  if (!id) {
    // A device id names a folder and files; SharePoint refuses any name holding `_vti_`.
    do id = b64url(randomBytes(12));
    while (/_vti_/i.test(id));
    await kv.set(key, id);
  }
  return id;
}

function readmeWriter(provider: SyncProvider, withToken: SyncInternals['withToken'], now: () => number, readme: string | undefined): () => Promise<void> {
  let readmeChecked = false;
  return async () => {
    if (readmeChecked || readme === undefined) return;
    try {
      await withToken((token) => provider.write(token, SYNC_README_FILE, utf8(readme), null, now()));
    } catch (e) {
      // Already there, from this device or another: leave the user's copy alone.
      if (!(e instanceof SyncError && e.code === 'conflict')) throw e;
    }
    readmeChecked = true;
  };
}

// Keyed by document and file names, which the app's user chooses: nothing inherited, so `toString` reads as absent.
const map = async (kv: SyncKv, key: string): Promise<Record<string, string>> => bare((await readJsonKv<Record<string, string>>(kv, key)) ?? {});
const numbers = async (kv: SyncKv, key: string): Promise<Record<string, number>> => bare((await readJsonKv<Record<string, number>>(kv, key)) ?? {});

async function forget(e: Engine, file: string): Promise<void> {
  const revs = await map(e.kv, e.keys.revs);
  const hashes = await map(e.kv, e.keys.hashes);
  delete revs[file];
  delete hashes[file];
  await e.kv.set(e.keys.revs, JSON.stringify(revs));
  await e.kv.set(e.keys.hashes, JSON.stringify(hashes));
  await e.forgetCounter(file);
}

async function record(e: Engine, file: string, rev: string, bytes: Uint8Array): Promise<void> {
  const revs = await map(e.kv, e.keys.revs);
  const hashes = await map(e.kv, e.keys.hashes);
  revs[file] = rev;
  hashes[file] = await hashOf(bytes);
  await e.kv.set(e.keys.revs, JSON.stringify(revs));
  await e.kv.set(e.keys.hashes, JSON.stringify(hashes));
}

type Tombstone = { name: string; deletedAt: number };

const ahead = (at: number, now: () => number): number => (at > now() + MAX_AHEAD_MS ? now() : at);
const newer = (a: number, b: number): boolean => Math.floor(a / 1000) > Math.floor(b / 1000);
const cutoff = (now: () => number): number => now() - TOMBSTONE_DAYS * 86_400_000;
const pruned = (gone: Record<string, number>, now: () => number): Record<string, number> => bare(Object.fromEntries(Object.entries(gone).filter(([, at]) => at >= cutoff(now))));

const parseLog = (bytes: Uint8Array, now: () => number): Tombstone[] =>
  fromUtf8(bytes)
    .split('\n')
    .flatMap((line) => {
      try {
        const t = JSON.parse(line) as Partial<Tombstone>;
        return typeof t.name === 'string' && typeof t.deletedAt === 'number' ? [{ name: t.name, deletedAt: ahead(t.deletedAt, now) }] : [];
      } catch {
        return [];
      }
    });

/** Every device's deletes, newest per name, read straight from the folder. */
async function readTombstones(e: Engine, entries: SyncRemoteEntry[]): Promise<Map<string, number>> {
  const latest = new Map<string, number>();
  for (const entry of entries) {
    if (!entry.name.startsWith(TOMBSTONES)) continue;
    const file = await e.withToken((token) => e.provider.read(token, entry.name));
    for (const t of file ? parseLog(file.bytes, e.now) : []) if (t.deletedAt >= cutoff(e.now)) latest.set(t.name, Math.max(t.deletedAt, latest.get(t.name) ?? 0));
  }
  return latest;
}

/**
 * Reads the delete logs that changed since the last pull into `gone`, the newest known delete per name, and returns
 * the names whose delete is new to this device. Nothing is saved: the pull saves it once every read has succeeded.
 */
async function readNewDeletes(e: Engine, entries: SyncRemoteEntry[], seen: Record<string, string>, gone: Record<string, number>): Promise<Set<string>> {
  const fresh = new Set<string>();
  for (const entry of entries) {
    if (!entry.name.startsWith(TOMBSTONES) || seen[entry.name] === entry.rev) continue;
    const log = await e.withToken((token) => e.provider.read(token, entry.name));
    if (!log) continue;
    seen[log.name] = log.rev;
    // A log is compacted only when its device next deletes, so it can still hold lines past the window.
    for (const t of parseLog(log.bytes, e.now)) {
      if (t.deletedAt < cutoff(e.now) || t.deletedAt <= (gone[t.name] ?? 0)) continue;
      gone[t.name] = t.deletedAt;
      fresh.add(t.name);
    }
  }
  return fresh;
}

/**
 * Saves a losing edit as its own document and returns that name. The name comes from the edit's own time and
 * content, so two devices settling the same conflict write one copy, and two losers in one second write two.
 */
async function saveCopy(e: Engine, loser: SyncDoc): Promise<string | undefined> {
  const stamp = new Date(loser.updatedAt).toISOString().slice(0, 19).replace('T', ' ').replace(/:/g, '.');
  const bytes = new Uint8Array(loser.bytes);
  const digest = hex(await sha256(bytes));
  // The short hash names nearly every copy; the full one settles the rare clash between two different contents.
  for (const tag of [digest.slice(0, 8), digest]) {
    const suffix = ` (conflicted copy ${stamp} ${tag})`;
    // A long name is shortened by whole characters until its copy's file name fits.
    for (let chars = Array.from(loser.name); chars.length > 0; chars = chars.slice(0, -1)) {
      const name = chars.join('') + suffix;
      let file: string;
      try {
        file = checkedFileOf(name);
      } catch {
        continue;
      }
      try {
        // Not recorded as seen, so this device's next pull returns the copy like any other new document.
        await e.withToken((token) => e.provider.write(token, file, bytes, null, loser.updatedAt));
        return name;
      } catch (err) {
        if (!(err instanceof SyncError && err.code === 'conflict')) throw err;
      }
      // Another device settling the same conflict saved it first, unless the file holds something else.
      const there = await e.withToken((token) => e.provider.read(token, file));
      if (!there || (await hashOf(there.bytes)) === (await hashOf(bytes))) return name;
      break;
    }
  }
  return undefined;
}

const docOf = (name: string, bytes: Uint8Array, updatedAt: number): SyncDoc => ({ name, text: fromUtf8(bytes), bytes, updatedAt });

/** The change cursor `waitForChange` holds between calls; a sign-in drops it. */
interface Watch {
  cursor: string | null;
}

async function waitForChange(e: Engine, serial: SyncInternals['serial'], watch: Watch, waitOptions?: { readonly signal?: AbortSignal }): Promise<boolean | null> {
  const { provider, withToken } = e;
  const { changeCursor: cursorOf, waitForChange: wait } = provider;
  if (!cursorOf || !wait) return null;
  const signal = waitOptions?.signal;
  const fresh = () => serial(() => withToken((token) => cursorOf.call(provider, token)));
  watch.cursor ??= await fresh();
  if (watch.cursor === null) return null;
  let answer: { changed: boolean; backoffMs: number };
  try {
    answer = await wait.call(provider, watch.cursor, signal);
  } catch (err) {
    watch.cursor = null;
    throw err;
  }
  // The next cursor is taken before resolving, so anything the app's re-read misses still wakes the next call.
  if (answer.changed) watch.cursor = await fresh();
  if (answer.backoffMs > 0) await pause(answer.backoffMs, signal);
  return answer.changed;
}

async function pull(e: Engine): Promise<SyncDoc[]> {
  const { kv, keys: K, provider, withToken, now } = e;
  const seen = await map(kv, K.revs);
  const hashes = await map(kv, K.hashes);
  const entries = (await withToken((token) => provider.list(token))).map((entry) => ({ ...entry, modifiedAt: ahead(entry.modifiedAt, now) }));
  // The listing only says a note may be there; the note counts once its body has been read and opened.
  const note = entries.some((entry) => entry.name === MOVED_NOTE) ? await withToken((token) => provider.read(token, MOVED_NOTE)) : null;
  const refusal = (await e.moved.found(note)) ?? (await e.moved.cleared());
  if (refusal) throw refusal;
  // Group by document name: an older build wrote names with capitals unencoded, so one name can have two files.
  const byName = new Map<string, SyncRemoteEntry[]>();
  for (const entry of entries) {
    // A document's file name never holds a slash, so anything in a subfolder is the engine's own.
    const name = entry.name.includes('/') ? null : nameOf(entry.name);
    if (entry.name === SYNC_README_FILE || name === null) continue;
    byName.set(name, [...(byName.get(name) ?? []), entry]);
  }
  const wanted: { name: string; entry: SyncRemoteEntry }[] = [];
  const stale: string[] = [];
  for (const [name, group] of byName) {
    let canonical: string | null = null;
    try {
      canonical = fileOf(name);
    } catch {}
    // Newest wins; on a tie the canonical file, so a migrated copy replaces the old one.
    const [winner, ...rest] = group.sort((a, b) => b.modifiedAt - a.modifiedAt || Number(b.name === canonical) - Number(a.name === canonical));
    if (!winner) continue;
    for (const old of rest) if (old.name !== canonical) stale.push(old.name);
    if (seen[winner.name] !== winner.rev) wanted.push({ name, entry: winner });
  }
  const gone = pruned(await numbers(kv, K.gone), now);
  const fresh = await readNewDeletes(e, entries, seen, gone);
  // A delete just learned forgets the counter even when the name was made again since, by a device that may
  // have forgotten it too.
  for (const name of fresh) {
    let file: string;
    try {
      file = fileOf(name);
    } catch {
      continue;
    }
    await e.forgetCounter(file);
  }
  const deleted: SyncDoc[] = [];
  const doomed: string[] = [];
  for (const [name, deletedAt] of Object.entries(gone)) {
    const files = byName.get(name) ?? [];
    // Any file not newer than a known delete is dropped, however late it was uploaded, so an old edit cannot come back.
    if (files.some((f) => newer(f.modifiedAt, deletedAt))) continue;
    if (await newerWhenOpened(e, files, deletedAt)) continue;
    for (let i = wanted.length - 1; i >= 0; i--) if (wanted[i]?.name === name) wanted.splice(i, 1);
    for (const f of files) doomed.push(f.name);
    if (!fresh.has(name)) continue;
    // The file is usually gone from the folder already; this device must still forget the revision it saw.
    try {
      delete seen[fileOf(name)];
      delete hashes[fileOf(name)];
    } catch {}
    deleted.push({ name, text: '', bytes: new Uint8Array(), updatedAt: deletedAt, deleted: true });
  }
  const replayed: { name: string; file: string }[] = [];
  const docs = await readWanted(e, wanted, seen, hashes, gone, replayed);
  // Files go only after every read succeeded, so a failed pull leaves the folder and this device's state as they were.
  for (const file of [...stale, ...doomed, ...replayed.map((r) => r.file)]) {
    // Best effort: a stale or deleted copy left behind loses again on every pull.
    await withToken((token) => provider.remove(token, file)).catch(() => undefined);
    delete seen[file];
    delete hashes[file];
  }
  await kv.set(K.revs, JSON.stringify(seen));
  await kv.set(K.hashes, JSON.stringify(hashes));
  await kv.set(K.gone, JSON.stringify(gone));
  // A delete first learned this pull whose file only opened as older than it: the app still has to be told.
  for (const { name } of replayed) {
    if (!fresh.has(name) || deleted.some((d) => d.name === name)) continue;
    deleted.push({ name, text: '', bytes: new Uint8Array(), updatedAt: gone[name] as number, deleted: true });
  }
  return [...docs.filter((d): d is SyncDoc => d !== null), ...deleted];
}

/**
 * Whether any of `files` was last edited after `deletedAt`, by the time its body was sealed with. On a sealed store the
 * listing's time is the server's word and the body's is not, so a file is dropped as older than a delete only after it
 * has been opened. A plain store's file carries no such proof, and there the listing's time stands.
 */
async function newerWhenOpened(e: Engine, files: readonly SyncRemoteEntry[], deletedAt: number): Promise<boolean> {
  if (!e.provider.sealed) return false;
  for (const f of files) {
    const opened = await e.withToken((token) => e.provider.read(token, f.name));
    if (opened && newer(ahead(opened.modifiedAt, e.now), deletedAt)) return true;
  }
  return false;
}

/**
 * Reads the wanted files a few at a time into `seen` and `hashes`, returning each one's document in order. A file that
 * opens to a time no later than a delete on record is not returned; it goes to `replayed` to be removed.
 */
async function readWanted(e: Engine, wanted: { name: string; entry: SyncRemoteEntry }[], seen: Record<string, string>, hashes: Record<string, string>, gone: Record<string, number>, replayed: { name: string; file: string }[]): Promise<(SyncDoc | null)[]> {
  const docs: (SyncDoc | null)[] = new Array(wanted.length).fill(null);
  let next = 0;
  let failure: { error: unknown } | null = null;
  const worker = async () => {
    while (next < wanted.length && !failure) {
      const i = next++;
      const { name, entry } = wanted[i] as (typeof wanted)[number];
      try {
        const file = await e.withToken((token) => e.provider.read(token, entry.name));
        if (!file) continue;
        const deletedAt = gone[name];
        // The listing may have named a later time than the body was sealed with.
        if (deletedAt !== undefined && !newer(ahead(file.modifiedAt, e.now), deletedAt)) {
          replayed.push({ name, file: entry.name });
          continue;
        }
        const hash = await hashOf(file.bytes);
        const known = hashes[file.name] === hash;
        seen[file.name] = file.rev;
        hashes[file.name] = hash;
        // Only the revision changed, as after a rotation sealed the file again: nothing for the app to apply.
        if (!known) docs[i] = docOf(name, file.bytes, ahead(file.modifiedAt, e.now));
      } catch (error) {
        failure ??= { error };
      }
    }
  };
  // Every worker settles before the pull rejects, so no read outlives the queue slot it ran in.
  await Promise.all(Array.from({ length: Math.min(PULL_READS, wanted.length) }, worker));
  if (failure) throw (failure as { error: unknown }).error;
  return docs;
}

async function push(e: Engine, doc: SyncPushDoc): Promise<SyncDoc | null> {
  const { kv, keys: K, provider, withToken, now } = e;
  const { name, updatedAt = now() } = doc;
  const file = checkedFileOf(name);
  const bytes: Uint8Array<ArrayBuffer> = doc.bytes === undefined ? utf8(doc.text) : new Uint8Array(doc.bytes);
  // Content this device last pushed or pulled goes nowhere: an unchanged save costs no request.
  if ((await map(kv, K.hashes))[file] === (await hashOf(bytes))) return null;
  await e.moved.refuse();
  await e.ensureReadme();
  const remembered = doc.unseen ? undefined : (await map(kv, K.revs))[file];
  // A device with no revision of this file may be holding an edit from before a delete it already knows of.
  const known = remembered === undefined ? pruned(await numbers(kv, K.gone), now)[name] : undefined;
  if (known !== undefined && !newer(updatedAt, known)) return { name, text: '', bytes: new Uint8Array(), updatedAt: known, deleted: true };
  try {
    await record(e, file, await withToken((token) => provider.write(token, file, bytes, remembered ?? null, updatedAt)), bytes);
    return null;
  } catch (err) {
    if (!(err instanceof SyncError && err.code === 'conflict')) throw err;
  }
  const read = await withToken((token) => provider.read(token, file));
  const theirs = read && { ...read, modifiedAt: ahead(read.modifiedAt, now) };
  if (!theirs) {
    // The file this device last saw is gone: another device deleted it, and a later delete wins.
    const deletedAt = (await readTombstones(e, await withToken((token) => provider.list(token)))).get(name);
    if (deletedAt !== undefined && !newer(updatedAt, deletedAt)) {
      await forget(e, file);
      return { name, text: '', bytes: new Uint8Array(), updatedAt: deletedAt, deleted: true };
    }
    await record(e, file, await withToken((token) => provider.write(token, file, bytes, null, updatedAt)), bytes);
    return null;
  }
  const hash = await hashOf(bytes);
  const theirHash = await hashOf(theirs.bytes);
  // Two devices saved the same content: nothing to settle.
  if (theirHash === hash) {
    await record(e, file, theirs.rev, theirs.bytes);
    return null;
  }
  // The folder holds what this device last saw under a new revision, as after a rotation sealed it again, so this
  // edit was made on top of it.
  if (!doc.unseen && (await map(kv, K.hashes))[file] === theirHash) {
    await record(e, file, await withToken((token) => provider.write(token, file, bytes, theirs.rev, updatedAt)), bytes);
    return null;
  }
  return settleConflict(e, file, bytes, updatedAt, docOf(name, bytes, updatedAt), theirs, hash, theirHash);
}

/** Settles an edit against a different one another device saved first, by the app's merge or newest-edit-wins. */
async function settleConflict(
  e: Engine,
  file: string,
  bytes: Uint8Array<ArrayBuffer>,
  updatedAt: number,
  mine: SyncDoc,
  theirs: SyncRemoteFile,
  hash: string,
  theirHash: string,
): Promise<SyncDoc | null> {
  const { provider, withToken, merge, onConflict } = e;
  const { name } = mine;
  const other = docOf(name, theirs.bytes, theirs.modifiedAt);
  const merged = merge ? await merge(mine, other) : null;
  if (merged !== null) {
    const out: Uint8Array<ArrayBuffer> = typeof merged === 'string' ? utf8(merged) : new Uint8Array(merged);
    const at = Math.max(updatedAt, theirs.modifiedAt);
    const outHash = await hashOf(out);
    if (outHash === theirHash) {
      await record(e, file, theirs.rev, theirs.bytes);
      onConflict?.({ name, mine, theirs: other, kept: 'merged' });
      return other;
    }
    await record(e, file, await withToken((token) => provider.write(token, file, out, theirs.rev, at)), out);
    // Reported once the merge has landed, so a write that conflicts again reports nothing.
    onConflict?.({ name, mine, theirs: other, kept: 'merged' });
    return outHash === hash ? null : docOf(name, out, at);
  }
  // Dropbox keeps whole seconds, so an edit is newer only by a later second; a tie goes to this push.
  const theirsWin = newer(theirs.modifiedAt, updatedAt);
  const copy = e.conflictCopies ? await saveCopy(e, theirsWin ? mine : other) : undefined;
  onConflict?.({ name, mine, theirs: other, kept: theirsWin ? 'theirs' : 'mine', ...(copy === undefined ? {} : { copy }) });
  if (theirsWin) {
    await record(e, file, theirs.rev, theirs.bytes);
    return other;
  }
  await record(e, file, await withToken((token) => provider.write(token, file, bytes, theirs.rev, updatedAt)), bytes);
  return null;
}

async function documents(e: Engine): Promise<string[]> {
  const names = new Set<string>();
  for (const entry of await e.withToken((token) => e.provider.list(token))) {
    const name = entry.name.includes('/') || entry.name === SYNC_README_FILE ? null : nameOf(entry.name);
    if (name !== null) names.add(name);
  }
  return [...names];
}

async function remove(e: Engine, name: string, deletedAt: number): Promise<void> {
  const { kv, keys: K, provider, withToken, now } = e;
  const file = checkedFileOf(name);
  await e.moved.refuse();
  const log = `${TOMBSTONES}${await e.writerId()}.jsonl`;
  // Only this device writes its own log, so a conflict means a stale revision here: read it again and retry.
  for (let attempt = 0; ; attempt++) {
    const current = await withToken((token) => provider.read(token, log));
    const kept = (current ? parseLog(current.bytes, now) : []).filter((t) => t.name !== name && t.deletedAt >= cutoff(now));
    const text = [...kept, { name, deletedAt }].map((t) => JSON.stringify(t)).join('\n');
    try {
      const rev = await withToken((token) => provider.write(token, log, utf8(text), current?.rev ?? null, deletedAt));
      const revs = await map(kv, K.revs);
      revs[log] = rev;
      await kv.set(K.revs, JSON.stringify(revs));
      break;
    } catch (err) {
      if (!(err instanceof SyncError && err.code === 'conflict') || attempt > 0) throw err;
    }
  }
  const seenRev = (await map(kv, K.revs))[file];
  try {
    await withToken((token) => provider.remove(token, file, seenRev));
  } catch (err) {
    // The file is newer than the revision this device saw: the next pull weighs it against the delete by time.
    if (!(err instanceof SyncError && err.code === 'conflict')) throw err;
  }
  await forget(e, file);
  const gone = await numbers(kv, K.gone);
  gone[name] = Math.max(deletedAt, gone[name] ?? 0);
  await kv.set(K.gone, JSON.stringify(pruned(gone, now)));
}

/** The storage keys a sync uses on the device when the app gives no `prefix`. */
export const defaultPrefix = (provider: SyncProvider): string => (provider.folder === undefined ? `sync:${provider.id}:` : `sync:${provider.id}:${provider.folder}:`);

/** What a move reaches inside a sync: its device state, and its provider as the engine sees it (sealing included). */
export interface SyncInternals {
  readonly kv: SyncKv;
  readonly keys: Readonly<Record<'tokens' | 'pending' | 'revs' | 'hashes' | 'device' | 'gone' | 'biometric' | 'held' | 'devicePub' | 'deviceSig' | 'deviceIds' | 'kept' | 'pins' | 'rotation' | 'members' | 'areas' | 'policy' | 'people' | 'counters' | 'retired' | 'lock' | 'sharePins' | 'collectionPins' | 'heal' | 'collectionSeen' | 'moved' | 'filesFloors' | 'handoffHandled', string>>;
  /** The app folder. */
  readonly provider: SyncProvider;
  /** The account folder: every app's files and keepwell's own. */
  readonly root: SyncProvider;
  readonly withToken: <T>(task: (token: string) => Promise<T>) => Promise<T>;
  readonly serial: <T>(task: () => Promise<T>) => Promise<T>;
  readonly now: () => number;
  /** Signs out of this storage as `signOut` does, but leaves the keys in the key store for a storage that holds the same account. */
  readonly leave: () => Promise<void>;
  /** Forgets only the sign-in to this storage, for a move to it that did not happen: what the device held here stays as it was. */
  readonly drop: () => Promise<void>;
  /** The account key id what the device holds under this storage key belongs to, or null. Not queued. */
  readonly ownerKey: () => Promise<string | null>;
  /** Every key id this storage key names in the key store. Not queued. */
  readonly keyIds: () => Promise<Set<string>>;
  /** Clears the entries that say who the device is under this storage key, `held` last. Not queued. */
  readonly forgetDeviceState: () => Promise<void>;
  /** Deletes these key ids and an unfinished setup's keys, and forgets what the sync holds in memory of its account. Not queued. */
  readonly dropKeys: (ids: Iterable<string>) => Promise<void>;
}
const INTERNALS = new WeakMap<Sync, SyncInternals>();

export function internalsOf(sync: Sync): SyncInternals {
  const found = INTERNALS.get(sync);
  if (!found) throw new TypeError('not a Sync made by createSync');
  return found;
}

/** What the write calls ask before they write, so a storage the account moved away from takes nothing more. */
interface MovedGuard {
  /** Rejects with `moved` when the storage holds the move's note. */
  readonly refuse: () => Promise<void>;
  /** Judges a note a read found, or null for none: the `moved` error to throw, or undefined when it is no note to obey. Remembers an obeyed note until reset. */
  readonly found: (note: { readonly bytes: Uint8Array } | null) => Promise<SyncError | undefined>;
  /** Forgets what was learned, for a new sign-in. */
  readonly reset: () => void;
  /**
   * For a pull that has no note to obey: forgets what was learned, and remembers a note this device had obeyed as
   * withdrawn once a read of its name finds none. A read that does find one answers like `found`.
   */
  readonly cleared: () => Promise<SyncError | undefined>;
}

/**
 * What a device remembers of a storage's move note: the time in the note it last obeyed, and the latest note time it
 * has seen withdrawn. A note no later than that is a copy the store kept, not a move.
 */
interface MovedMemory {
  seen?: number;
  floor?: number;
}

// A read that found no note is trusted this long, so a burst of writes costs one extra request, not one each.
const MOVED_RECHECK_MS = 5000;

export const movedAtOf = (bytes: Uint8Array): number | undefined => {
  try {
    const at = (JSON.parse(fromUtf8(bytes)) as { movedAt?: unknown }).movedAt;
    return typeof at === 'number' && Number.isFinite(at) ? at : undefined;
  } catch {
    return undefined;
  }
};

/** Remembers that the notes up to the one with `movedAt` were withdrawn from this storage. */
export async function noteWithdrawn(side: { readonly kv: SyncKv; readonly keys: { readonly moved: string } }, movedAt: number): Promise<void> {
  const memory = (await readJsonKv<MovedMemory>(side.kv, side.keys.moved)) ?? {};
  await side.kv.set(side.keys.moved, JSON.stringify({ floor: Math.max(movedAt, memory.floor ?? movedAt) }));
}

/** Whether `note` is no later than a note this device saw withdrawn from the storage, so a copy the store kept and not a move. */
export async function isWithdrawnNote(side: { readonly kv: SyncKv; readonly keys: { readonly moved: string } }, note: { readonly bytes: Uint8Array }): Promise<boolean> {
  const at = movedAtOf(note.bytes);
  const floor = await withdrawnFloor(side);
  return at !== undefined && floor !== undefined && at <= floor;
}

/** The latest note time this device has seen withdrawn from the storage, if any. */
export async function withdrawnFloor(side: { readonly kv: SyncKv; readonly keys: { readonly moved: string } }): Promise<number | undefined> {
  return (await readJsonKv<MovedMemory>(side.kv, side.keys.moved))?.floor;
}

function movedGuardOf(provider: SyncProvider, withToken: SyncInternals['withToken'], now: () => number, kv: SyncKv, key: string): MovedGuard {
  let note: { readonly bytes: Uint8Array } | undefined;
  let clearAt: number | undefined;
  const memory = async () => (await readJsonKv<MovedMemory>(kv, key)) ?? {};
  const judge = async (read: { readonly bytes: Uint8Array } | null): Promise<SyncError | undefined> => {
    // A listing or a read that names a note the store cannot open is the store's word and nothing more.
    if (!read) return undefined;
    const at = movedAtOf(read.bytes);
    const known = await memory();
    if (at !== undefined && known.floor !== undefined && at <= known.floor) return undefined;
    if (at !== undefined && at !== known.seen) await kv.set(key, JSON.stringify({ ...known, seen: at }));
    note = read;
    return movedError(read);
  };
  const readNote = () => withToken((token) => provider.read(token, MOVED_NOTE));
  // A note this device obeyed and no longer finds, by a read of its own name and not only a listing, was withdrawn.
  const settle = async (read: { readonly bytes: Uint8Array } | null): Promise<SyncError | undefined> => {
    const refusal = await judge(read);
    if (refusal || read) return refusal;
    const known = await memory();
    if (known.seen !== undefined) await kv.set(key, JSON.stringify({ floor: Math.max(known.seen, known.floor ?? known.seen) }));
    return undefined;
  };
  return {
    // Once found the note stays until reset, so every later write is refused with no request.
    refuse: async () => {
      if (note !== undefined) throw await movedError(note);
      const at = now();
      if (clearAt !== undefined && at >= clearAt && at - clearAt < MOVED_RECHECK_MS) return;
      const refusal = await settle(await readNote());
      if (refusal) throw refusal;
      clearAt = at;
    },
    found: async (read) => (read ? judge(read) : undefined),
    reset: () => {
      note = undefined;
      clearAt = undefined;
    },
    cleared: async () => {
      note = undefined;
      clearAt = undefined;
      if ((await memory()).seen === undefined) return undefined;
      return settle(await readNote());
    },
  };
}

/** The `moved` error a move's note stands for; a note that does not parse still says the account moved. */
export async function movedError(note: { readonly bytes: Uint8Array } | null): Promise<SyncError> {
  let to: unknown;
  try {
    to = (JSON.parse(fromUtf8(note?.bytes ?? new Uint8Array())) as { to?: unknown }).to;
  } catch {}
  const name = typeof to === 'string' && to !== '' ? to : undefined;
  return new SyncError('moved', name ? `this account moved to ${name}` : 'this account moved to another storage', undefined, name);
}
