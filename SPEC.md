# keepwell folder format

This is what keepwell writes to the user's cloud storage. A port in another language that follows this spec can share
the same account with keepwell. Test vectors live in `test/vectors/`. Every port must produce them exactly.

Status: version 1 covers whole documents, streams, the account key, locked spaces and key rotation. Sections marked *reserved* name paths that later versions will use. A
version 1 client must leave them alone.

## Account folder

One account folder per provider: the Dropbox App Folder (`Apps/<registered app name>/`), the Google Drive
appDataFolder, the account's own space in Tiamat Drive (see "Tiamat Drive"), or on OneDrive either the app's own folder (`Apps/<registered app name>/`) or a folder in a shared
SharePoint document library. Several apps can share one registration, and each one keeps its files in its own **app folder**:

```
<account folder>/
  <app>/                      one per app, for example phonux/, browser/, player/
    README - DO NOT DELETE.txt
    <file>                    one per document
    moved/to.json             only once the account has moved to another storage
    tombstones/<deviceId>.jsonl
    streams/<stream>/<device>/incremental/<hash>
    streams/<stream>/<device>/snapshot/<hash>
  keys/account.json           shared by every app on the account
  keys/recovery.sealed
  keys/retired/<keyId>.json   only once the key has been rotated
  keys/handover/<keyId>/<device>.json  only until that device takes the new key
  pairing/<requestId>.req     only while a device is pairing
  pairing/<requestId>.grant
  pairing/invite-<slot>.req   only while a device joins with an invite, see "Invites"
  pairing/invite-<slot>.grant
  devices/<device>.json
  moved/to.json               only once the account has moved to another storage
  files/<fileId>/<version>/<n>.<tag>  a file's chunks, see "Files"
  files/<fileId>/<version>/index
  files/<fileId>/head         the current version, see "Files"
  files-list/<id>             one record per listed file or folder, see "Files list"
  keys/files-key.json         the Files key under the account key, see "Files list"
  share-keys/pins.json        only once the account has shared with a person, see "Pinned sharing keys"
  share-keys/collections.json only once the account holds a shared collection, see "Pinned collections"
  members/founder.json        only once the account has a membership, see "Membership"
  members/device-<device>.json
  members/ask-<device>.json
  members/removed-<device>-<n>.json
  members/policy.<device>.json  only once an admin or the founder has set a policy, see "Policy"
  areas/box-<device>.json     only once the account has areas, see "Areas"
  areas/<area>/rule.<device>.json
  areas/<area>/key-<n>.json
  areas/<area>/to-<n>.<device>.json
```

An app folder name is one segment of 1 to 63 characters: lowercase letters `a-z`, digits and `-`. It cannot start
with `-`. The names `tombstones`, `keys`, `pairing`, `devices`, `streams`, `moved`, `pool`, `files`, `files-list`, `share-keys`, `members` and `areas` are reserved and refused, since
they are keepwell's own folders. So are `forms`, which SharePoint refuses at the root of a library, and the Windows
device names `con`, `prn`, `aux`, `nul`, `com0` to `com9` and `lpt0` to `lpt9`, which OneDrive refuses. With no app folder, an app's files sit directly in the account folder, which is how version 0.1 wrote them.

- **Dropbox** uses real folders: `/<app>/<file>`. The app folder appears with its first upload, so a missing folder
  lists as empty.
- **Google Drive**: appDataFolder is flat, so a file is named `<app>/<file>`. A client lists the whole space and keeps
  only names that start with its own `<app>/`, with that prefix removed.
- **OneDrive** uses real folders, as Dropbox does, and keeps names' case. Its rules are under "OneDrive" below.

The `keys/`, `pairing/` and `devices/` folders exist only once a device sets up an account key. An account with none,
such as a store's shared library whose Microsoft 365 access is the boundary, syncs documents and plain streams as
usual. `keys/` absent is a supported state: a client must not require it, and the account calls are then not used.

Inside an app folder, a **document** is a file whose name holds no `/`. Paths with a `/` belong to keepwell itself
(`tombstones/` and `streams/` today, more later), and a client never reads them as documents. A client with no app folder sees other
apps' files as names with a `/` and ignores them the same way.

## File names

A document has a name the app chooses: any non-empty string of valid Unicode. Its file name is computed like this:

1. Encode the name as UTF-8, then percent-encode every byte except ASCII letters, digits and ``- ! ~ ' ( )``.
   Hex digits are uppercase. This is JavaScript's `encodeURIComponent` with `_`, `.` and `*` encoded as well:
   OneDrive refuses `*`, and with no `.` or `_` left no file can be its `.lock`, `desktop.ini` or `_vti_`.
2. Then percent-encode every uppercase ASCII letter `A-Z` that is not part of a `%XX` escape (`W` becomes `%57`).
   Dropbox treats names case-insensitively, so this keeps `Work` and `work` as two files.
3. If the result is, ignoring case, one of `con`, `prn`, `aux`, `nul`, `com0` to `com9`, `lpt0` to `lpt9` or `forms`,
   percent-encode its first character (`con` becomes `%63on`). OneDrive and SharePoint refuse those names.

The result must be at most 235 characters, so the full path fits (see "Path lengths"). A client refuses a longer name, an empty name, or one holding a lone UTF-16
surrogate, and uploads nothing. The name `README - DO NOT DELETE.txt` is never a document: no document name encodes to
it, because spaces are always encoded.

Reading back, a client percent-decodes the file name. A file that decodes to the same name as another file is an
older client's copy. Version 0.1 left capitals unencoded, and earlier builds left `_`, `.` and `*` plain. The newer of
the two wins; when their edit times are equal, the file whose name matches steps 1 to 3 wins. The loser may be deleted.

## File content and edit time

- The file holds the document's bytes unchanged: UTF-8 text for a text document, raw bytes otherwise. Nothing is
  added or wrapped.
- The **edit time** of a document is the time the app gives for the edit, in epoch milliseconds. It is stored as the
  provider's own modified time: Dropbox `client_modified` (whole seconds, truncated), and Drive `modifiedTime`.
- **Newest edit wins.** On a conflict, the edit with the later whole second wins. On a tie, the uploading device's
  edit wins.
- **Clocks set ahead.** Before comparing, a client counts any time it reads from the folder (a file's edit time or a
  delete's time) that is more than 5 minutes ahead of its own clock as its own current time, and reports that time to
  the app.

## Writes

A client remembers the revision it last saw of each file: Dropbox `rev`, or Drive `version`.

- **Dropbox**: upload with `mode: {".tag":"update","update":<rev>}`, or `mode: "add"` for a new file, with
  `autorename: false`. A 409 whose summary contains `conflict` means another device wrote first.
- **Drive**: look the file up by name, compare its `version` with the remembered one, then upload. This is not
  atomic. Two devices that create the same name at once leave two files of that name. Every client then uses the one
  created first (earliest `createdTime`, then the smallest file id), never chosen by `modifiedTime`, which each
  device's clock sets. After creating a file, a client looks the name up again; when another file was created first,
  it deletes its own file and treats the write as a conflict. A client deletes another device's file of the name only
  when deleting the document.
- On a conflict, read the remote file. If its content is the same, there is no conflict. If the app merges the two
  edits, upload the merged content over the revision just read, timed at the later of the two edits. Otherwise the
  newer edit wins: if it is the remote one, take it and upload nothing; if not, upload again over the revision just
  read.
- **Conflict copies.** When newest edit wins, the losing edit is saved, in add mode, as a new document named
  `<name> (conflicted copy YYYY-MM-DD HH.MM.SS <hash>)`, with the losing edit's own time in UTC and that same edit
  time. `<hash>` is the first 8 lowercase hex digits of the SHA-256 of the losing content. The name depends only on
  the losing edit, so two devices that settle the same conflict write one copy, and two different losers in one
  second write two. When the name already exists with the same content, it is left alone; with other content, the
  copy uses all 64 hex digits instead. If the copy's file name would pass 235 characters, characters are dropped from
  the end of `<name>` until it fits. An app may turn copies off. Example: the losing edit `a` of `doc`, made at epoch
  ms 2000000, is saved as `doc (conflicted copy 1970-01-01 00.33.20 ca978112)`. `test/vectors/names.json` holds
  more under `copies`.

## README

On its first upload in a session, a client writes the app's README text as `README - DO NOT DELETE.txt` in its app
folder, using add mode. If a file of that name already exists, it is left untouched.

## Deletes

Each device picks a random device id once (keepwell's are 16 characters of base64url, and never hold `_vti_` in any
case, since the id names files and a folder), and appends its deletes to its own log, `tombstones/<deviceId>.jsonl`.
Because only that device writes the file, no two devices ever conflict on it. The log has one JSON object per line,
`{"name": <document name>, "deletedAt": <epoch ms>}`, separated by `\n`. A client ignores lines it cannot parse.

- **Deleting**: rewrite the device's own log with the new line added, dropping any earlier line for the same name
  and any line older than 90 days, then delete the document's file.
- **Known deletes**: a client keeps the newest delete it has read for each name, from every log, for 90 days. Lines
  older than 90 days are ignored even when a log still holds them.
- **Reading**: a client reads each log whose revision changed. A delete applies when no file of that name holds a
  later edit, compared in whole seconds as above, so a delete wins a tie. On every pull, a client deletes any file
  that is not newer than a known delete, however late it was uploaded, and never returns it as a document. It tells
  the app about each delete once, the first time it reads it.
- **Times the store reports**: in a sealed store a file's time is authenticated only when its body is opened, so the
  time in a listing is the store's word. A client does not take a file to be older than a known delete, and does not
  delete it, until it has opened the file and found the time it was sealed with no later than the delete. A file that
  opens to a time no later than a known delete is not returned as a document whatever time the listing gave it.
- **A failed pull changes nothing**: the known deletes, the log revisions and the file deletions are kept or made only
  after every read in the pull succeeded, so the next pull reports the same deletes.
- **Pushing**: a client that has no revision on record for the file, and knows a delete at least as recent as the edit,
  uploads nothing and reports the delete back. So does a client whose remembered file is missing when a log holds such
  a delete. A client that has read no logs yet may upload an older edit; the next pull on any device deletes it.
- A later edit beats a delete, and its push brings the document back. A device that was offline for more than 90 days
  can bring back a document deleted in that time.

## Streams

A stream is an append-only log that several devices add to, such as a browser's history or an Automerge document's
changes. No two devices ever write the same file, so a stream needs no revisions and no conflict rule. The vectors are
in `test/vectors/streams.json`.

- **Paths**: `streams/<stream>/<device>/<kind>/<hash>` inside the app folder. `<stream>` is the app's stream name,
  encoded as a document name is (1 to 128 characters). `<device>` is the writer's device id, the same one its delete
  log uses, in lowercase. `<kind>` is `incremental` for a change or `snapshot`, after automerge-repo's storage keys
  `[docId, "incremental", hash]` and `[docId, "snapshot", hash]`. Dropbox lists folder names in lowercase, so a
  client matches `streams/<stream>/` without case.
- **Names are content**: `<hash>` is 64 lowercase hex digits, SHA-256 of the chunk's content. A client writes a chunk
  only as a new file (a Dropbox `add`, a Drive create) and treats a name already taken as written, since it holds the
  same bytes. A reader checks the hash of every chunk it reads and refuses one that does not match.
- **Writing**: a device writes only under its own `<device>` folder. Where the provider limits commits (Dropbox), a
  client sends every chunk of one append in one batch commit (`upload_session/finish_batch_v2`, at most 1000 entries).
- **Snapshots**: a snapshot holds the content of a set of chunks, from any device, and is written before those chunks
  are deleted. A client deletes only the chunks it loaded into the snapshot, never one it has not read, so two devices
  snapshotting at once lose nothing. A reader therefore merges every snapshot and chunk it finds and must accept the
  same change twice. A chunk that is gone when read was replaced by a snapshot after the listing, so a reader that
  finds one missing lists the stream again before it counts the read as complete.
- **Encrypted streams**: with a 32-byte stream key, two subkeys come from HKDF-SHA-256 with an empty salt: info
  `keepwell stream v1 seal` (AES-256-GCM) and `keepwell stream v1 name` (HMAC-SHA-256). `<hash>` is then the HMAC of
  the content under the name key, so the folder shows no plain hash anyone could match against known content. The
  file holds `4B 57 53 02` ("KWS" and version 2), a random 12-byte nonce, then the AES-256-GCM ciphertext with its
  16-byte tag. The associated data is the UTF-8 of `<stream name>\n<kind>\n<device>`, the name unencoded and the
  device as its folder is named, so a chunk copied to another stream, kind or device folder does not open. A reader
  also opens version 1, which 0.2 wrote: `4B 57 53 01` with associated data `<stream name>\n<kind>`. After opening, a reader checks the HMAC against `<hash>`. Every chunk of one
  stream uses one key; the stream name and the chunk count and sizes stay visible, so a locked space names its stream
  by an opaque id.

### Automerge documents

An automerge-repo document is the stream `automerge:<documentId>`. Its chunks are automerge-repo's incremental saves
and snapshots, stored as the stream rules above say. Only keys of the form `[documentId, "incremental" | "snapshot",
hash]` reach the folder; every other repo key (its storage id, sync states) stays on the device.

- A device keeps every chunk it writes or reads in its own storage too, and the folder is where devices meet. A chunk
  that could not be uploaded waits and is uploaded first at the next save or pull.
- When the repo compacts, a device deletes a replaced chunk from the folder, its own or another device's, only after
  its new snapshot is in the folder. A replaced chunk that was never uploaded is never uploaded.
- A reader applies every chunk it has not seen; Automerge ignores changes it already holds, so order and overlap do
  not matter.
- Deleting a document on one device deletes that device's copy only. The folder keeps the document's chunks, since
  other devices may still build on them.

### Handoff

Handoff is two kinds of encrypted stream under one key: HKDF-SHA-256 of the account key, empty salt, info
`keepwell handoff v1`, used as the stream key above. `<name>` is 1 to 32 of `a-z`, `0-9` and `-`, chosen by the app.

- **States**: the stream `handoff:<name>`. A device writes its state as a snapshot in its own folder, then deletes its
  own older snapshots of the stream. A reader takes the newest chunk of each other device by listing time.
- **Sent items**: the stream `handoff:<name>:to:<device>`, `<device>` the target's id in lowercase. The sender writes
  an incremental chunk in its own folder; only the target reads the stream, and it deletes a chunk once it has handled
  it.
- **Content**: a 4-byte big-endian length, that many bytes of UTF-8 JSON `{"v":1,"at":<epoch ms>}` (or `v` 2 with
  attachments, below), then the app's bytes. A reader skips one whose header does not parse, and reports it to the app as unreadable. An `at` more than five minutes past the reader's clock counts
  as five minutes past it.
- **Attachments**: a state or item may carry up to 16 file versions stored with Files (see "Files"), so a device that
  lacks a file can read it. The header is then `{"v":2,"at":<epoch ms>,"att":[{"f","v","k","n"?,"s"?},...]}`, where
  `f` is the file id and `v` the version (32 lowercase hex digits each), `k` the 32-byte file key in unpadded
  base64url, `n` an optional label of at most 256 characters and `s` an optional size in bytes. The header sits
  inside the encrypted chunk, so the file key is never stored or sent in the clear; a holder of the account key
  already can reach it. A writer with no attachments writes the header `{"v":1,"at":...}` as before, so every
  reader reads it. A reader that knows only `v` 1 skips a `v` 2 chunk as unreadable; a `v` 2 whose `att` is absent,
  too long or holds a malformed entry is unreadable too. A reader opens an attachment with the file's key and
  version, and the file stays in the account's Files until the app removes it; handoff deletes none.
- **Expiry**: a reader leaves out a state or item whose `at` is older than its limit (7 days unless the app sets
  another), and any device may delete a chunk of either stream whose listing time is older than that limit.
- **Handled items**: before it deletes an item it has handled, the target notes it in its own storage
  (`<prefix>handoffhandled`), never in the folder, and its inbox leaves out every item it noted, so an item whose
  chunk is written back into the folder is not offered again. The note is the JSON
  `{"v":1,"names":{"<name>":{"<sender>/<hash>":<at>}}}`: `<sender>` the chunk's device folder, `<hash>` its name,
  which the chunk's HMAC binds, and `<at>` the item's `at` as written, before the five-minute clamp. A note is
  dropped once its `at` is older than the limit, when the item itself is left out anyway, and past 2048 notes per
  name the oldest are dropped first. A note whose `v` is higher is `update-needed` for the inbox and for marking items
  done, and is never overwritten; one that does not parse reads as empty. Signing out clears it with the rest of
  the device's state.
  What the notes do not hold against: after a sign-out and sign-in, a handled item the folder puts back is offered
  again until it runs out. Past 2048 handled items for one name within the limit, the oldest of them can be offered
  again if put back. An app that reads one name with two different limits lets the shorter one drop a note early,
  so a put-back item can be offered again under the longer one.

## Account key

One random 256-bit **account key** per account, shared by every app on it. Paired devices hold it; the folder never
does, except sealed. It is what later versions wrap locked spaces' keys with. The threat it answers is someone who can
read and write the folder: they must never learn the key, and must never get a device to accept a key of theirs.
Vectors, positive and negative, are in `test/vectors/account.json`.

All HKDF here is HKDF-SHA-256 with a 32-byte output and an empty salt unless one is named. Binary fields in JSON files
are base64url without padding. Every file carries `"format": 1`; a reader refuses another format.

### Where a device keeps the key

The host supplies the key store, keyed by key id so a device can hold two accounts' keys while merging them. The key
never goes into the `kv` that holds tokens and revisions, which is ordinary app storage.

| Platform | Store | What the app tells the user |
| --- | --- | --- |
| macOS, iOS | Keychain, `kSecAttrAccessibleWhenUnlockedThisDeviceOnly`, not synchronizable | "this device" |
| Android | an Android Keystore key that wraps the account key, usable only while the device is unlocked (`setUnlockedDeviceRequired`) | "this device" |
| Windows, Linux (Electron) | `safeStorage`; on both, other programs run by the same user can decrypt it | "this computer" |
| Web | IndexedDB holding the account key encrypted under a non-extractable AES-GCM `CryptoKey`, which is also kept in IndexedDB | "this browser"; clearing site data removes it and the browser must pair again |
| Capacitor | the iOS or Android row, through a native plugin, never the web row | "this device" |

The web row only keeps the raw key out of reach of script that runs later; anyone who can read the browser profile
can use it. An app that cannot accept that offers locked spaces only in its native builds.

A sign-out deletes the account key, an unfinished setup's keys and the device and signing keys of every device id the
`kv` records (`<prefix>deviceids`) from this store. `signOut({ keepKeys: true })` leaves the account key, an unfinished
setup's keys and the device's own keys, and with them the `kv` entries that say who the device is: its id, the public
halves of its keys, the keys it pinned and retired, a rotation in progress and its biometric unlock. It sets
`<prefix>kept`. The device then signs in again as the same listed device, with its role. It clears what belongs to the
sign-in: tokens, revisions, counters, floors, the membership it remembered and the owed reseal. A later sign-out with
no options deletes the kept keys.

What a device holds under one storage key belongs to one account: the one whose file names the held key (or, with
none held, the unfinished setup's key), retires it, or ends a rotation the device has under way. Pairing and recovery
into any other account first delete those keys and clear the entries above (`<prefix>held` last), and the device
enrolls with a new id. A move does the same under the target's storage key, sparing the keys the moving sync names:
it copies the moving sync's entries there before it writes the note in the old storage, and deletes the keys they
replaced only after that note is written. A move that does not happen, refused or failed before that point, puts the
replaced entries back and clears only the target's sign-in, so the target's storage key is as it was.
While `<prefix>kept` is set, `keyStatus` reads a folder of another account as on a new device (`unset` with no account
file, `unpaired` with another's), and setup on a folder with no account file does the same deletion first; setup on a
folder of another account is refused with `already-set-up`. So is any write under the device id there (the delete log,
stream chunks), with `not-paired`. `<prefix>kept` is cleared once the held key checks against
the account file (`paired`, `rotated`, or any use of the key), and from then a missing or foreign file reads `changed`.

### Files

- `keys/account.json`: `{format, keyId, vaultId, pin, retired, mac}`. `keyId` is the first 16 bytes, in lowercase hex, of
  HKDF over the key with info `keepwell account v1 id`, so it names the key without revealing it, and a device
  refuses any key whose id differs. `vaultId` and `pin` are the vault's, below. `retired` is reserved for rotation
  and is `[]` in version 1. The first device creates the file only if it is absent, in one write with its vault, so
  no account exists without one; a second device that finds it pairs instead.
- `mac` is HMAC-SHA-256 under HKDF(account key, info `keepwell account v1 mac`) over the fields `account`, `1`,
  keyId, vaultId, then `0` when `pin` is null or `1`, alg, memoryKiB, iterations, parallelism, salt, nonce and sealed
  when it is not, then the count of `retired` and each entry. A paired device checks it before using anything in the
  file, and a device that pairs or recovers checks it with the key it receives. A device remembers the key id it
  holds, so a missing file, a file naming another key, or a file whose MAC fails is reported as `changed`, never as
  `unset`, and setup is refused until the host deletes the held key.
- `keys/recovery.sealed`: `{format, keyId, vaultId, nonce, sealed}`, the account key then the vault key (64 bytes)
  under AES-256-GCM with the key HKDF(recovery code's 16 bytes, info `keepwell recovery v1`), a random 12-byte nonce,
  and associated data `keepwell recovery v1\n<keyId>\n<vaultId>`. A reader checks both keys' ids after opening. The recovery code is 16 random bytes written as 26 characters of Crockford base32
  in groups of four. 128 random bits need no slow KDF. Any paired device can write a new code; replacing the file
  stops the old one opening the current file, though not an old copy in the provider's history (below).
- `devices/<device>.json`: `{format, deviceId, name, pairedAt, mac, pub, keyMac, sig, sigMac, speaks, speaksMac}`, written by each device for itself
  when it sets up, recovers or pairs, and rewritten for every remaining device by a rotation. `<device>` is the device
  id streams use, in lowercase. `mac` is HMAC-SHA-256 under HKDF(account key, info `keepwell device v1 mac`) over the
  MAC fields `device`, `1`, deviceId, name and pairedAt. A reader drops an entry whose `deviceId` does not match its
  path and shows one without a valid `mac` as unconfirmed, since anyone who can write the folder can plant one. A
  folder holder can still put back an older signed entry, or delete one. `pub` and `keyMac` are the device key below;
  an entry written by version 0.1 has neither, and a reader ignores both when it does not know them. Deleting an
  entry revokes nothing; only a rotation does (see "Rotation").
- **Device key**: each device has its own X25519 key pair, so a rotation can reach it without the old account key.
  The private scalar (32 bytes, the JWK `d`) is kept in the key store under the id `device:<device>`, never in the
  folder; the public key is the entry's `pub`, raw and base64url. A device that pairs keeps the key pair its pairing
  request was made with, so the approving device has read its public key under the code's MAC. A device that sets
  up or recovers makes one, and a device that paired before this field existed makes one the first time it uses the
  account key and adds it to its own entry. `keyMac` is HMAC-SHA-256 under HKDF(account key, info
  `keepwell device v1 key`) over the MAC fields `device key`, `1`, deviceId and pub.
- **Statement**: `speaks` is what the device runs, as the JSON text of a statement (see "Versions"), at most 8192
  characters. `speaksMac` is HMAC-SHA-256 under HKDF(account key, info `keepwell device v1 speaks`) over the MAC
  fields `device speaks`, `1`, deviceId and that text exactly as stored. Neither is under `mac`, `keyMac` or
  `sigMac`, so a reader that does not know them ignores both and the entry checks as before. A reader takes the
  statement only from an entry whose `mac` checks and whose `speaksMac` checks; otherwise the device has stated
  nothing, as one on version 0.7 or earlier has. A device writes its statement when it sets up, recovers or pairs,
  and rewrites its own entry the first time it uses the account key after the text its build would write differs. A
  rotation carries each statement over under the new key. A folder holder can put back an older signed entry, so a
  statement can be made to read older than the device is, never newer.
- **Signing key**: each device also has an ECDSA P-256 key pair, so a statement can say which device made it. The
  private scalar (32 bytes, the JWK `d`) is kept in the key store under the id `sign:<device>`, never in the folder.
  The public key is the entry's `sig`: the uncompressed point (65 bytes: `0x04`, x, y), base64url. `sigMac` is
  HMAC-SHA-256 under HKDF(account key, info `keepwell device v1 sig`) over the MAC fields `device sig`, `1`,
  deviceId, pub and sig, so a signing key is read only beside the device key it was written with. A device makes its
  signing key the first time it uses the account key, adds it to its own entry, and never replaces it: when its key
  store cannot produce the key, signing fails and no other key is made, until the device takes a new device key (it
  pairs again, or sets up), when it makes a new signing key too. An entry
  written before this field existed has neither field, and a reader that does not know them ignores both. A
  **device signature** is ECDSA with SHA-256 over the 26 bytes `keepwell device v1 signed` and a line feed, then the
  data, written as r then s, 32 bytes each. P-256 is the one signature every web view and every phone's secure
  hardware offers. A signature is not unique: for a valid (r, s), (r, n - s) verifies too, so a signature is never an
  id or a replay key.
- **Pins**: a device remembers, in its own storage, the first `pub` it accepted for each device id, and never takes
  another from the folder for that id: someone who learns the account key later can sign an entry, but cannot move a
  pin. It pins the requester's key when it approves a pairing (the code vouches for it), every signed entry when it
  pairs, recovers or takes a rotated key, and any new signed entry it reads in the roster. Pairing again replaces a
  pin, since the code vouches for the new key. An entry whose `pub` differs from the pin is shown as unconfirmed.
  A signing key rides on that pin: a device remembers the first `sig` it read beside each pinned `pub`, checks
  signatures against that one whatever the entry says later, and no longer uses it once the pin for `pub` moves. A
  rotation signs again, under the new key, only the signing keys the rotating device had pinned before it began.
  The first `sig` a device reads is taken on trust: whoever holds the account key can write another device's `sig`
  before a given device first reads it, as when that device has just paired, and that device then checks against
  the wrong key. No code vouches for a signing key yet, so a device signature is not yet proof against a holder of
  the account key.

### Pairing

A new device gets the key from a paired one through the folder. A **pairing code** carries an 8-byte request id and a
16-byte one-time secret: 24 bytes as 39 characters of Crockford base32 in groups of four. The request id is the first
8 bytes of SHA-256 over the new device's raw X25519 public key. It goes from the new
device's screen to the paired device by QR code or by typing, never through the folder, so whoever holds the folder
never sees the secret. A reader of a code accepts any case, ignores spaces and dashes, reads I and L as 1 and O as 0,
and refuses a code whose padding bits are not zero.

The MAC key is HKDF(secret, info `keepwell pair v1 mac`), with HMAC-SHA-256 over the fields given. **MAC fields**,
here and for `keys/account.json`: each field's UTF-8 (a number in decimal) after its length as a 4-byte big-endian
integer, so no field's content, a device name with a newline for one, can move a boundary.

1. The new device makes an X25519 key pair and writes `pairing/<requestId>.req` (request id in lowercase hex):
   `{format, requestId, devicePub, deviceName, createdAt, mac}`, `format` 2, the MAC over `request`, requestId,
   devicePub, deviceName and createdAt. It shows the code and keeps the secret and private key in memory only.
   A device that seals its name writes `deviceName` as the text `Device` and adds `sealedName`, outside the MAC: the
   base64url of a random 12-byte nonce then AES-256-GCM of the name's UTF-8 under HKDF(secret, info `keepwell pair v1
   name`), with associated data the MAC fields `request name`, `1`, requestId, devicePub and createdAt. The folder
   then holds no name, and a reader that does not know `sealedName` still checks the MAC and shows `Device`.
2. The paired device reads the code, reads the request and checks its MAC before using anything in it, so a public
   key or name swapped in by whoever holds the folder is refused. It then hashes `devicePub` and refuses a request
   whose key does not give the code's request id: someone who glimpsed the code knows the secret and can sign a key
   of their own, but that key names another path. It refuses a request created more than 10 minutes
   from its own clock, and tells the user to update the new device when its request is `format` 1. It shows the
   name `sealedName` opens to, and the MAC's `deviceName` when there is none or it does not open, since a name is
   shown and never trusted. It writes
   `pairing/<requestId>.grant`: `{format, requestId, keyId, vaultId, ephemeral, sealed, mac}`, `format` 2. `sealed`
   is the account key then the vault key (64 bytes; 96 in `format` 3, below) sealed to `devicePub` with HPKE (see "HPKE" below) in base mode,
   info `keepwell pair v2`, associated data `keepwell pair v2\n<requestId>\n<keyId>\n<vaultId>`; `ephemeral` is
   HPKE's `enc`. The MAC is over `grant`, `2`, requestId, keyId, vaultId, ephemeral and sealed. Only a device with the
   vault unlocked approves, so the new device never needs the PIN. In an account with a membership the grant is
   `format` 3 instead and carries one more member, `members` (see "Membership", Pairing into a membership); its MAC
   is over `grant`, `3`, requestId, keyId, vaultId, ephemeral, sealed and members, and `sealed` holds 96 bytes: the
   two keys, then a 32-byte random **joined key**. A new device reads either format.
3. The new device checks the grant's MAC before anything else, then its request id, then opens it, then checks that
   each key's id matches the grant and `keys/account.json`. Only then does it store the account key, hold the vault
   key unlocked in memory, delete both pairing files and write its roster entry. A grant that fails is left alone, since it may be a forgery beside a real grant still
   to come. After 10 minutes the new device deletes its request and starts again.

The secret is what makes a grant trustworthy: whoever holds the folder can seal a key of their own to the public
key in the request, but cannot make the MAC. A grant is bound to its request id, in the MAC and in the associated
data, so one grant cannot be copied onto another request. The secret does not go into HPKE: its PSK mode needs a key
of at least 32 bytes, and the code carries 16.

#### Invites

An **invite** is pairing the other way round, for a new device that is not signed in yet: the paired device shows
one code, and the new device does the rest. An **invite code** is a 10-character join code from the account server
(`POST /v1/linked/code`, see "Linked devices") followed by a 16-byte secret as 26 characters of Crockford base32: 36
characters in groups of four. It is read as a pairing code is. The **slot** is the first 8 bytes of
HKDF(secret, info `keepwell invite v1 slot`), in lowercase hex.

1. The paired device, holding the account key with the vault unlocked, gets a join code, makes the secret, and shows
   the invite code. It keeps the secret in memory only, for 10 minutes.
2. The new device signs in with the join code (`POST /v1/linked/join`), makes an X25519 key pair and writes
   `pairing/invite-<slot>.req`: a request exactly as in step 1 of "Pairing", its MAC keyed by the invite's secret.
3. The paired device reads that file, checks the MAC first, checks that `devicePub` gives the request's `requestId`
   and that it was created within 10 minutes, then writes `pairing/invite-<slot>.grant` exactly as in step 2. A
   request that fails is left alone and the invite stays open, since it may be a forgery beside the real one.
4. The new device checks and opens the grant as in step 3, then deletes both files.

The account server sees the join code but never the secret, and the slot does not reveal the join code. Whoever
holds the folder cannot make the MAC; someone who glimpsed the code must also win the one-use join before the new
device does, and the user then sees the new device fail to join.

#### HPKE

Wherever this spec seals to an X25519 public key it uses HPKE (RFC 9180) with DHKEM(X25519, HKDF-SHA256), HKDF-SHA256
and AES-256-GCM (KEM `0x0020`, KDF `0x0001`, AEAD `0x0002`), single-shot: one message per context. Base mode seals to
a key; auth mode also proves which static key sent it, the recipient naming the sender's public key it expects.
`enc` is 32 bytes. Pairing grants use base mode; rotation handovers and home computer requests use auth mode.

## Vault key

One random 256-bit **vault key** per account opens every locked space's content. A paired device holds the account
key in its key store, but holds the vault key only in memory, while the vault is unlocked: setting up, recovering, or
pairing, entering the PIN, or a biometric match on this device unlocks it, and `lockVault` or a restart locks it. So someone who copies a paired device's files
gets the account key (names and numbers) and still has to guess the PIN for content. Vectors are in
`test/vectors/vault.json`.

- The vault's fields live in `keys/account.json`. `vaultId` is the first 16 bytes, in lowercase hex, of HKDF over the
  vault key with info `keepwell vault v1 id`. `pin` is `null` or the vault key's PIN wrap.
- **PIN wrap**: `{kdf, nonce, sealed}`. The vault key under AES-256-GCM with the key HKDF(Argon2id(PIN), salt = the
  account key, info `keepwell vault v1 pin`), a random nonce, and associated data
  `keepwell vault v1 pin\n<keyId>\n<vaultId>`. The PIN is UTF-8 after NFC normalization. Mixing in the account key
  means the folder alone gives nothing to guess a PIN against. A wrong PIN shows as a wrap that does not open; no
  PIN hash is stored. A reader checks the opened key's id against `vaultId`.
- **Argon2id**: `kdf` is `{alg: "argon2id", memoryKiB, iterations, parallelism, salt}`, with a 16-byte random salt.
  The default is 64 MiB, 3 passes and 1 lane. A reader refuses memory outside 19456 to 262144 KiB, passes outside 2
  to 10 and lanes outside 1 to 4, so a hostile file can neither stall a device nor downgrade a PIN's cost. The
  default is still to be measured in the oldest supported iPhone's WebView.
- **One PIN per account.** Changing the PIN rewrites only `pin`; removing it leaves the recovery code, and later a
  device's own unlock, as the ways in. An old copy of `keys/account.json` still opens with the old PIN, but only
  together with a paired device's account key, and whoever has that can already guess the current PIN offline. A
  PIN change therefore stops someone who learns the old PIN later, not someone who already copied a device's files.
- **The recovery code** seals the vault key beside the account key, so losing every device loses no locked content.
  Replacing the code needs the vault unlocked.

### Biometric unlock

A device can also keep the vault key sealed by a hardware-bound key that only a biometric match can use, so a
fingerprint or face unlocks the vault after a restart without the PIN. The seal never leaves the device: it is stored
in the device's `kv` under `<prefix>biometric` as `{format, vaultId, sealed}`, and an entry whose `vaultId` is
not the account's opens nothing. The host makes the hardware key and passes it as `SyncBiometricKey`; keepwell gives
it only the 32-byte vault key. When the platform drops the key (a new enrollment, cleared site data), the app makes a
new one once the vault is open again by the PIN, the recovery code, or pairing from another device.

The policy is biometric only: no fallback to the device passcode, which someone who watched it typed could use.

| Platform | Hardware key | Biometric-only setting | Notes |
| --- | --- | --- | --- |
| iOS, macOS | Secure Enclave P-256 key, sealing with ECIES (`SecKeyCreateEncryptedData`) | `SecAccessControl` with `.biometryCurrentSet` and `kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly` | A new face or finger invalidates the key |
| Android | Android Keystore AES-GCM key, StrongBox where present, used through `BiometricPrompt` with a `CryptoObject` | `setUserAuthenticationRequired(true)`, `setUserAuthenticationParameters(0, AUTH_BIOMETRIC_STRONG)`, `setInvalidatedByBiometricEnrollment(true)` | A new enrollment invalidates the key |
| Web | a passkey with the WebAuthn PRF extension and `userVerification: "required"`, through `prfBiometricKey` | none: the browser or the passkey provider may accept the device PIN | Where PRF is missing, the web build offers the PIN only |
| Windows (Electron) | Windows Hello key through a native module | none: Hello always allows its own PIN | The app says so where it offers Hello |
| Capacitor | the iOS or Android row, through a native plugin | as that row | |

`prfBiometricKey` seals as a 12-byte random nonce then AES-256-GCM under HKDF(PRF output, info
`keepwell biometric v1 prf`). The same passkey and PRF salt must give the same output on every call; the app fixes
the salt per device. This passkey belongs to the app's own site, so it never locks the recovery copy (see "Why no passkey
lock"). Background on the native settings:
[OWASP MASTG iOS](https://mas.owasp.org/MASTG/tests/ios/MASVS-AUTH/MASTG-TEST-0270/),
[OWASP MASTG Android](https://mas.owasp.org/MASTG/knowledge/android/MASVS-AUTH/MASTG-KNOW-0001/).

## Locked spaces

A locked space is one document whose content opens only with the vault key, on a device that holds the account key.
Its name and the app's readable numbers open on any paired device without the vault; the folder shows only the numbers. The
document is pushed and pulled like any other, so conflicts, conflict copies and deletes work unchanged, and a
conflict copy is the same encrypted bytes. The app names the document by something that does not reveal the space,
such as its id. Vectors, with negative cases, are in `test/vectors/locked.json`.

### Keys

- **Space secret**: 32 random bytes per space, wrapped under HKDF(account key, info `keepwell locked v1 space`) with
  associated data `keepwell locked v1 space\n<spaceId>`. Any paired device opens it, and moving a space to another
  account (an account merge) rewraps this and the content key.
- **Content key**: 32 random bytes per space, wrapped under HKDF(vault key, salt = the space secret, info
  `keepwell locked v1 content`) with associated data `keepwell locked v1 content\n<spaceId>\n<vaultId>`. Mixing in
  the space secret means the vault key alone, without the account key, opens no content.
- **Name key**: HKDF(space secret, info `keepwell locked v1 name`). **Stream key**: HKDF(space secret, info
  `keepwell locked v1 stream`), the `key` for the space's streams.

### File

`4B 57 4C 01` ("KWL" and version 1), the header's length as a 4-byte big-endian integer, the header as UTF-8 JSON,
then the body's AES-256-GCM ciphertext and tag.

- `manifest`: a JSON string, `{format, spaceId, version, card}`, kept as a string so its exact bytes can be bound.
  `card` holds only numbers the app chooses to leave readable (for example a panel count, a size and the last edit
  time). `version` goes up by one on every save.
- `keyId`, `vaultId`: the account key's and the vault key's ids. `space`, `content`: the two wraps above, each
  `{nonce, sealed}`.
- `name`: the space's name under the name key, `{nonce, sealed}`. Before sealing, the name's UTF-8 gets a `80` byte and
  then zeros up to a multiple of 32 bytes, so the folder cannot read its length; a reader strips them and refuses
  anything else. `body`: `{nonce}` for the body under the content key.
- The name's associated data is the MAC fields `keepwell locked v1 name`, format, the manifest string, keyId,
  vaultId, and the nonce and sealed of `space` then of `content`: every header field but the name and body. A paired
  device opens the name before anything else, so any edit to the header fails there as unreadable, before the vault
  is asked for.
- The body is padded like the name, with a `80` byte and zeros up to a multiple of 4096 bytes, so a small edit does
  not show in the file's size. The manifest string's UTF-8 is its associated data.
- When `keyId` is not this device's key id, a reader still tries the space wrap: if it opens, the file was altered
  (unreadable); if not, it belongs to another account (not paired). When `keyId` is a retired key's id and the reader
  holds that key (see "Rotation"), it opens the space with the retired account and vault keys instead, and refuses to
  save it until it is re-keyed: a new space secret and content key, wrapped under the current keys.
- A reader refuses another format and a card holding anything but numbers.

### Rules for apps

- **Rollback**: a folder holder can put back an older file whole. A device remembers the highest `version` it has seen
  for each space and warns when a file goes below it.
- **The locked boundary**: everything derived from a locked space (history lines, sessions, screenshots, search
  entries) is either not synced or written to a stream under the space's stream key. Paired devices can read those
  without the vault, as they can the name.
- **Wrong PINs**: the app waits longer after each wrong PIN (1 s, 2 s, 4 s and so on) instead of wiping anything, and
  says that the PIN stops someone holding an unlocked device for a moment, not someone with its files. Argon2id runs
  off the main thread.
- **The expected space**: a folder holder can put one space's file under another's document name. The app checks that
  the `spaceId` it reads is the one it expected for that document.
- **Two devices saving at once** leave one file and one conflict copy, both locked; the app shows the copy.

## Rotation

Removing a lost or sold device means replacing the account key, because the device keeps the key it holds. A
rotation makes a new account key and a new vault key, gives them to every other device on the roster without the old
key, and retires the old ones. Vectors are in `test/vectors/rotation.json`.

### What it promises

A revoked device keeps everything it already downloaded and every key it held, so it can still read whatever stays
under a retired key: old copies, the provider's version history, locked spaces not saved since, and old stream
chunks. Once the rotation commits, on every device that took the new key:

- the revoked device cannot read anything sealed under the new keys, since no handover is sealed to a key that was not
  pinned before the rotation began;
- nothing it writes under a retired key afterwards is carried over or accepted: no document, no locked space, and no
  key change of its own.

The exceptions, which only a server ordering writes could close:

- **A device offline during the rotation** still trusts the revoked device until it takes the new key. If the
  revoked device writes a rotation of its own before it comes back, and either deletes the real handover to that
  device or the device missed a later rotation too (whose cleanup already removed the handover that revoked the
  sender), the device takes the revoked device's key. It refuses that key when it can see any handover to it that revokes the
  sender, and every device that took the real key refuses the forged account file.
- **A planted roster entry already pinned.** A pin is made the first time a device reads an entry (see "Pins"). An
  entry the lost device signed with a key of its own before the rotation, and which this device read on an earlier
  call, is indistinguishable from a real device and is reached. The devices list shows it; the user removes every
  device they do not recognise in the same rotation.
- **Writes during the rotation.** Staging copies each Tiamat file once. A write under the old key after that copy
  and before the commit may be the revoked device's, so it is not carried over and is lost.
- **Deletion and rollback.** Whoever can write the folder can delete it or put back an older account file. A device
  that holds a key refuses an account file that does not retire that key, and fails closed when the file is missing
  or unreadable, but the data is the provider's to keep. A device also keeps every key id it has seen retired, by a
  file it checked or by one naming another key that lists the key it holds, and refuses an account file naming one
  of them as `rolled-back` (status `rotated` when it is the key the device holds). Pairing or recovering clears
  the id it takes.

So the provider sign-in must go too. On Tiamat Drive, an app that removes a device also revokes that device's
sign-in at the account server (`POST /api/devices/revoke`, which ends its OAuth refresh chain): the server then
refuses every read and write from it, which closes the exceptions above. On a drive provider (Dropbox, Google Drive,
OneDrive), documents are plain files that the account key never covered: whoever is still signed in to the drive
reads and writes them, so the user also signs the device out of the drive. keepwell can do neither itself.

### What is under the account key, and what rotation does with it

| What | Under | On rotation |
| --- | --- | --- |
| `keys/account.json` MAC | account key | rewritten under the new key, the old id added to `retired` |
| `keys/recovery.sealed` | recovery code | replaced, with a new code: no device keeps the old code, and the old one may be known to the revoked device |
| PIN wrap | PIN and account key | made again from the PIN the user enters, or removed when they do not (step 1 below) |
| `devices/` MACs | account key | rewritten for every remaining device; the revoked entries are deleted |
| Tiamat Drive names and bodies | account key | every file sealed again under the new key (see "Tiamat Drive") |
| `keys/files-key.json` | account key | a new Files key under the new account key; the list sealed again under it (see "Files list") |
| `files-list/<id>` | Files key | sealed again under the new Files key, in place; never moved or removed by the rotation itself |
| locked space wraps, names, bodies | account and vault keys | kept under the retired keys; re-keyed by the app on its next save (see "Locked spaces") |
| locked space streams | the space secret | kept; the app writes new chunks under the re-keyed space's stream key |
| handoff streams | account key | kept, unreadable under the new key, and expire in 7 days |
| `share-keys/pins.json`, `share-keys/collections.json` | account key | sealed again under the new key by the device that rotates, with the counter one higher ("Pinned sharing keys", "Pinned collections") |
| keys an app derives from the account key | account key | the app's: old data opens with the retired keys |

### Files

- `keys/retired/<keyId>.json`, for the current key id: `{format, keyId, vaultId, retired, accounts, vaults, files}`.
  `retired` is the retired key ids it holds, oldest first: the account file's list, less any whose key a device that
  rotated could not open. `accounts` is `{nonce, sealed}`: the retired account keys, 32 bytes each in
  the order of `retired`, under AES-256-GCM with the key HKDF(account key, info `keepwell retired v1 accounts`) and
  associated data the MAC fields `retired accounts`, keyId, then each retired id. `vaults` is the retired vault keys
  in the same order under HKDF(vault key, salt = the account key, info `keepwell retired v1 vaults`), associated data
  the MAC fields `retired vaults`, keyId, vaultId, then each retired id. A reader checks each account key's id against
  `retired`. Every paired device opens the account keys; only one with the vault open opens the vault keys. `files`
  is `{nonce, sealed}`: the SHA-256 of every locked space file in the folder at the rotation (any document starting
  `4B 57 4C 01`), 32 bytes each, under HKDF(account key, info `keepwell retired v1 files`), associated data the MAC
  fields `retired files`, keyId. A reader opens a locked space under a retired key only when its file's hash is
  listed, because the revoked device still holds that key and could seal a new space under it.
- `keys/handover/<keyId>/<device>.json`: the new keys for one remaining device, `{format, deviceId, from, revoked,
  unreached, keyId, vaultId, ephemeral, sealed}`, `format` 2. `from` is the rotating device's id, `revoked` the ids it
  removed, and `unreached` the roster ids it could not seal to. `sealed` is HPKE (see "HPKE") in auth mode, from the
  sender's device key to the device's, info `keepwell handover v2`, and `ephemeral` its `enc`. Its associated data is
  the MAC fields `handover`, `2`, deviceId, from, keyId, vaultId, ephemeral, the count of `revoked` and each id, then
  the count of `unreached` and each id, and it seals the new account key (32 bytes) then the **vault box**: a 12-byte nonce and the
  new vault key under HKDF(old vault key, salt = the new account key, info `keepwell handover v1 vault`), associated
  data the MAC fields `handover vault`, keyId, vaultId. Only the device's private key and the sender's key open it,
  so the receiver knows the pinned sender made it; and the vault box opens only with the old vault key, so whoever
  copies a device's key store still needs the PIN for content, as before. The receiver drops its pins for the
  `revoked` ids, so a key change a revoked device makes later, signed with its own device key, is refused, and moves
  every pin fixed under the key it held, but the `unreached` ones, to the new key id (see "Pins").

### Rotating

The rotating device needs the vault open. Its state lives in its own storage, `<prefix>rotation`, until it is done;
the new vault key and the old one wait there sealed under the new account key, which waits in the key store.

1. **Prepare**: make the new account key and vault key, store the new account key in the key store, and remember the
   account file's revision. When the account has a PIN, the user enters it to wrap the new vault key; without it the
   PIN is removed.
2. **Stage**, all under paths named by the new key id, which no reader looks at yet, in this order: on Tiamat
   Drive, every sealed file but `devices/` copied under the new key, with its path and edit time; the retired file,
   listing the locked space files the folder holds now; then a handover for every remaining device whose entry is
   signed and carries the `pub` this device had pinned for its id before step 1. Files are read before any handover
   appears, so the revoked device cannot answer the first sign of a rotation with a file the retired key then trusts.
   An entry with no `pub`, or one first seen or changed since, is `unreached`. The device remembers each entry it
   sealed to, and its own. Staging can be repeated.
3. **Commit**: write `keys/account.json` with the new ids, the new PIN wrap or `null`, and the old key id added to
   `retired`, conditional on the revision from step 1. This one write is the rotation.
4. **Finish**: sign under the new key only the entries remembered in step 2, as they were read then, and delete the
   revoked ones; any other entry stays unsigned under the new key. On Tiamat Drive nothing under the old key is
   copied again; each old document file is replaced by the single byte `02`, so a reader still on the old key reads
   it as `unreadable` rather than as an empty account, and every other old file is deleted. Drop the pins of the
   revoked devices. Delete every `keys/handover/` and
   `keys/retired/` path not named by the new key id. Write a new recovery file; its code is shown once. Forget the
   old key.

**Crashes**: the next rotation call on that device finds its stored state and reads the account file. Still the old
key at the remembered revision: stage again and commit. The new key: finish. Anything else: abandon. **Two
rotations at once**: the second commit fails its condition; that device deletes what it staged, forgets its new key
and reports `conflict`, and the user tries again from the rotated account. Staged paths are named by each new key id,
so two rotations never overwrite each other's.

### Pins

Each device keeps, in its own storage (`<prefix>pins`), the device key it trusts for each roster id and the account
key id it last confirmed that pin under. It records them on every account call and, on Tiamat Drive, at least
every ten minutes of syncing, as well as at setup, pairing and approval, so a pin is made before any loss it guards
against. Reading the roster lists `devices/` each time but reads an entry again only when its revision or edit time
changed, since a provider may number a recreated file's revisions from the start again.

- An entry signed under the current key whose `pub` matches the pin confirms the pin under the current key id.
- An id's first signed `pub` is pinned unless that `pub` is already pinned to another id or carried by two entries.
- A later `pub` for a pinned id moves the pin only when this device approved a pairing for that `pub` in the last ten
  minutes, or when the pin was last confirmed under a retired key. The second is how a device that a rotation left
  unreached, and that pairs again, is confirmed on devices that did not approve it.
- While a `pub` this device approved in the last ten minutes is on no entry yet, no first sight or move is made except
  to an approved `pub`: in that gap the device approved is pairing, and a stolen device could otherwise sign another
  key into its entry.
- Removing an entry, or revoking it, drops its pin. A device that recovers on the same install keeps its device key.
- A pin is confirmed under a new key the moment the device takes it, when it was confirmed under the key the device
  held. A device taking a handover confirms each such pin except the handover's `unreached` ids; the rotating device
  does the same with the ids it found unreached. A pin already open stays open: its device may have paired again
  since. A device whose held key is not the last id in `retired` skipped a rotation and never saw that rotation's
  `unreached` list, so it confirms no pin on taking the key. Neither does a device that takes the key by pairing or
  recovery. In each case the roster read that the same call makes under the new key confirms each pin its entry still
  carries and moves the rest, as first sight would.

What moving a pin still open from a retired key trusts: the entry that moves it is signed under the current key, which
a device revoked with the retired key never received, and any device that holds the current key could equally add an
entry under a new id, which first sight would pin. So the move trusts nothing first sight does not. Only an id the
rotation declared unreached stays open, so a device stolen later, holding the current key, can take the place of a
device left unreached until that device pairs again, and of no other. The `unreached` list is in the handover's
associated data, so neither the folder nor a revoked device can widen it. The app can flag an unreached device in
its devices list until it pairs again.

### Taking the new key

A device whose held key id is not the account's first checks that the account file lists its held key id in
`retired`; a file that does not is a rollback or a fork, and the device refuses it. It then reads
`keys/handover/<keyId>/<own id>.json` and takes the keys only if `from` is pinned and that pin is fixed under the key
this device holds (an open pin may be a device revoked under a key this device moved past by pairing or recovery, so
it never sends a key), the box opens with that pin and its
own private key, the key's id is the account's, the account file's MAC checks under it, the vault box, when it opens,
gives the account's vault id, and no other handover to this device that opens under a pinned sender lists `from` in
its `revoked`. It then stores the new key, keeps the vault open if it was open under the old key and the handover's vault box opens for it (otherwise, as for
a device that missed a whole rotation, the PIN opens it, or without a PIN the recovery code or pairing again), pins the new roster, deletes its handover and forgets the old key. A device on Tiamat Drive checks the
account file at the start of every call, so it takes the new key before it writes, and fails closed, never falling
back to the key it holds, when the file is missing or cannot be read.

A device that finds no handover it can open reports `rotated` when its held key id is in `retired` and `changed`
otherwise, and pairs again: it was revoked, its entry had no `pub` (a version 0.1 device), or its pin did not match.

### Rules for apps

- **Revoke the sign-in too.** On Tiamat Drive, call `POST /api/devices/revoke` for the device's sign-in in the
  same flow; on a drive provider, tell the user to sign the device out of the drive. Without it the exceptions in
  "What it promises" stay open.
- **Say what it does.** "Removing this device stops it reading anything new and its changes are ignored. It keeps
  what it already has." On a drive provider, add that the device stays signed in to the drive until the user signs
  it out there.
- **Show the roster first.** The new key goes to every other device pinned on this one, so the user removes any device
  they do not recognize in the same rotation. Show `unreached` devices after: they pair again.
- **Show the new recovery code**, and lock it in the recovery copy when that is on.
- **Re-key locked spaces.** A space read under a retired key opens with `retired` keys and is re-keyed before its
  next save: a new space secret and content key under the current keys, and a new stream key, so the app writes its
  streams under the new one from then on.
- **Biometric unlock** belongs to the old vault; offer to turn it on again.
- **A device acting first.** A revoked device that still runs the app, with the vault open or a guessed PIN, can
  rotate too, and revoke the others. Whichever commits first wins. A device that finds itself `rotated` tells the user
  plainly that another device removed it.

### Older clients

Version 0.1 knows none of this and fails closed: a paired 0.1 device reads `keys/account.json` naming a key it does
not hold, so its status is `changed` and every account call rejects with `not-paired`; a locked space under the new
key reads as another account's (`not-paired`); on Tiamat Drive its pull reads the `02` markers as `unreadable`. It
pairs again to continue, and then cannot follow a later rotation, since it has no device key. Plain documents on a
drive provider are unaffected.

Version 0.4 cannot pair with 0.5, which changed pairing to HPKE: each refuses the other's request, and an older
device can still come in with the recovery code. On Tiamat Drive a 0.4 client's pull rejects with `unreadable`
at the upgrade mark once a 0.5 client has listed the account, and 0.5 moves every file a 0.4 client wrote. A 0.4
device cannot open a 0.5 rotation's handover, so after a rotation it pairs again, as a device that missed one does. A
home computer and its devices upgrade together.

Version 0.2 reads neither a byte `3` sealed body nor a version 2 stream envelope: on Tiamat Drive its pull
rejects with `unreadable` once a newer client has written, and on any provider its encrypted streams (handoff,
locked space streams) report the newer chunks as `unreadable`. Every device on an account moves to the newer version
together. Plain documents and plain streams on a drive provider are unaffected.

Version 0.7 and earlier have no `update-needed`: a newer format reads to them as `unreadable`, `wrong-code` or
`not-paired`, and a home computer on one answers an unknown request with `http`. From 0.8 a device says what it
reads ("Versions"), so a later release can wait for the devices that are behind, and tells the user to update in
place of those errors. A 0.5 or 0.6 home computer does not answer `kwh3`, which is all a 0.7 or later device sends,
so that device reports the computer as unreachable until the computer updates; a 0.5 or 0.6 device still reaches a
later home computer, which answers `kwh2`.

## The folder remembers

The folder includes its provider's version history and trash. Dropbox keeps every old version and deleted file for
30 days on free plans and 180 on paid ones, and Drive's trash holds a deleted file for 30 days; the user can restore
either. So replacing `keys/recovery.sealed` does not retire the old recovery code: the old file is one restore away,
and the old code opens it. Only rotating the account key retires a recovery code for good: the old file then holds a
retired key, which no device accepts as the account's. Likewise a PIN change
protects what is saved after it; an old copy of `keys/account.json` still opens with the old PIN, together with a
paired device's account key. An app that shows a new recovery code says the old one keeps working on old copies
until the key is rotated.

## Path lengths

OneDrive and SharePoint refuse a path over 400 characters, counted from the drive's own web path (a library's
`/sites/<site>/<library>`) down to the file name. The limits above are set so every path fits:

| part | at most |
| --- | --- |
| the account folder's path, the drive's web path included | 100 |
| `/<app>/` | 65 |
| a document's file name | 235 |
| `streams/<stream>/<device>/<kind>/<hash>`, with a 128-character stream and a 16-character device | 230 |

A OneDrive client refuses an account folder whose path passes 100 characters before it writes anything.

## OneDrive

Through Microsoft Graph, with the same layout as Dropbox.

- **Account folder**: the app folder Graph calls `approot` (permission `Files.ReadWrite.AppFolder`), or a folder in a
  SharePoint document library shared by everyone who syncs it, for example a store's. For a library, the permission is
  `Sites.Selected`: an admin grants the app access to that one site, and nothing else in the tenant.
- **Revisions** are the item's `eTag`. A write sends `If-Match: <eTag>` and the service refuses it with 412 when the
  file changed; a create sends `@microsoft.graph.conflictBehavior: fail` and is refused with 409 when the name exists.
- **Edit time** is `fileSystemInfo.lastModifiedDateTime`, written with the file.
- **Stream chunks** are created up to 20 at a time in one `$batch`, each with `conflictBehavior=fail`; a 409 means
  the chunk is already there.
- **`%` in names**: some tenants still refuse `#` and `%`. Before its first write, a client creates and deletes a file
  whose name holds `%`, and if that is refused it stops with a message naming the admin setting.

## Tiamat Drive

The Tiamat account server keeps an account's files for it, without being able to read them. The vectors are in
`test/vectors/sealed.json`. The layout above is
unchanged: every path is the same as on a drive provider, app folder included. What changes is what the store is
given.

- **Clear files.** `keys/account.json`, `keys/recovery.sealed`, `keys/retired/<keyId>.json`,
  `keys/handover/<keyId>/<device>.json`, `pairing/<requestId>.req` and `.grant`, and `pairing/invite-<slot>.req` and
  `.grant` (slot in lowercase hex) are stored under their own names,
  unchanged, because a device reads them before it holds the current account key. They are already safe in the open.
- **Sealed files.** Every other file, documents, tombstones, streams and `devices/` included, is stored under a sealed
  name with a sealed body, under keys from HKDF-SHA-256 over the account key with an empty salt:
  - **Name**: the path's UTF-8, then `0x80`, then zero bytes up to a multiple of 32. The sealed name is the
    base64url (no padding) of AES-256-GCM-SIV (RFC 8452) of the padded path under HKDF(info `keepwell sealed v2
    name`), with a zero 12-byte nonce and associated data the MAC fields `name`, `2`. Equal paths give equal names,
    so a client finds a file without listing. A name that does not open under the key is skipped.
  - **0.4 names**: version 0.4 named a file by an IV, the first 12 bytes of HMAC-SHA-256 under HKDF(info
    `keepwell sealed v1 name iv`) over the padded path, then AES-256-GCM of the padded path under HKDF(info
    `keepwell sealed v1 name`) with that IV and associated data the MAC fields `name`, `1`. Decoded, such a name is
    28 more than a multiple of 32 bytes long and a current one 16 more, so a reader tells them apart by length. A
    client that lists a 0.4 name moves the file to its current name: the body is bound to the path and not the name,
    so its bytes and edit time move unchanged, written create-only, then the 0.4 name is deleted. When the current
    name is already taken, the copy with the later edit time stays and a tie keeps the current one. Until a listing
    has found no 0.4 names, a read that finds nothing under the current name looks under the 0.4 one, and a delete
    deletes both.
  - **Upgrade mark**: in each app folder a client keeps one file under the 0.4 name of `<app>/UPGRADE KEEPWELL`,
    whose body is the byte `2`, written when a listing does not find it. A 0.4 client reads it as a document that
    does not open and fails closed with `unreadable`, rather than reading the moved account as empty. No document name
    encodes to it, since spaces always encode, and a current client never reports it. The same name under the
    current name format is reserved for the next one: a client that lists `<app>/UPGRADE KEEPWELL` under a current
    name, in any app folder, stops with `update-needed` and writes nothing.
  - **Body**: byte `3`, the counter as an 8-byte big-endian unsigned integer, a random 12-byte nonce, then
    AES-256-GCM of the file's bytes under HKDF(info `keepwell sealed v1 body`) with associated data the MAC fields
    `body`, `3`, the path, the edit time in whole epoch ms, and the counter in decimal. A body that does not open is
    `unreadable`: the store moved it to another name, changed its time or changed its counter. Byte `1` is the body
    0.2 wrote: the same without the counter, with associated data the MAC fields `body`, `1`, the path and the edit
    time. A reader opens both; byte `2` is the marker a rotation leaves (see "Rotation").
  - **Counter**: a client keeps, per path, the highest counter it has read or written, kept with its sign-in and
    cleared at sign-out. A write's counter is the larger of one more than that and the writer's clock in epoch ms.
    A read whose counter is lower, or a byte `1` body once a counter is known for the path, is `rolled-back` and
    is not used, unless the known counter is more than 90 days older than the reader's clock (delete logs keep 90
    days, so the document may have been deleted and made again unseen). Stream chunk paths,
    `[<app>/]streams/<stream>/<device>/<kind>/<hash>`, are written with counter 0 and not checked, since a chunk's
    name is its content. A client forgets a path's counter when it deletes the document or learns of a delete of it,
    so a document made again by a device with a slower clock reads as new.
- The store sees the account, how many files there are, their sizes, and when they change. It cannot read any name or
  any content, and no name says which app wrote it, but the sign-in names the app, so the server knows which app
  wrote each file. A sealed name is the same for one path for as long as the key lasts, so it sees how often one
  document changes. The clear files above, and the device names of a locked account's membership, are open to it.
  DESIGN.md "What the servers can see" lists all of it, for the store and the rest of the account server. It can
  still withhold a file, or hand back an older version of one to a device that never read the newer one; a device
  that did refuses it.
- A client lists the whole account and keeps the names that open into its own app folder.

### Server API

One origin, `https://account.trytiamat.com` by default; the domain is configuration, never code.

- **Sign-in**: OAuth 2 authorization code with PKCE (S256), at `GET /oauth/authorize` and `POST /oauth/token`
  (form-encoded, CORS allowed), scope `store`, one public client id per app with exact redirect URIs. Access tokens
  last an hour; refresh tokens rotate on every use, expire after 90 days unused, and a reused one revokes its chain.
  Bearer tokens; 401 when refused.
- **Identity**, where the server is set up for it: the scopes `openid` and `email` may be asked for beside `store`,
  with a `nonce` on the authorize request. The token response then adds `id_token`, an RS256 JWT with `iss` the
  server's origin, `aud` the client id, `sub` the account's id (the same for every app), `iat`, `exp` an hour on, and
  from the code exchange only, `nonce`. With `email`, and for an account that has an email, it carries `email` and
  `email_verified`. A refresh answers a new token with no nonce. The public keys are a JWK set at
  `GET /.well-known/jwks.json`, each with its `kid`. A server not set up for it answers the authorize request with
  `invalid_scope`.
- `GET /v1/store?cursor=<c>`: `{"objects":[{"name","rev","size","modifiedAt"}],"cursor"?}`, up to 1000 a page,
  `cursor` absent on the last page.
- `GET /v1/store/o/<name>`: the bytes, with `ETag: "<rev>"` and `X-Modified-At: <ms>`; 404 when missing.
- `PUT /v1/store/o/<name>`: the bytes, with `X-Modified-At` and either `If-Match: "<rev>"` or `If-None-Match: *`;
  `{"rev"}`, or 412 when the precondition fails. `rev` changes on every write.
- `DELETE /v1/store/o/<name>`: 204, or 404 when already gone. No precondition.
- `POST /v1/store/batch`: `{"files":[{"name","modifiedAt","body"}]}` with base64 bodies, at most 100 files and
  10 MB, counted as the request body's bytes as sent. Create-only: a taken name is left as it is. Not atomic: a
  client retries the same batch after a 5xx, which is safe because only stream chunks use it and a chunk's name is
  its content, so a file already created is the same file. A file too big for any batch goes by `PUT` with
  `If-None-Match: *`, where 412 means it is already there.
- `GET /v1/store/usage`: `{"used","limit"}` in bytes.
- `GET /v1/store/watch`: a WebSocket upgrade offering the subprotocols `tiamat-store-watch` and
  `bearer.<access token>`, since a browser cannot set headers on one; the server answers with `tiamat-store-watch`,
  or refuses the upgrade with 401. It sends `{"v":<n>}` at once and again each time a write, delete or batch changes
  the account's store, `n` a counter that only rises. It says nothing about what changed.
- Names are one URL-encoded path segment of up to 1024 characters. One object is at most 25 MB; 413 past either size.
  A write over the plan's quota is refused with 507 `{"error":"quota"}`, and nothing is written. 429 and 5xx carry
  `Retry-After`.
- 426 from any route means the account uses something this client is too old for; a client reports it as
  `update-needed`. Clients before 0.8 report it, like any other refusal, as `http`.

### Linked devices

An account with no email, which only devices hold. `POST <origin>/v1/linked/new` with `{"authorizeUrl","deviceName"?}` (the
name goes in the clear, and the server keeps it as the device's label),
where `authorizeUrl` is the sign-in URL the device would have opened, answers `{"redirectTo"}`: the redirect with its
code, finished as any sign-in. `POST /v1/linked/code` (bearer, any account, including one with an email) answers
`{"code","expiresAt"}`, a 10-character code good once for ten minutes; `POST /v1/linked/join` `{"code","authorizeUrl","deviceName"?}` signs another device in to that
account, or answers 400 `{"error":"wrong_code"}`. The ports' `TiamatAuth.join` does that join. An invite code (see
"Invites") carries one of these codes, for any account. For a Linked devices account
only, with the bearer token, `GET /v1/linked/devices`,
`POST /v1/linked/devices/remove` `{"id"}` and `POST /v1/linked/delete` list, sign out and delete.

## Account events

The Tiamat account server tells an account's signed-in apps that something about the account changed, so an app
reads it again at once and need not poll. An event names what changed and never carries it.

- **Topics** are names of 1 to 32 characters, a lowercase letter then lowercase letters, digits and hyphens. The
  server keeps one counter per topic per account, which goes up by one each time the topic changes. The topics today
  are `entitlements` (read `GET /v1/entitlements` again), `purchases`, `sign-ins`, `account` and `credits`. A client
  passes on a topic it does not know, as a later server may add one.
- **Socket**: `GET /v1/events` as a WebSocket, offering the subprotocols `tiamat-account-events` and
  `bearer.<access token>`; the server answers with `tiamat-account-events`. A refused token closes the upgrade with
  401. The first message is `{"format": 1, "topics": {"<topic>": n, ...}}`, every counter the account has. Each later
  message is `{"format": 1, "topic": "<topic>", "n": n}`, one topic's new counter. A client gives up on a socket
  whose first message has not come within 10 seconds. The client may send the text
  `ping`, which is answered with the text `pong`; these two are the only messages that are not JSON. The server
  checks the token only when the socket opens, so a client closes and opens it again at least every 30 minutes, and
  an account's oldest socket is closed with code 4008 when it opens more than 32.
- **Counters without a socket**: `GET /v1/events` with the bearer token and no upgrade answers the same
  `{"format": 1, "topics": {...}}`. A server that keeps no events answers 404 or 503.
- **What a client reports.** It remembers the counters it last accounted for. A topic whose counter differs from the
  remembered one changed. The first counters it reads, the first after signing in, and counters in which a
  remembered topic is missing say only that anything may have changed. While it has no socket it reads the counters
  every two minutes; when that fails with anything but a refused token or no connection, it reports that anything
  may have changed, so an app behaves as it did when it polled. An entitlement that ends by time has no event: its
  `until` already says when.
- **Versions.** A message or counters whose `format` is higher than the client reads (`account-events` under
  "Versions") is `update-needed`: the client says so once, drops the socket and reports that anything may have
  changed on every poll. One with no `format`, or one that does not have the shape above, is damaged: the client
  drops the socket and opens another after a wait that doubles from one second to a minute.

## Home computer

A home computer keeps the account's files for the user's other devices, as a drive would. Its files keep the names
and contents of the layout above; how it stores them on disk is its own business (`folderFiles` keeps each under its
SHA-256 of its name in hex, with a `.meta.json` sidecar holding the name, revision and edit time).

### Sealed messages

Every request from a device and every answer is one sealed message, the same bytes on the home network and through
the relay.

- **Keys**: the home computer and each device have an X25519 key pair. A device's public key is its id on that home
  computer.
- **Session key**: the home computer keeps an X25519 key pair `hs` in memory only, never written anywhere, and makes a
  new one every 10 minutes. It keeps the previous pair for one more period, so a request in flight still opens, and
  wipes anything older. A session key has a random 8-byte id, never all zeros. Every answer carries the current key's
  id and public key, and a device keeps the latest per home computer in memory only.
- **Request** (`kwh3`): `kwh3`, byte `0`, a random 16-byte request id, the send time as an 8-byte big-endian epoch ms,
  `de` (32 bytes: a fresh X25519 public key the device makes for this request), the session key id (8 bytes, all zeros
  when the device has no session key), HPKE's 32-byte `enc`, the device's public key (that is the 133-byte header), then
  the body sealed with HPKE (see "HPKE") in auth mode from the device's key to the home computer's, info
  `keepwell home v3`, the header as associated data. The home computer opens it expecting the device key the header
  names. What HPKE seals is `inner`: with a session key, `inner` is AES-256-GCM of the body, a 12-byte zero nonce (the
  key is unique to the request) and the header as associated data, under HKDF-SHA-256(HPKE's exported secret for
  `keepwell home request v3`, 32 bytes, followed by X25519(`de`'s private key, `hs`); info `keepwell home request v3`)
  with an empty salt, 32 bytes. The device drops `de`'s private key when the exchange ends, and the home computer
  has no `de` private key, so once `hs` is wiped nobody can open `inner`, whatever static keys they hold.
- **Hello**: a device with no session key sends a request whose key id is zeros and whose `inner` is empty, with no
  body at all; it carries nothing to protect. The home computer answers `{"ok":true,"speaks":<statement>}` to any
  hello, from a paired device or not, and the answer carries its session key. `speaks` says what the home computer
  runs (see "Versions"); one before 0.8 answers `{"ok":true}`, which a device reads as no statement. A device says
  what it runs in return: `pair`, and the first request after each hello, carry `"speaks":<statement>` beside `op`.
  The home computer keeps the latest per device and ignores one that does not read. A request with zeros for key id and a non-empty `inner` gets
  no answer. A device pairing sends a hello first, then `pair` under the session key.
- **Answer** (`kwh3`): `kwh3`, byte `1`, the request id, a status byte, `he` (32 bytes: a fresh X25519 public key the
  home computer makes for this answer), the current session key's id (8 bytes) and public key (32 bytes); that is the
  94-byte answer header. Then a random 12-byte nonce and AES-256-GCM of the body with that nonce and the answer header
  as associated data, under HKDF-SHA-256(HPKE's exported secret for `keepwell home response v3`, 32 bytes, followed by
  X25519(`he`'s private key, `de`); info `keepwell home response v3`) with an empty salt, 32 bytes. The home computer
  drops `he`'s private key as soon as it has sealed the answer, and the device drops `de`'s, so neither static key
  opens an answer later. Replayed requests still get a fresh `he` and nonce each time. An answer adds 122 bytes to
  its body.
- **Status byte**: `0` for an answer, `1` when the request named a session key the home computer does not hold (never
  held, or wiped). That answer has an empty body, the request is neither read nor applied, and it still carries the
  current session key. The device replaces its cached key with it and sends the request again, sealed afresh, once;
  a second `1` is an error.
- **Versions**: a home computer opens `kwh2` requests and answers them in `kwh2`; a device always sends `kwh3`. A
  `kwh2` request is `kwh2`, byte `0`, a random 16-byte request id, the send time, HPKE's 32-byte `enc`, the device's
  public key (that is the 93-byte header), then the body sealed with HPKE in auth mode, info `keepwell home v2`, the
  header as associated data; its answer is `kwh2`, byte `1`, the request id (21 bytes), a random 12-byte nonce, then
  AES-256-GCM of the body with the 21-byte header as associated data under HPKE's exported secret for
  `keepwell home response v2`. `kwh2` is not forward secret: a later leak of the home computer's key opens recorded
  `kwh2` traffic. A `kwh3` request sent to a home computer that predates it gets no answer.
- **Version notice** (`kwh0`): a request whose magic is `kwh` and a digit `1` to `9` this home computer does not
  open, with byte `0` after it and at least 21 bytes, is answered with a notice in place of silence: `kwh0`, byte
  `2`, the 16 bytes that follow the request's kind byte (the request id in every version so far), then UTF-8 JSON
  `{"speaks":{"keepwell":"<version>","formats":{"home-channel":[lowest,highest]}}}`, at most 4096 bytes in all. It is
  not sealed, since a home computer cannot seal to a version it does not know, and it says nothing a hello would
  not. On the home network it is the body of the 400; through the relay, a direct connection or the mailbox it goes
  where an answer would. A notice is never the answer to a request the home computer opened, and never sent with a
  200. A device believes a notice only for a request id it is waiting on, and only when the stated range leaves out
  the version it sent: a range wholly above is `update-needed` for the device, one wholly below is `update-needed`
  naming the home computer. It never sends an earlier version in answer, since anyone on the path can write a
  notice, and it keeps trying its other routes and partners: only when none answers does it report the notice in
  place of "could not reach".
- **Refused silently**: a request that does not open, or repeats a request id seen in the last 10 minutes, gets no
  answer at all. Every request that opens is remembered, whether it was sealed to the current key or to one the home
  computer gave up. One stating a time ahead of the home computer's clock is remembered until 10 minutes past that
  time, so it stays a repeat while it could still pass the clock check, but never more than 60 minutes: a request
  stating a time more than 50 minutes ahead is refused for its clock, and the same bytes sent again once the home
  computer's clock reaches that time are not known as a repeat.
- **Refused with an answer**: a request sent more than 5 minutes either side of the home computer's clock. The replay
  cache starts empty with each process, so the home computer also keeps, per device, the send time of the latest
  `write`, `writeNew` or `remove` it applied, and of the `lock` calls that change what it keeps ("Locking a home computer"), and after a restart refuses a change from that device sent no later
  than it: a recorded change never applies twice whatever the device's clock says. A recorded read may be answered
  again, which only the device can open and which changes nothing.
- **Changes in order**: a device that states `home-order` ("Versions") sends its changes one at a time per home
  computer, each sealed with a time later than every request it sealed before, so a copy of an earlier change that a
  route held back arrives older than a change already applied. While it runs, the home computer refuses such a change
  from a device that states `home-order`, with the code `http`; a device that does not state it is held only to the
  floor after a restart, as before.
  The floor is in the computer's memory, and a device keeps its last sealed time in memory too, so three cases are
  refused with the code `http` although nothing was held back: a device that starts again with its clock behind the
  time of a change the computer applied (a device's clock stepped back while it runs does not matter, as it never
  seals a time at or before its last), and two processes of one device that send changes within the same
  millisecond. The refusal comes before the change is applied, and the computer records a change only after it
  succeeded, so nothing is lost or half applied; a later attempt seals the change with a newer time. After
  the computer itself restarts, the floor it keeps on disk refuses the same way.
- **The relay sees** sealed bytes, their sizes and timing, and the device's public key in the header, which identifies
  a device across requests but not who it belongs to.
- **Bodies** are UTF-8 JSON. A request is `{"op", ...}`; an answer is the result, or `{"error":{"code","message"}}`
  with a `SyncError` code. Byte bodies are base64. An `op` the home computer does not know is answered with the code
  `update-needed` and `"outdated":"home"` in the error; a home computer that refuses a device for being too old says
  `"outdated":"device"`. Home computers before 0.8 answer an unknown `op` with the code `http`.

### Operations

`list` (`{"files":[{"name","rev","modifiedAt"}],"version"}`), `read` (`{"rev","modifiedAt","body"}` or
`{"missing":true}`; with `max`, see "Big files"), `readPart` and `writePart` ("Big files"), `readRange` (`name`, `start`, `end` exclusive; `{"body"}` or `{"missing":true}`), `write`
(`name`, `body`, `ifRev`, `modifiedAt`; `{"rev"}` or `conflict`), `writeNew` (create-only, a taken name is left as it
is), `remove` (`name`, and `ifRev` to delete only that revision: a file at another revision is left and the answer is `conflict`, a missing file is a success, and a request without `ifRev` deletes what is there), `watch` (`since`, `waitMs` up to 25000; answers `{"version"}` once the version differs from `since` or
the wait ends), `ticket` ("Relay tickets"), `direct` and `addresses` ("Reaching the home computer"), `partner`
("Partner computers"), `devices`, `lock` ("Locking a home computer"), `unpair` (the device drops itself from the list, as `Sync.signOut` sends) and `pair`. Every
operation but `pair` from a device that is not paired is refused with `signed-out`. `version` changes on every write and remove, and on every restart of the home computer.

### Big files

One message carries at most a **part**: 4 MiB of a file, which as base64 in JSON and sealed stays under the relay's
8 MB. A device sends and reads anything bigger a part at a time, on every route, so a file of any size the computer
takes passes the relay.

- **Reading**: `read` with `"max":<bytes>` answers at most `max` bytes, and never more than a part. When the file is
  longer the answer adds `"size"`, the file's whole length, and `body` is its first bytes; without `size` the body
  is the whole file. The device then asks `{"op":"readPart","name","rev","start","end"}` (`end` exclusive, at most a
  part is answered) until it has `size` bytes. Each answers `{"body"}`, or `{"changed":true}` when the file's
  revision is no longer `rev`, or `{"missing":true}`; on either the device starts again from `read`, three times at
  most. A part is read in the computer's write queue, so its bytes are the named revision's. A `read` without
  `max` answers the whole file as before, or the error for an answer too big for the relay.
- **Writing**: a file longer than a part goes up as `{"op":"writePart","upload","at","body"}`, one per part in order:
  `upload` is an id the device makes for this file (12 random bytes, base64url) and `at` the byte the part starts
  at. The computer holds the parts in memory, keyed by the device and the id. A part with `at` 0 starts the upload
  afresh; any other must start where the held parts end, else the answer is `{"again":true}`, as after a restart of
  the computer or when a partner took the earlier parts, and the device sends the file again from the first part.
  Then `{"op":"write","name","upload","size","ifRev","modifiedAt"}` writes the held bytes as `write` with a `body`
  would, revision check included, and forgets them; `{"again":true}` when the upload is not held or is not `size`
  bytes. A device starts again at most three times. `writePart` changes no file, so it is not among the changes the
  replay floor counts; the `write` that ends the upload is.
- **Limits**: an upload may hold 512 MiB unless the computer's app sets another limit (`maxFileBytes`); a part past
  it is refused and the upload dropped. That allowance is shared by all uploads in progress: one that had no part
  for a minute gives way to a newer one, one still arriving does not and the newcomer is refused for now, and one
  idle for ten minutes is dropped. A removed device's uploads are dropped.
- **`writeNew`** stays one message for files that together fit a part; a device sends more in several, and a file
  longer than a part as an upload ending in `write` with `"ifRev":null`, a `conflict` meaning the name was taken.
- **`readRange`** answers at most what the route carries; a device asks for a longer range a part at a time.
- **Earlier versions**: a device sends parts to a computer that states `home-parts` ("Versions"). To one that
  states its formats without it, or stated nothing, it sends the file in one `write`, as it always did; before the
  computer has stated anything it tries `writePart` and does the same on the error `unknown request writePart` or
  an `update-needed` that names `writePart`. A computer from before parts ignores `max`. A device from before parts
  never sends `max`. A computer answers a device that states its formats without `home-rekey` at a key it gave up
  with `update-needed`, `outdated` `device`, in place of the signed change.

### Pairing

The home computer makes an invite: `keepwell-home:` then base64url (no padding) of the JSON `{"v":1,"home","room",
"relay","urls","secret","ticket"}`: its public key in base64, its relay room, the relay origin, its home-network
addresses, a random 8-byte secret in base64url and a relay ticket (below) good for the invite's ten minutes. An
invite is good once and for 10 minutes. The device makes its key pair and sends `{"op":"pair","secret","deviceName"}`;
a used or expired secret is refused with `expired`, and the answer to a pairing carries the device's own `ticket`,
and `rot` and `gen` ("Changing the key").
Removing a device on the home computer signs it out.

A **private** invite adds `"private":true`. The device it pairs keeps that mark and opens no relay socket until its
app allows the relay; then it may use the relay until the home computer next answers on the home network, after
which the next need for the relay asks again. A request refused this way fails with `relay-not-allowed`. The home
computer lists the device as `private`. A reader older than this ignores the mark and uses the relay as before.

### Relay tickets

The home computer keeps a 32-byte random **gate** beside its key. A ticket is `<label>.<expiry>.<mac>`: a label (the
device's id, or `invite`), the expiry in epoch ms, and base64url of HMAC-SHA-256 keyed with the gate over the UTF-8 of
`keepwell home ticket v1`, a newline, the label, a newline and the expiry. A device's ticket lasts 30 days;
`{"op":"ticket"}` answers `{"ticket","homes"}` with a new one, and a device asks once a day, or a week before its
ticket runs out if that is sooner, on an ordinary request. When the computer does not answer, the device keeps its pairing and asks again an hour later; the
home network does not need the ticket. A device the computer removed is refused with `signed-out`, and signs out.

### Reaching the home computer

- **Home network**: `POST <url>/keepwell-home` with the sealed request as the body; the answer is the body of a 200.
  Anything a home computer drops is a 400. Plain HTTP, since the message is sealed. Every answer carries
  `Access-Control-Allow-Origin: *`, and `OPTIONS /keepwell-home` answers 204 allowing `POST`, `Content-Type` and private
  network access, so an app running as a web page can read the answers. A device tries the address that
  answered last with its full timeout, and others for 1.5 s each.
  A listener may refuse a request before reading all of it: 413 when it is longer than the listener takes from its
  sender (a device whose key the header names and that is not paired gets less room than a paired one), 431 for
  headers that are too long, 503 when it holds too much already, or a closed connection. A device treats each as an
  address that did not answer.
- **Finding it on the network**: a home computer may announce itself with mDNS (DNS-SD), service type
  `_keepwell-home._tcp`, instance name `keepwell-<tag12>-<r>` (the first 12 characters of its tag, then 6 random hex characters made anew for
  each announcement, so that two holders of one key on one network do not take each other's name), the SRV target
  that name with `.local` (never the
  operating system's host name), the SRV port its listener's, and the text records `v=1` and `id=<tag>`. The tag is the first 16 bytes, as hex, of SHA-256 over
  `keepwell home lan v1`, a newline, and the computer's raw 32-byte public key (the invite's `home`). It carries no
  device name, room, gate or account detail. Only while the computer is in pairing mode are `pairing=1` and `name=`
  added, `name` at most 63 characters with control characters removed and left out when empty. A device that holds a
  paired computer's key computes its tag, takes the addresses (A and AAAA records, port from SRV, `http://` URLs;
  link-local IPv6 left out) of instances whose `id` equals it, and tries them after the addresses the computer last
  gave it and before the ones in its pairing. An instance without `v=1` and an `id` is not a home computer. The key is
  known only to the computer, its devices and whoever saw an invite, so the tag tells anyone else nothing about
  whose computer it is, though it is constant and lets an observer on one network recognise the same computer on
  another.
- **Relay**: a WebSocket to `<relay>/v1/relay/<room>` (`wss:` for `https:`). The home computer joins with the
  subprotocols `keepwell-home-relay`, `host`, `bearer.<Tiamat access token>` and `gate.<gate>`, and up to four
  `gate-was.<gate>` for gates it gave up ("Changing the key"); the relay gives the
  room to that account, remembers the gates, and refuses a suspended account or another account's room. A computer
  whose gates change joins again before it closes the socket it had, so the room is never without it and no device is
  put out; an answer due on the old socket goes out on the new one. A device joins
  with `keepwell-home-relay`, `client` and `ticket.<ticket>`; the relay checks the ticket against the room's gate and
  refuses a missing, forged or expired one with 403; a ticket signed with a `gate-was` gate passes too. A device sends sealed requests as binary messages of at most 8 MB and matches answers by request id. The home
  computer answers a request through the relay whose answer would pass 8 MB with an error instead; a device
  reads and writes a large file in parts ("Big files"). The relay puts a 4-byte
  big-endian connection number in front of each device message before passing it to the home computer, and takes it
  off the answer to route it back. It keeps nothing.
- A request that goes through the relay after the home network did not answer is sealed again with a new id, since
  the home computer may have seen the first. A write the home network applied late is then sent again with the old
  `ifRev` and comes back as a `conflict`, which the engine resolves as it does any other.
- After the relay answers, a device skips the home network for 60 s.
- **Direct**: a WebRTC data channel labelled `keepwell-home`, set up with `{"op":"direct","sdp"}` (the device's offer,
  addresses gathered before sending) carried by a slower route; the answer is `{"sdp","urls"}`, the computer's answer and
  its current addresses, which the device tries on the home network before its paired ones. A computer that takes no
  direct connections answers `{"urls"}` alone. `{"op":"addresses"}` answers `{"urls"}`. Each message on the channel is
  one sealed request or answer cut into frames of at most 16 KiB: a 4-byte big-endian message number, a byte that is 1
  on the last frame and 0 before it, then the bytes. A device tries the channel after the home network, sets one up at
  most once a minute, and over the relay sets one up in the background so later requests leave the relay.
- **Mailbox**: sealed requests and answers left in the user's own drive, as chunks of the streams
  `keepwell-home-in:<name>` and `keepwell-home-out:<name>`. The computer takes every request and leaves the answer; a
  device takes only answers whose request id is its own. Anything older than ten minutes is removed unread. A device
  uses it after a direct connection, before the relay, to set up a direct connection and otherwise to carry the request.
- Order on a device: the home network (learned addresses first), a direct connection, the mailbox, then the relay
  (asked first for a private pairing).
- The room name is in every invite and every paired device, but joining the room takes a ticket the home computer
  signed, so someone who learned the name cannot use up the room's device slots or daily bytes. Content was never at
  risk: the relay carries sealed bytes only.

### Partner computers

Two or more always-on computers can hold the same files, so a device reaches whichever is on.

- **Joining**: the first computer makes an invite with `"partner":true`; a device refuses one. The second computer,
  which must have no paired devices, pairs with it as a device would, adding `room` and `urls` (its own relay room and
  addresses) to the `pair` request. The answer adds `identity` (`{"pkcs8","pub","gate"}`, the first computer's key
  pair and gate) and `state` (below). The second computer takes that key and gate as its own and keeps its own room.
  Both list it as a device with `"partner":true`. A partner of a partner joins the same group.
- **Shared state**: `{"devices","changes","removed","homes"}`. `changes` is each device's latest change time (see
  "Sealed messages"); `removed` is, per device id, when it was removed; `homes` is, per relay room, the computer
  listening there: `{"urls","at","device"}`, its addresses, when it set them, and its device id on the computer it
  joined (absent for the first computer). Two states merge into one whichever merges: a device is kept unless removed
  at or after it paired, the later pairing of one id wins, change times and removal times take the larger, a room
  takes the entry with the later `at`, and a room whose `device` is removed is dropped. A computer applies a merged
  change time to its own replay floor at once, so a request recorded on its way to one partner cannot be replayed to
  the other.
- **Mirroring**: the computer that joined sends `{"op":"partner","state"}` (only a partner may) and takes the
  answer's `state`, then compares both listings with the revisions it recorded at the last match: a file changed on
  one side only is copied over the other, a file gone from one side and unchanged on the other is removed there, and
  a file on one side only that has no record, or changed since, is copied. When both changed, equal bytes need
  nothing, and otherwise the later edit time wins, the other computer's on a tie. Copies keep the edit time. It runs
  at once, after a local change has settled for 1.5 s, when the partner's `watch` reports a change, and at least
  once a minute. Files go over in parts ("Big files"), so their size does not depend on the route. A file that fails
  (a conflict mid-pass, or bigger than the partner takes) is tried again on the next pass.
- **Devices**: `list`, `ticket`, `addresses`, `direct` and a device's `pair` answer carry `"homes":[{"room","urls"}]`,
  every computer in the group. A device keeps the latest list with its pairing. It tries the partners' addresses on
  the home network after its computer's own, and on the relay tries its computer's room, then each partner's; the
  ticket opens every room, since the gate is shared. The room that answered last is tried first.
- **Revisions**: a partner may be asked for a revision the other issued. `folderFiles` makes a revision from the
  content and edit time alone: `c` then the first 32 hex digits of the SHA-256 of the edit time in decimal, a
  newline, and the bytes, so the same file has the same revision on both and a device moving between them re-reads
  nothing. A computer with other revisions still works; the device reads each file once when it moves.
- **Removing**: removing a device on any computer reaches the others on the next mirror. Removing a partner stops its
  mirror with `signed-out`, and the group changes its key ("Changing the key"), so the removed computer holds a key
  nothing answers to any more.

### Locking a home computer

A home computer is a store that runs code, so the founder can lock it as "Store lock" lays out, with its copy, proof,
join pass and release. What differs here:

- **What a proof is bound to.** In place of the hash of an access token, every proof, joining statement and release
  sent to a home computer signs the SHA-256, in lowercase hex, of the UTF-8 of `keepwell-home-lock:` followed by the
  device's public key on that computer in lowercase hex. The computer takes that key from the request's own header,
  so a proof is good for the device that holds the key alone, and outlasts a renewed ticket.
- **Counted changes.** A home computer counts the locks and unlocks it has applied, and takes each only with the
  founder's signed **change**: `{by, n, on, signature}`, the founder's device signature over the MAC fields `store
  lock change`, `1`, group, by, `n`, and `1` to lock or `0` to unlock. `n` must be above the count the computer holds,
  and the count and the last change outlive an unlock, so a recorded change never applies twice, here or on a
  partner. A lock's change is checked against the membership the offer gives, an unlock's against the copy.
- **The operation**: `lock`, with `do` one of `status`, `files` (`from`), `offer` (`files`), `on` (`files`, `proof`,
  `change`), `prove` (`proof` or `joining`), `join` (`pass`), `off` (`release`, `change`) and `adopt`. Answers:
  `status` as `GET /v1/store/lock`, with `changes`, the count; `files` `{"files":[{"name","text"}]}`, at most 256
  from the `from`-th by name, with `next` when more follow; `offer` `{"kept"}`, or `{"notLocked":true}` when the
  computer is not locked; `on` `{"result"}`, one of `locked`, `already-locked`, `not-founder`, `partners-behind`
  and `has-partners`; `prove` `{"served"}`; `join` `{"taken"}`, with `"full":true` past 64 passes; `off`
  `{"released"}`. A `do` the computer does not know is `update-needed`. `on`, `offer`, `join`, `off` and `adopt`
  are changes, held to the device's replay floor ("Sealed messages").
- **The refusal.** To a paired device it is not serving, a locked computer answers every operation but `lock`,
  `ticket`, `addresses`, `direct`, `unpair` and the reads and pairing files named under "Store lock", Proof, with
  `{"error":{"code":"not-member","message","lock":true}}`. `lock` marks the lock's own refusal: a device proves itself
  and asks again only on that one. Such a device writes only `pairing/` files, by `write` with a `body` of at most
  8192 bytes or by `writeNew`, and adds none once the computer holds 64.
- **What it keeps.** The copy, what it keeps beside it, and the passes, each with the first `sig` that used it, are
  kept with the computer's own state and outlive a restart. Proofs are held in memory for two hours, so after a
  restart a device proves itself again.
- **Partners** ("Partner computers") carry one lock. The answer to `partner`, and to a partner's `pair`, adds
  `lock`: `{"n","change","files":[{"name","hash"}],"passes":[{"pass","sig","until"}],"dropped"}`, the count, the last change,
  the copy by hash, each pass that has not ended, signed, with the first `sig` that used it and the `until` it serves to, which a
  partner takes when it is sooner than its own, and `dropped`, per pass
  hash, when a pass dropped as below ends. The computer that mirrors sends the same as `lock` in `partner`. On each pass the computer that
  mirrors compares: when the other holds a later change or files it lacks, it reads the other's copy with `files`
  and takes it; when it holds a later change, files or passes the other lacks, it hands them over with `adopt`
  (`change`, `files` up to 256 at a time with the founder's record first, `passes`, `dropped`), which a computer
  takes from a partner alone. Taking means, for a change counted above the computer's own: a lock that checks
  against the computer's copy, the same membership locked again, is an offer of the files onto the copy; any other
  lock is checked against the files it came with, read apart, and only once it checks does it replace the copy; an
  unlock that checks against the copy forgets it; an unlock heard by a computer that is not locked moves its count
  and nothing else. A change that does not check leaves everything as it was. At the same count the files are an
  offer. Each pass is checked again against the copy and the computer's clock; a pass two partners hold bound to
  different `sig`s is dropped, and its hash is kept in `dropped` until the pass would have ended, so neither takes
  it back. A partner is served as the computer itself is, without a proof. A computer that joins a locked group
  takes the lock before it serves anyone. After a start, a locked computer with a partner serves nobody but
  partners, answering `http`, for 30 seconds at most: the one that mirrors until its first pass has run or failed,
  the other until a partner's `partner` shows it holds nothing newer or its `adopt` has arrived. So a removal made
  while it was off reaches it first. `on` answers `partners-behind`, which a device reports as `update-needed` naming
  the other side, while a partner does not state `home-lock` 1, and a locked computer pairs such a partner with
  `update-needed`. Holders on one network (`mesh`) do not carry the lock: a computer that meshes answers `on` with
  `has-partners`, reported as `already-set-up`, and a locked one does not mesh and joins no other group, both
  refused with `already-set-up`.
- **Versions.** Before it locks a home computer the founder's device checks that every member reads `home-lock` 1
  ("Versions"), as it checks `store-lock` for Tiamat Drive. A computer on a release before this answers `lock` with
  `update-needed`, which a device reads as not locked.

### Changing the key

Partners share one key, so a removed partner would still hold it. When a partner is removed the group takes a new
key and gate that the removed computer is never given, and every device and remaining partner follows without
pairing again.

- **The signing key**: the computer a group started on makes a P-256 ECDSA key pair, the **rotation key**, on its
  first start and keeps the private half to itself: a partner is never handed it, and a computer that joins another
  drops its own. Its public half, `rot`, is base64url of the uncompressed point (65 bytes), and travels in the
  answers to `pair`, `ticket` and `partner`. A device and a partner keep the `rot` from the answer to their
  pairing and take it from no later answer, since only that answer is sealed under a key an invite named; they never
  replace it.
- **The change**: the first computer makes a new X25519 key pair and a new gate, and signs
  `{"v":1,"n","home","at","sig"}`: `n` counts the group's changes from 1, `home` is the new public key in base64,
  `at` the time in epoch ms, and `sig` base64url of the 64-byte signature (r then s, SHA-256) over the UTF-8 of
  `keepwell device v1 signed`, a newline, `keepwell home rekey v1`, a newline, `n`, a newline, `home`, a newline and
  `at`. The relay room keeps its name. Invites made before the change stop working. It keeps every key it gave up.
  Answers to `pair` and `ticket` carry `gen`, the current `n`, when there has been a change.
- **When**: the first computer changes the key when a partner is removed on it, when a partner unpairs itself, and
  when a mirror tells it that a partner was removed on another computer of the group. A computer that joined cannot
  change the key; it removes the partner from the device list and the first computer does the rest on the next
  mirror.
- **Devices**: a request sealed to a key the computer gave up is opened only to answer it, never served:
  `{"error":{"code":"http","message"},"rekey":<the latest change>,"rot","gen","ticket","homes"}`, with a ticket under
  the new gate, to a device that is still paired; `signed-out` to one that is not; `expired` to a `pair`. The device
  checks `rekey` against the `rot` it holds and follows only when the signature
  holds, `n` is above the `n` it last followed and `home` differs from the key it has. It then keeps `home`, `n`,
  the ticket and `homes` with its pairing, and sends the request again, sealed to the new key. Anything else is an
  error and changes nothing. A device that holds no `rot`, because it paired before this, follows no change and
  reports `signed-out`: the answer is sealed under the old key, which the removed computer holds too, so a `rot`
  taken from it could be that computer's own. Such a device pairs again. A device on a release before this reads
  the message, which says to update or pair again. A partner that holds no `rot` is joined again the same way.
- **Partners**: a partner sends its public key as `key` in `partner`. When that is not the current key the answer
  adds `identity` (`{"pkcs8","pub","gate"}`) and `rekey`; the partner checks `rekey` against its `rot`, requires
  `rekey.home` to equal `identity.pub` and `n` to be above its own, then takes the key and gate, keeps the key it
  gave up to answer devices as above, and asks for a new ticket. Its request reached the first computer because it
  followed the change as a device does.
- **Gates**: a computer that changed or took a new key keeps the gate it gave up and shows it to the relay as
  `gate-was` beside the new one, so a device away from home still joins on the ticket it holds, is told of the change
  and is issued a new ticket. Shared state gains `tickets`: per device id, the `n` its latest `ticket` or `pair`
  answer was issued under, merged by taking the larger. A gate given up is dropped once every paired device's entry
  equals the current `n`, and 30 days after the change at the latest (a ticket's life); the computer then joins the
  relay again without it, and a ticket signed with it is refused. At most four are kept, the newest.
- **The announcement** on the home network is made from the key, so it changes with it.
- **Removal is final**: an id with a removal mark is never listed again, whatever `pairedAt` shared state gives
  it, on every computer, and a `pair` from it is refused with `signed-out`. Partners write shared state, so a mark
  that a later pairing time beat could be beaten by the partner being removed, for itself or for a device it
  paired. The mark written is 9007199254740991, so a partner on a release that compares times agrees. Nothing is
  lost: every pairing of a device makes a new id, and a computer removed as a partner joins again from a new
  folder. A request from a device or partner that is removed
  while the request runs is answered `signed-out`, so no ticket or key made after the removal reaches it. Changes of
  key are made one at a time, so each has its own `n`.
- **What a partner could do while it was one**: it held the key and could pair devices and partners of its own, which
  stay paired when it is removed. They are in the device list, and removing them there is final as any removal;
  whoever removes a partner for cause reads that list.
- **What a removed computer still has**: the files it held, and until a gate it knew is dropped, the means to sign a
  ticket for the relay room, which lets it spend the room's device slots and daily bytes but read nothing. A device
  that has not reached a computer of the group since the change still seals to the old key, and the removed
  computer can answer it: the device tries the removed computer's own addresses and relay room among the group's
  until a computer of the group gives it the new list, and the removed computer could also stand in the first
  computer's relay room when it is signed in to the same Tiamat account, which is why that sign-in should be ended
  too. What it answers is what it held when it was removed. It cannot move a device that holds `rot` to a key of
  its own, since it cannot sign a change, so the device follows the real one the first time it reaches the group. Devices that followed no longer accept anything the old key seals.

### Holders on one network

Phones on one Wi-Fi each hold the account's files and copy with each other, with no computer in the middle. They
are a partner group as above (one joins another with a partner invite and takes the shared key), and they copy by
these rules in place of "Mirroring". Only addresses on the network are used: no relay, no direct connection.

- **Saying who it is**: the answers to `partner` and `list` carry `"room"`, the answering holder's relay room. In
  the shared state a holder that follows these rules puts `"joined"` in its own room's entry, the room of the holder
  it joined or `""` when it joined none, and `"device"`, its own device id. A holder that joined none makes itself a
  device key for this and lists it among the group's devices with `"partner":true`.
- **A round**: a holder sends `{"op":"partner","state","key","nonce"}` to each address its finder shows for the
  group's tag and each address in the shared state's `homes`, its own left out. `key` is the group's key as it
  holds it, as a partner's mirror sends it ("Changing the key"); `nonce` is 16 random bytes, base64url. An answer
  that names its own room marks the address as its own for this round only, since an address can pass to another
  phone. An answer with no `room` is from a holder older than these rules and is left alone. Otherwise it checks the
  proof below, follows a change of key the answer carries as a partner does, and takes the answer's `state`. It
  copies with the answering holder only when that holder's own entry has `joined` and names, as its `device`, the
  device the proof is for, and this holder lists that device as a partner and has not removed it. A holder is met
  once a round, at the first of its addresses that answers.
- **Proving who it is**: every holder can open a request sealed to the group's key, a removed one included, so the
  answer to a `partner` that carries a `nonce` adds `device`, the answering holder's own device id (64 hex digits),
  and `proof`: hex of 32 bytes of HKDF-SHA-256 over the X25519 shared secret of the answering holder's device key
  and the asking holder's device key, with an empty salt and as info the UTF-8 of `keepwell holder proof v1`, a
  newline, `nonce`, a newline, the asking device's id, a newline, the answering room, a newline and `device`. Only the holder of
  `device`'s private key, and the asker, can make it. An answer without a proof that checks is `refused`.
- **Who copies**: of two holders exactly one does, so one record of their last match exists. If one of the two joined
  the other, the one that joined copies. Otherwise, also when each says it joined the other, the one whose room is
  lower in code unit order copies. The pass is the mirror's, against that one address, with a record kept per room.
  Every request of the pass carries `"to"`, the room it is for; a holder whose room is not `to` answers it with an
  `http` error and does nothing, and a `list` answer that names another room ends the pass.
- **Same file from a third**: when both sides show the same revision for a name and it is a content revision (`c`
  and 32 hex digits, see "Revisions"), the match is recorded and neither side is read.
- **When**: at once, 1.5 s after a local change or a change in the finder's view (a burst of either gives one round),
  when the `watch` of a holder it copies with reports a change, and at least once a minute.
- **A change of key**: the request to a holder is a partner's, with the group's `rot` and `gen` in the credential,
  so a holder behind a change of key follows it as a partner does, from whichever holder it copies with. Each holder
  drives the pass with the one it joined, so a change made on the first computer reaches every holder.
- **Inside the phone**: the phone's own app pairs with its holder as a device, with an invite whose only address is
  `http://localhost`. Requests to that address are answered in the same process and never leave the phone, and the
  holder does not put that address in the shared state.

## Phone storage limits and placement

Each device sets the most bytes keepwell may store on it, its own limit, and that limit is enforced by the device's own
files, so a device never takes more than it allows. `limitedFiles(files, limitBytes)` wraps a device's files: a write
that grows the total past the limit is refused with `quota` (HTTP 507); a write that keeps a file the same size or
shrinks it always goes through. Removing a file frees its room. Writes and removals run one at a time.

Which devices keep a copy of a file follows the policy's placement for its area (see "Policy"), by
`placeCopies(placement, bytes, holders)`. Each holder gives its id, whether it is online, the bytes it holds, its limit,
and whether it already holds a copy. `every-device` wants a copy on every holder with room; `spread` wants `copies`, capped
at the number of holders. A holder that already holds a copy keeps its place; the rest are picked by room left, then by
id. An offline holder that holds a copy still counts, and one without a copy must be online with room for the file under
its limit. The result lists the chosen holders and `short`, the copies asked for that no holder could take. Every device
computes the same answer from the same facts.

Not yet: the phone-to-phone pass in "Phones copying to each other" still copies every file with every holder it meets.
Placement does not yet decide that pass; it is the next step.

## Recovery copy

The Tiamat account server keeps a copy of the user's recovery code unless they switch it off, locked on the device
first, so the server cannot open it without the PIN, which the vault lets anyone try only a few times. Apps lock it with the PIN only; they do not offer a passkey lock. A passkey's
PRF output goes to any page on its RP ID's origins, and Tiamat would own that lock domain, so Tiamat could be compelled
to serve a page there and unlock copies. The PIN lock's key sits in a vault split across independently run realms that
limit guesses, so Tiamat alone cannot open a copy. That holds only while the vault's realms are run by others than the
account server's owner; keepwell takes any `SyncPinVault` and cannot check.

- **PIN.** A random 32-byte key goes into the host's PIN vault (a Juicebox client over independent realms) behind the
  user's PIN, and the code's UTF-8 is sealed under that key: a 12-byte nonce then AES-256-GCM with associated data
  `keepwell recovery copy v1 pin`. The vault limits guesses, and neither the vault nor the server alone holds the
  code. The host's vault asks `pinTokens()` for each realm's token.
  The vault is given the key first. When the copy then cannot be stored, a copy stored before is deleted, best effort,
  since the vault no longer holds the key it was sealed under; the call rejects, and the app locks again.
- **Passkey (not offered).** A box of `kind: passkey` is the code's UTF-8 sealed by `prfPasskeyLock`: a 12-byte random
  nonce then AES-256-GCM under HKDF-SHA-256(the passkey's 32-byte PRF output, empty salt, info
  `keepwell recovery copy v1 prf`). `open` still opens one, so a copy stored this way stays readable, and the server
  still accepts `kind` `passkey`. No app writes one.

The server stores `box`, the JSON `{format: 1, hint, sealed}` with `sealed` base64url, exactly as sent. `hint` is the
app's own text for finding the right vault. It is
stored in the clear.

- `GET /v1/recovery-copy`: `{"stored","kind","storedAt"}`, `kind` `passkey` or `pin`.
- `PUT /v1/recovery-copy` `{"kind","box"}`: stores or replaces it, at most 8 KiB.
- `GET /v1/recovery-copy/box`: the status and `box`; 404 with none. The server emails the account that it was read.
- `DELETE /v1/recovery-copy`: 204.
- `POST /v1/recovery-copy/pin-tokens`: `{"tokens":{"<realm id>":"<jwt>"},"expiresAt"}`; 503 until the server has
  realms.

Same Bearer tokens as the store. Rules for apps:

- **On by default.** At setup, every app offers the PIN lock and shows a switch to turn it off. No app offers a
  passkey lock.
- **Offer the platform's password manager too** (iCloud Keychain, Google Password Manager), saving the code as a
  password, so the user has a copy that is neither ours nor on one device.
- **Remind, gently, until the user is covered**: until a second device is paired or the user confirms they saved the
  code. A locked copy alone does not end the reminders where it is the PIN lock, since a forgotten PIN loses it.
- **Lock a new code whenever one is made** while the setting is on, from `setUpAccountKey` or `newRecoveryCode`.
  Turning it on on a paired device makes a new code first, because no device keeps the old one.
- **After recovering with the copy, make a new code** and lock that one.
- **Turning it off removes the copy and the vault key, then makes a new code.** An old code still opens old copies of
  the recovery file until the account key is rotated (see "The folder remembers").

### The PIN screen

Apps share one screen for setting the PIN, so it looks and behaves the same everywhere: `pinScreen(container, { onDone,
onSkip })` from `@jojos-creations/keepwell/pin-screen`, over `pinEntry()` from the main entry for apps that draw their
own. The PIN is typed twice. The outer ring closes on the first entry, the inner ring on the repeat, and both turn
green on a match. A repeat that does not match shakes the rings, says so, and empties only the repeat; the first PIN
stays. "Start over" in the repeat goes back to the first PIN and empties both. A first PIN that is all one digit, a run
of digits that each go up or down by one (counting 9 to 0), one block of two or more digits typed again to fill the
length, or one of a short list of the most common PINs is refused: the screen says it is too easy to guess, empties
the first PIN and shakes the rings. A PIN is six digits unless the app asks for 4 to 12, and the vault's guess limit is
the vault's own, so the screen states none. While `onDone` runs the screen says it is saving, turns the field
read-only and disables the buttons, "Not now" too; it says the PIN is set only after `onDone` resolves. Digits typed into an input, a text area,
a select or an editable element of the page are not taken for the PIN. The PIN is typed in one real password field
(`type="password"`, `inputmode="numeric"`, `autocomplete="new-password"`, `maxlength` the PIN's length, a label that
names the stage) inside a form; the pad and the document's digit keys write into the same field, and typing, paste and
autofill into it count like the pad. Anything but the digits 0 to 9 is left out and the status line says so; digits past
the length are cut. The last digit of the first PIN empties the field for the repeat; the last digit of the repeat
submits the form with the PIN still in the field, so a password manager can save it, and then calls `onDone`. With
`account` set, a hidden username field (`autocomplete="username"`) precedes the PIN field. The platform's keyboard and
autofill can see the PIN. The form's method is `dialog`, so a submit the screen did not start sends nothing and does
not navigate, and the screen also replaces the form's own `submit()` so that a script's `form.submit()` goes nowhere in
a browser that does not know that method either (Safari before 15.4, Firefox before 98). The calls that stay open
there are `HTMLFormElement.prototype.submit.call(form)`, which no page code of the app's own writes, and a browser
extension's `form.submit()`, which its content script's separate world sends to the browser's own submit; the field carries
no `pattern`, so it is not reported invalid while the PIN is typed. `labels` replaces any of the screen's sentences
and `lang` names their language; the pad keeps its left-to-right order on a right-to-left page. `onDone` gets the PIN; the app locks the copy with
`lockWithPin`; if that work throws, the screen says
the PIN did not save, starts over, and reports the error to `onError`. `box(sync).setup({ deviceName, pin, vault })` does
the account key and the lock together. `onSkip` ("Not now") leaves the copy
unlocked, and the app then shows the recovery code. The screen has no header, since each app's Tiamat header sits above it.

### Why no passkey lock

A PRF output depends on the passkey and the salt and on nothing else. Every caller that the passkey's relying party
id admits gets the same 32 bytes for the same salt, a web page on any origin the RP ID covers as much as a native app
([WebAuthn §10.1.4](https://www.w3.org/TR/webauthn-3/#prf-extension)), and the salt sits in `hint`, in the clear,
beside `box`. Whoever owns the passkey's domain can therefore serve a page that asks for the PRF and opens a copy it
holds. A passkey on the sign-in site fails this at once, and a domain of Tiamat's own still leaves it to a court order
or a lapsed registration, so apps use the PIN lock, whose key no one party holds.

The PIN lock does not cover software on the user's own device, or a changed release of the app itself, which could read
the code as it is made.

## Moving to another storage

A device signed in to two storages moves the account from one to the other with the same paths and contents, so the
new storage holds the account exactly as one that had always kept it.

- **What moves**: every file in the account folder, for every app, keepwell's own files included, except
  `pairing/` (a pairing lasts ten minutes) and the notes below. A file keeps its edit time. On a sealed store a
  file is sealed again under the same path; the account key is unchanged, so a device that holds it needs no pairing
  there.
- **Order**: `keys/account.json` before anything else, since a sealed store reads the key from it. The other files
  may go in any order, several at once. The move writes nothing to the old storage until every file is in the new one.
- **Refused**: a new storage whose `keys/account.json` names another key, or that has one when the old storage has
  none, holds another account and gets nothing. An account with no key cannot move to a sealed store.
- **A storage that held the account before**: a file already there with the same content stays. A stream chunk
  stays, since its name is its content. Two delete logs of one name become one holding every line of both. Any other
  file is replaced, unless the copy there has a later edit in whole seconds, which stays.
- **Note**: once the copy is done, the old storage gets `moved/to.json` in the account folder and in each app folder
  it holds, UTF-8 JSON `{"format":1,"to","movedAt"}`: `to` is a name for the new storage the moving app chose, and
  `movedAt` epoch ms, above the `movedAt` of any note the moving device saw withdrawn from that storage. A client
  that lists `moved/to.json` in its own app folder and opens it stops and reports the move (`moved`), and the app
  offers to sign in to the new storage. A listing that names a note the storage cannot produce or open is not a move.
  A client remembers the `movedAt` of the note it obeyed. When it later reads no note under that name, it remembers
  that note as withdrawn, and a note with a `movedAt` no later than that is not a move: a store that serves a withdrawn
  note again cannot refuse the account's writes with it. A device that never saw the note has nothing to remember. The same client refuses to write there: before a
  document save or delete, a stream chunk or snapshot, or a Files upload it reads the note, unless it already found
  it (then it refuses with no request) or a read within the last 5 seconds found none. A note in the new storage, left by an earlier move
  away from it, is deleted, and the moving device remembers its `movedAt` as withdrawn. A storage holding a note is
  never moved from, since its copy may be stale.
- The old storage keeps its copy. A device that changed something there between the move and its next pull keeps
  the change on the device, and pushes it into the new storage when it signs in there, as any device joining does.

### Removing the old copy after a move

A storage holding `moved/to.json` may be emptied only when both storages hold `keys/account.json` naming the same
`keyId` (an account without a key is never emptied), and every file there but the notes and pairing files is held by
the new storage: under the same name with the same content or an edit time no earlier in whole seconds; for a document
gone from the new storage, by a delete there of that name no earlier in whole seconds; for a stream chunk (its name is
its content's hash) or a delete log, by copying it to the new storage first, a delete log joined with the one there.
This covers documents, delete logs, streams, devices and `files/`. Edit times alone cannot show this, since a device
that edited before the move may push after it. The old storage is listed again after the check, and any file added or
changed meanwhile leaves it in place. Everything goes but the notes (`moved/to.json` in the account folder and in each
app folder) and `keys/account.json`, which a sealed store needs to open the notes' names. Devices on a client older
than 0.6 do not read the notes, so every device should be on 0.6 or later first.

## Pooled storage

A pool keeps one sealed account (as the Tiamat Drive keeps it) across several drives' account folders. Each file of the
account sits whole, under its sealed name, in the account folder of one or more of the drives; the account is the union
of them. Two copies of one name on two drives are the same file, and the one with the later edit time is current. A
write over a copy stores the edit time given, unless a copy it cannot replace (on a drive offline, or one that refused
it) is as late or in the same whole second: then it stores the next whole second past that copy, on every copy it
wrote. It is refused with `conflict` when another drive's copy holds a later edit than the one replaced: a later time,
or, within the second of a replaced copy whose time is a whole second, other bytes. Where it finds that only after
writing some copies, it puts the other edit back on those of them no one has changed since.
`keys/account.json` is kept on two drives where the pool has two. The home drive's account folder also holds `pool/lease.json`, UTF-8 JSON
`{"device","until","id"}` (`until` epoch ms; `device` the first 22 characters of the base64url SHA-256 of
`keepwell pool lease\n` and the device's name, so the name is not in the clear): a device moves files between drives
only while it holds an unexpired lease of its own, and renews it before every delete. No app folder may be named
`pool`.

Every drive's account folder may also hold `pool/settings.sealed`: a 12-byte IV and then AES-256-GCM, under a key
from HKDF-SHA-256 of the account key with an empty salt and info `keepwell pool settings v1`, additional data
`pool/settings.sealed`, of UTF-8 JSON `{"format":1,"drives":[{"id","provider","limitBytes","balancing"?,"removing"?,
"maxFileBytes"?}],"copies","balanceEveryMs"?,"updatedAt"}`, the home drive first. `copies` is a whole number for every
file, or `{"smallCopies","largeCopies","largeFromBytes"}`: `largeCopies` of a file of `largeFromBytes` bytes or more,
`smallCopies` of a smaller one, and `largeCopies` or `smallCopies`, whichever is more, of a file whose size is not
known. A reader that does not know the second form finds the settings unreadable. Of two copies that differ, the one
with the later `updatedAt` is the settings.

## Files

A file of any size is kept as versions, each cut into chunks sealed under the file's own key. Files sit at the
account folder, one tree for every app, so no app folder may be named `files`.

- **Paths**: `files/<fileId>/<version>/<n>.<tag>` for chunk `n` (decimal, from 0) and `files/<fileId>/<version>/index`.
  `<fileId>` and `<version>` are 32 random lowercase hex digits. `files/<fileId>/head`, which names the current
  version, is described in "Sharing files".
- **Keys**: the file key is 32 random bytes. From it, HKDF-SHA-256 with an empty salt gives the key id (info
  `keepwell file v1 id`, first 16 bytes, as hex), the chunk key (info `keepwell file v1 chunk`, AES-256-GCM) and
  the tag key (info `keepwell file v1 tag`, HMAC-SHA-256).
- **Chunks**: every chunk but the last holds the index's `chunkSize` bytes of the file (4 MiB by default, so a chunk
  fits every store's single request); the last holds the rest. `<tag>` is the first 16 bytes, as hex, of the HMAC
  under the tag key of the MAC field `n` followed by the chunk's plaintext. A chunk file holds byte `1`, a random
  12-byte nonce, then AES-256-GCM of the plaintext under the chunk key with associated data the MAC fields `chunk`,
  fileId, key id, version, `n`, and `1` for the last chunk or `0`.
- **Index**: the same envelope over the UTF-8 JSON `{"v":1,"size","chunkSize","chunks":[<tag>,...]}`, with associated
  data the MAC fields `index`, fileId, key id, version. A reader takes chunk `n` only under the tag the index names,
  checks its length and tag after opening it, and refuses any chunk or index that does not open.
- **Writing**: chunks are written create-only, in any order, then the index, create-only. A version is complete once
  its index exists and never changes after; a version folder with no index is an upload in progress or abandoned. A
  resumed upload lists the version's folder and sends only the chunks whose exact name is missing, so changed content
  never reuses an old chunk; after the index is written it deletes any chunk at a tag the index does not name.
- **Removing**: the index first, then the chunks, so a half-removed version reads as incomplete.
- On a sealed store (Tiamat Drive, a pool) these paths are stored in the clear, as the key files are: they show only
  random ids, chunk counts and sizes, and the file key seals the rest. This is what lets the server hand one file's
  folder to someone it is shared with. Rotating the account key leaves them as they are.

## Older versions and deleted files

A file that is saved or deleted through the history calls keeps what it replaced, for a while, so the user can look
at an older copy or recover a deleted file. Nothing is a new copy of anything: the versions are the ones "Files"
describes, and a record beside the file says which are older and until when. An older copy becomes the current one by
its bytes being saved again, which writes a new version; no call moves the head back to an existing version.

- **History**: `files/<fileId>/history`, one byte `1`, a random 12-byte nonce, then AES-256-GCM under HKDF-SHA-256 of
  the file key (empty salt, info `keepwell file v1 history`) of the UTF-8 JSON
  `{"counter","current","pending","versions":[{"version","at","size","device","kept","expires"}],"deleted":null|{"at","expires"}}`, with
  associated data the MAC fields `history`, `1`, fileId, key id. At most 256 versions, 128 KiB and a device name of at most 64 characters and 128 bytes with no control character or lone surrogate. Past 256 versions a writer drops the oldest copy the user has not kept, and refuses (`quota`) when every one is kept. `current` is the version the record last saw as the head, so a save knows which copy to start the clock on; a copy with no `expires` that was never current was kept without a limit. `at` and the
  times are the writing device's clock in ms; `expires` is null for the current version, one kept for good and one
  kept without a limit. A history is replaced with the store's revision check and read again when another device got
  in first. Like the head and card it is stored under a clear name on a sealed store.
- **Replacing**: saving a new version writes it as in "Files", makes it the head, and gives the version it replaced
  an `expires` a chosen number of days ahead (7, 30 or 90; 30 unless the app says otherwise), or none. A version the
  user keeps for good is `kept` and never expires.
- **Deleting**: a delete sets `deleted` with a time to expire; nothing is removed. Saving into the file, or `restoreFile`,
  clears it.
- **Sweeping**: a device that holds the file keys removes a version, or a deleted file whole (every version, then the
  head, card and history), only once its `expires` has passed and it is not `kept` or the head. A version the record
  does not list is never removed by a sweep, since it may be a save in progress or a copy another build wrote. A
  version the record dropped is kept in `pending` until the next purge, so a removal that failed is finished then; a copy pushed out of `pending` by later drops is removed first, and if that removal fails the change fails. A
  deleted file with a version or head it does not list is reported as `failed` and kept until its save finishes or
  the file is saved into again, except that an unlisted version with no index, whose newest stored object was written
  a day or more before this device's clock, is a save that stopped for good and goes with the file. Nothing here reads
  another device's clock for the record's own times.
- **Older files and devices**: a file saved before this joins the history the first time it is replaced or deleted,
  its current version recorded then. A version the history does not list is never swept; one it dropped whose removal failed goes with its deleted file. A device that does not know the
  history can still remove a version outright, which is the same as a delete with no wait; it never reads or breaks
  the record. A later format reports `update-needed`.
- **Rollback**: a reader keeps a floor per file for its history's `counter` and its head's `counter` and refuses an
  older one as `rolled-back`, as "Files list" "Rollback" says; a sweep lists such a file in `failed` and removes
  nothing of it. A writer stores either counter at least one above its own floor.

## Files list

The names, folders and each file's key for the things a user means as Files. Apps keep their own data under their own
keys; this list holds only what the user sees as a file or a folder. It sits beside "Files" and does not depend on
it: listing a file stores no chunk, and trashing an entry removes no version.

- **Files key**: 32 random bytes per account, made on first use, which seals the list and nothing else. It is not the
  account key and is not derived from it, so what holds the Files key can read the list and cannot open anything
  under the account key. From it, HKDF-SHA-256 with an empty salt gives the key id (info `keepwell files-key v1 id`,
  first 16 bytes, hex) and the record key (info `keepwell files-list v1 entry`, AES-256-GCM).
- **Key file**: `keys/files-key.json`, `{format, keyId, generation, filesKeyId, nonce, sealed}`, `format` 1. `keyId` is the
  account key's id and `generation` counts rekeys from 1. `sealed` is AES-256-GCM under HKDF(account key, info
  `keepwell files-key v1 wrap`) of `{"keys":[{"generation","key"}, ...]}`, the current Files key then the up to 16
  it replaced, newest first, key bytes base64url; associated data the MAC fields `files-key`, `1`, `keyId`,
  `generation`, `filesKeyId`. It is written create-only the first time and replaced under the store's revision
  check; a device that loses the race reads the winner's. A reader that finds a later `format` stops with
  `update-needed` and writes nothing, since carrying on would make a second key over the first.
- **Record**: `files-list/<id>`, one per file or folder; `<id>` is 32 lowercase hex digits (a file's own `fileId`, a
  random one for a folder). Its bytes are the version `1`, the Files key's generation as 4 bytes big-endian, a
  random 12-byte nonce, then AES-256-GCM under the record key of the UTF-8 JSON `{"id","kind","name","parent",
  "fileKey","size","modifiedAt","createdAt","deletedAt","counter"}` with associated data the MAC fields
  `files-list`, `1`, id, generation, key id. `kind` is `file` or `folder`; `name` 1 to 255 characters with no `/`,
  control character or lone surrogate, not `.` or `..`; `parent` a folder's id or null; `fileKey` the file's own key
  (base64url, 32 bytes) for a file and null for a folder; `size`, `modifiedAt`, `createdAt` whole numbers (bytes, ms);
  `deletedAt` null or the ms time it went to the bin; `counter` higher on every change. At most 16 KiB. The record is
  bound to its id, so a copy under another id does not open. A file the user marked important is written as version
  `2`, with the associated data's version `2` and `"important":true` added to the JSON; every other record stays
  version `1` with no such member. A reader finds `important` only in a version 2 record of a file, and holds a
  record that breaks that as unreadable. A release that reads only version 1 reports `update-needed` for such a
  record rather than seal it again without the mark.
  Marking waits for the readers: a device sets `important` only when every other device on the roster states that it
  reads `files-list` 2 ("Versions"); one that does not, states nothing, or whose entry does not check holds it back
  with `update-needed` (`other-device`), and nothing is written. Clearing a mark, and every change to an entry that
  is marked already, are not held.
- **Clear names**: `keys/files-key.json` and `files-list/<id>` are stored under their own names on a sealed store, as
  `files/` is, with the body as given, so a session that holds only the Files key can ask for a record by id and the
  server can list the prefix for it. They show how many files there are and their random ids, nothing more. Rotating
  the account key does not move or remove them.
- **Merging**: each entry is its own object. A new entry is written create-only, so two devices adding at once leave
  both; a change replaces the record under the store's revision check and, when another device got in first, reads
  it again and applies the same change to what it finds, so a rename on one device and a trash on another both
  stand. Two entries may share a name: no clock could say which is the real one. An entry whose `parent` is not a
  listed folder, or is on a loop two devices made by moving folders into each other at once, is at the top level.
- **Trash**: setting `deletedAt` is the whole delete. An entry stays in the bin 30 days from `deletedAt`, by the reading
  device's clock; after that it cannot be restored and a sweep may remove its record. A folder's trash sets the same
  `deletedAt` on what is in it that was not trashed already, so restoring the folder brings back exactly those.
  Removing a record never removes the file's versions: the app does that with `purgeFile`.
  A purge or sweep reads each record again just before removing it and keeps one that was restored or trashed again
  meanwhile. The store's delete is not conditional, so a restore that lands between that read and the delete is lost
  with the record.
- **Rekeying**: a new Files key takes the next `generation`. The key file is replaced first, holding the new key and
  the earlier ones under the account key; then every record is replaced under the new key, one at a time, under the
  revision check; then, once that pass has gone through every listed record without stopping and without leaving one
  under an earlier key that a device could open (a record in a later format, or older than the passing device's floor),
  the key file is replaced once more, under the revision check, holding only the new key. While such a record is left,
  the earlier keys stay, and the next pass that finds none drops them. A device holding the account key opens a record under
  any key in its key file, so a crash or a failed write before the last step loses nothing, and a later pass (a
  reseal, or the next rekey) finishes it and drops the earlier keys. When the last step finds the key file at another
  generation, another device rekeyed meanwhile and drops them itself; this one leaves the file alone. A pass never
  lifts a record older than the passing device's floor for it (see "Rollback").
  After the earlier keys are dropped, a record sealed under one of them opens on no device: whoever kept an old Files
  key, a removed device or a page the server served, can no longer write entries the account accepts. Two writes
  cannot be told from real ones, which is the limit of removing a key after the fact: a record the old key's holder
  wrote before the rekey, and one it slips in during the pass, which the pass lifts with the rest.
- **Adding during a rekey**: a device that holds the account key and has just added a record (a create-only write)
  reads the key file once more. When the generation moved past the key it sealed with, it writes its record again
  under the new key, under the revision check against its own write. Either that read sees the new key, or it ran
  before the new key was stored, and then the rekeying device's listing, which comes after, finds the record. That
  holds only on a store whose listing shows every write that finished before the listing began, which Tiamat Drive's
  does. **Limit:** Google Drive's listing can lag a write by seconds or more. There, an entry added on one device in
  the seconds a rekey runs on another can be missed by the pass and then opens on no device: it drops out of the list
  for good, while the file's versions are untouched. A session that holds only the Files key does not re-check, so an
  entry it adds after a rekey opens on no account device either.
- **Account key rotation**: after the new account key is in place, the rotating device finds the key file, and when it
  opens only under the retired account key (as it does after a rotation by a release that does not know it), makes a
  new Files key under the new account key and seals the list under it. A current device that finds the key file under
  a retired account key does the same, since the retired key may be a removed device's.
- **Skipped records**: a record in a later version, or one that does not open (another key, damage), is left out of a
  listing and counted; it is never overwritten, and a change to it stops with `update-needed` or `unreadable`.
- **Rollback**: a reader keeps, in its own storage and per account folder, floors it never lowers: the highest key
  file `generation` it has opened and the lowest key generation that newest key file held; the highest `counter` of
  each record (by id); and the highest `counter` of each file's head and history (by file id, see "Older versions and
  deleted files"). It raises a floor after a read it accepts and after each write. A key file whose `generation` is
  below its floor is `rolled-back`, checked before anything else is done with it, so a replayed one under a retired
  account key is refused and never replaced by a new Files key; a missing key file is `rolled-back` once a floor is
  kept. A key older than the lowest generation floor opens nothing, even when a key file the store hands back still
  holds it. A record, head or history whose `counter` is below its floor is `rolled-back`: a listing leaves the record
  out and counts it apart from the skipped ones, a sweep leaves it alone, and every call on it writes nothing. Equal is
  accepted, since a pass seals a record again with its counter unchanged. A floor counts from before the read, so a
  write the same device made meanwhile is not taken for a rollback. A writer stores `counter` at least one above its
  own floor as well as above what it read and its clock. There is no 90-day window as there is for documents, since a
  file id is random and never used again. A reader drops an id's floors when it removes the record or purges the file
  itself, and when a full listing no longer finds a record it last saw in the bin past its 30 days; a record that goes
  missing while listed keeps its floor, so a store that withholds it and later hands back an older copy is caught.
  Withholding itself is not caught. A newly paired device, and one that signs out, starts with no floors, and takes
  whatever the store hands it first.
- **Older releases**: they list `files-list/` and `keys/files-key.json` on a sealed store as names they cannot open and
  skip them, and treat nothing there as a document. A release that rotates the account key does not carry the key file
  to the new account key; see "Account key rotation" above.

## Web allow

A browser page opens the Files list when a phone that holds the Files key scans a code the page shows. The page names
no account: the phone that scans first brings its own. The account server carries the request and the answer and can
forge neither: the key and the secret that protect the answer reach the phone by camera, never through the server.

- **Request**: the page makes an X25519 key pair (`P`, the public half), a 16-byte secret `s`, a 16-byte request id, and
  a 32-byte read secret `r`. It holds the private key, `s` and `r` in memory for at most 2 minutes by its own clock, and
  drops the private key and `s` at the first grant it opens.
- **Id forms**: the request id is exactly 32 lowercase hex digits (`^[0-9a-f]{32}$`) everywhere: in the code's text form
  below, on every route, and in the MAC and HPKE bindings. A server and a phone reject any other form (uppercase,
  base64url, another length) before using it.
- **Read secret**: `readSecret` is `r` as 64 lowercase hex digits (`^[0-9a-f]{64}$`); `readHash` is SHA-256 over the 32
  raw bytes of `r`, also 64 lowercase hex digits. The page tells the server `requestId` and `readHash` when it starts,
  and `readSecret` on each poll; the server hex-decodes `readSecret`, hashes it and compares with `readHash` in constant
  time. `r` is not in the code and is not `s`, so the server never learns anything that makes a grant's MAC. It names
  no account, so nothing the page sends reaches anyone's phone.
- **Code**: `tw1.` then base64url (no padding) of 64 bytes: the request id (16), `P` (32) and `s` (16). It is not a
  link. A reader that finds `tw` and a number above 1 before the dot reports `update-needed` and does nothing else;
  anything that is not `tw`, a number from 1 and a dot, or a version 1 body that is not exactly those 64 bytes, is not
  a web allow code.
- **Phone, claim first**: the app reads the request id from the code locally (`webAllowRequestId`), without unlocking,
  and claims it at the server with its own token. The server binds the request to that account (the first claim wins)
  and answers; the id the server confirmed is the phone's `pending` request. The phone then needs its own unlock
  (biometric or PIN), seals the 32-byte Files key to `P` with HPKE (see "HPKE" under "Pairing") in base mode, with
  `info` and associated data both `fields('keepwell web-allow', 1, requestId, accountId)` (the MAC fields rule of
  "Pairing"), and answers. `accountId` is the phone's own account id.
- **Grant**: `{v, accountId, enc, sealed, mac}`, `v` 1 and `accountId` a string of 1 to 256 characters; the rest is
  base64url: `enc` is HPKE's `enc` (32 bytes), `sealed` the sealed key. The MAC key is HKDF(`s`, info
  `keepwell web-allow v1 mac`) and the tag is HMAC-SHA-256 over the fields `web-allow grant`, `1`, requestId,
  accountId, `enc` and `sealed`, each as the text sent. The phone posts it to `/v1/web-allow/<requestId>/grant`.
- **Page**: it takes `accountId` from the grant and learns it only from a grant whose MAC holds. It checks `v`, then
  `accountId`'s form, then the MAC, then opens the seal with `accountId` in the binding, and takes the key only when it
  is 32 bytes. It then reports both the key and the account, and shows the account to the person: a bystander who scans
  first with their own phone produces a valid grant for their own account, and the account named is the only sign of it.
  A grant that fails any check is skipped and the page keeps waiting, as pairing does, since a forged grant may sit
  beside the real one and `s` is 128 bits. A grant with `v` above 1 is `update-needed` for the page.
- **Failures on the phone**: a scan that is not a web allow code, or whose request id differs from a valid pending one,
  is a failure. Three failures in an hour block web approvals on that phone for an hour; a blocked phone asks nothing
  of the person. These are not failures and are refused without counting: declining the unlock; a code in a later
  version; and a phone with no valid pending id (none claimed yet, or one not in the id form above, `not-claimed`), since
  that is the app's state and not a wrong scan.
- **Scanned and the server routes**: the page learns that a phone claimed only from the server's poll answer. The page
  treats it as text and opens nothing until a MAC holds. The routes belong to the account server's own document; the
  names this library depends on are `readSecret`, `readHash`, `requestId`, `accountId` and the grant above.

Vectors, with bad grants and codes, are in `test/vectors/webAllow.json`. A port reads the code, answers it, and checks that
the page's key derived from `pageSeed` opens the grant; the grant in the file must open, and each bad one must not.

## Sharing files

A file on Tiamat Drive is shared by handing out its file key ("Files" above) through the account server, which
stores the key only in envelopes it cannot open and serves a share's holder nothing but `files/<fileId>/`.

- **Head**: `files/<fileId>/head` names the current version. It holds byte `1`, the 16-byte key id of the file key it
  is sealed under (in the clear, so a reader holding several keys picks the right one), a random 12-byte nonce, then
  AES-256-GCM under HKDF-SHA-256 of the file key (empty salt, info `keepwell file v1 head`) of the UTF-8 JSON
  `{"version","counter"}`, with associated data the MAC fields `head`, `1`, fileId, key id. `counter` is a whole
  number above the head it replaces and above the writer's clock in ms. A head is replaced with the store's revision
  check, so two devices switching it at once leave one winner.
- **Sharing key**: an account's X25519 key pair is RFC 9180 DeriveKeyPair (DHKEM(X25519, HKDF-SHA256)) of
  HKDF-SHA-256 of the account key (empty salt, info `keepwell share v1 key`). Every device holding the account key
  has it, and a rotation replaces it; a device publishes the public key, base64url, at `PUT /v1/share-key`, and opens
  envelopes sealed before a rotation with the key derived from each retired account key.
- **Account envelope**: the UTF-8 JSON `{"format":1,"kind":"account","keyId","to","enc","sealed"}`. `to` is the
  recipient's public key; `enc` and `sealed` (base64url) are HPKE base mode (the suite in "HPKE" above) to it, info
  `keepwell share v1`, of the 32-byte file key, with associated data the MAC fields `share`, `1`, fileId, key id, `to`.
- **Link envelope**: `{"format":1,"kind":"link","keyId","nonce","sealed"}`: AES-256-GCM under HKDF-SHA-256 of a
  random 32-byte link key (info `keepwell link v1`) of the file key, associated data the MAC fields `link`, `1`,
  fileId, key id. The link is the app's link base with the share id appended to its path and the link key, base64url,
  after `#`, which browsers never send to a server.
- **Owner copy**: a link share also stores `{"format":1,"account","nonce","sealed"}`: AES-256-GCM under HKDF-SHA-256
  of the owner's account key (info `keepwell share v1 owner copy`) of the link key, associated data the MAC fields
  `owner copy`, `1`, fileId, `account` (the account key's id), so any of the owner's devices can show the link again
  and re-seal it.
- **Recipient copy**: an account share also stores `{"format":1,"account","nonce","sealed"}`: AES-256-GCM under
  HKDF-SHA-256 of the owner's account key (info `keepwell share v1 recipient copy`) of the recipient's public key as
  UTF-8 base64url, associated data the MAC fields `recipient copy`, `1`, fileId, `account`, the share id, the recipient's account
  id. It is stored by a `PUT` right after the share is made, since it names the share's id. It is the key the owner's
  device sealed to when sharing. A re-seal goes only to that key, and only while the server still lists the same key
  for the recipient; otherwise the share is reported and keeps the old file key.
- **Card**: `files/<fileId>/card` says what a shared file is, so whoever opens a share sees its name and size before
  any chunk. It holds byte `1`, a random 12-byte nonce, then AES-256-GCM under HKDF-SHA-256 of the file key (empty
  salt, info `keepwell share v1 card`) of the UTF-8 JSON `{"name","type","size","from"}`, with associated data the
  MAC fields `card`, `1`, fileId, key id, and is at most 4096 bytes. `name` is 1 to 255 bytes
  as UTF-8, with no `/` or `\`, and is neither `.` nor `..`; `type` is a media type with no parameters; `size` is the
  file's bytes; `from` is the sender's own name for themselves, 1 to 64 code points, or null. Neither `name` nor
  `from` holds a code point of the general categories Cc, Cs, Co, Zl or Zp (controls, lone surrogates, private
  use, line and paragraph separators), nor one of Cf (format characters such as direction overrides,
  zero-width space and U+FEFF) other than the joiners U+200C and U+200D, which emoji and several scripts are written with. A
  reader treats a card that fails any of these as absent, shows `name` and `from` as text only, and never takes
  `from` as proof of who sent the file: anyone holding the file key can write a card. A file need not have one. A
  card is replaced in place with the store's revision check, and a move to a new key seals it again after the head
  is switched.
- **Sharing in one step**: a device makes the file id, version id and file key, asks the server for the link share,
  then writes the card and a head naming the version, and only then uploads the chunks and the index. The link is
  therefore good before the upload ends: a reader that finds the head but no index waits and asks again
  ("Downloading through several routes"). If the card or the head cannot be written, or the sender stops before they are, the device deletes the share.
  Since the index is written last, a reader gets no bytes of the file until the upload has ended.
  A share made this way is a transit share ("Share server API") unless the sender keeps the file.
- **Revoking**: deleting the share stops the server serving it at once. The owner's device then uploads the current
  version again under a new file key, read and written one chunk at a time with the old chunk size, re-seals every
  remaining envelope to it (an account envelope to the key in its recipient copy, a link envelope under the link key from the owner copy, whose copy moves to the
  current account key), switches the head, and removes the old version. A reader whose head names a key id other
  than its file key's opens the share again for the new key.

### Pinned sharing keys

A person's sharing key comes from the account server (`POST /v1/share-key/lookup`), so the first share to an email
trusts the server's answer, and every later one is held to it:

- **The file**: `share-keys/pins.json` in the account folder, UTF-8 JSON `{"format":1,"account","nonce","sealed"}`.
  `account` is the id of the account key it is sealed under; `sealed` (base64url) is AES-256-GCM under HKDF-SHA-256
  of that account key (empty salt, info `keepwell share pins v1`), with the 12-byte `nonce` and associated data the
  MAC fields `share pins`, `1`, `account`, of the UTF-8 JSON `{"counter","pins":[{"email","account","key","at","checked"?}]}`.
  `email` is the address trimmed and in lowercase, as the account server keeps it; `account` the person's account id
  and `key` their sharing public key, both as the lookup gave them; `at` the epoch ms the pin was made; `checked`,
  when present, `{"at","mine"}`: the epoch ms the user marked the safety code checked and this account's own sharing
  public key in that code (see "Safety codes"). A reader takes a `checked` that is not that shape as absent, and a
  writer keeps it on the pin until the pin's key changes; `counter` a
  whole number above the file it replaces. The file is replaced with the store's revision check, and a writer that
  loses reads it again. The device that rotates seals it again under the new key; a file still under a retired key opens only
  as the one this device last read (see "What a device remembers").
- **Holding to a pin**: before a share to an account (`shareWithAccount`) or an invite to a shared collection
  (`create`, `invite`) seals anything to the key a lookup gave, the device reads the pins. An email with no pin is
  pinned to the account and key given. One whose pin names both is shared with. One whose pin differs in either
  rejects with `key-changed`, carrying the pinned and the offered key, and nothing is sealed or sent. Only the app's
  explicit `acceptNewKey`, with that pair, moves the pin; it refuses with `conflict` when the pin is no longer the
  pinned key it names.
- **What a device remembers**: the highest `counter` it read or wrote, in its own storage. A file with a lower one,
  or no file once it has seen one, rejects with `rolled-back`. A file that does not open under the account key or a
  retired one rejects with `unreadable`, as does one under a retired key whose `counter` is not the one this device
  last read, and a `format` above 1 with `update-needed`.
- Sends to a trusted account ("Direct sends") need no pin: they are sealed under a key the two accounts share, never
  one the server hands over.

### Safety codes

Two people compare a safety code to check that each device holds the other's real sharing key. A device makes it
from its own current sharing public key and the key pinned for the person (`safetyCode`), or the offered key of a
`key-changed` error (`keyChangeSafetyCode`); the person's device makes the same code from the two keys the other way
round.

- **A half**, for one sharing public key `K` (the 32 bytes the 43 characters of base64url decode to): `h` =
  SHA-512(UTF-8 `keepwell safety code v1` ‖ `K`), then 5200 times `h` = SHA-512(`h` ‖ `K`). Bytes 0 to 29 of the last
  `h` make six groups of five bytes; each group read as a big-endian 40-bit number, modulo 100000, written as five
  digits with leading zeros. The half is the six groups joined, 30 digits.
- **The code**: the two halves sorted as strings, lowest first, joined, and split into 12 groups of five digits with
  one space between groups. Equal halves (one key twice) are allowed.
- **Checked**: `markSafetyCodeChecked` sets `checked` on the pin ("Pinned sharing keys") only while the pin is still
  the key in the code and this account's sharing key is still the one in it; otherwise it rejects with `conflict`.
  A code carries `checkedAt` only while `checked.mine` is this account's current sharing key.

| Keys | Halves | Code |
| --- | --- | --- |
| `AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8`, `ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8` | `692070713480072665124136136167`, `198965665289711424311335329651` | `19896 56652 89711 42431 13353 29651 69207 07134 80072 66512 41361 36167` |
| `AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8`, `__________________________________________8` | `692070713480072665124136136167`, `081867594114197741735653561865` | `08186 75941 14197 74173 56535 61865 69207 07134 80072 66512 41361 36167` |

The vectors are also in `test/vectors/safetyCode.json`.

### Share server API

On the account server, signed in with a Tiamat Drive access token except where noted:

| Call | Does |
| --- | --- |
| `PUT /v1/share-key` `{publicKey}`, `GET /v1/share-key` | This account's sharing public key. |
| `POST /v1/share-key/lookup` `{email}` | `{accountId, publicKey}`, or 404 for no account and for one with no key alike. Rate limited per account. |
| `POST /v1/shares` `{fileId, kind, recipientId?, envelope, ownerCopy?, expiresAt?, maxOpens?, transit?}` | `{id}`. `ownerCopy` is the owner copy of a link or the recipient copy of an account share; a link needs it, and answers 403 `links_off` while links are off. `expiresAt` is the time in milliseconds the share ends by itself; a link always has one, the server's default when none is sent, and the server refuses one further off than its longest. `maxOpens` is how many times a link's envelope may be read. `transit: true` marks the stored file as kept only for this share: the server deletes it when the share is revoked or after it ends, unless another share of the file still works. 429 `too_many_links` and `link_rate` are the limits on links an account holds and makes in a day. |
| `GET /v1/shares[?fileId=]` | The owner's shares, with each recipient's email and current public key, `blocked`, `expiresAt`, `maxOpens`, `opens`, `receivedAt` and `transit`. An ended share stays listed for 30 days. |
| `PUT /v1/shares/<id>` `{envelope, ownerCopy?}` | The owner re-seals a share. |
| `DELETE /v1/shares/<id>` | The owner revokes a share. |
| `GET /v1/shares/inbox` | Shares to this account that have not ended, with the owner's email and `expiresAt`. |
| `GET /v1/shares/<id>` | `{id, fileId, kind, envelope, expiresAt}`. A link needs no sign-in; an account share answers its recipient and owner. Each read of a link's envelope by anyone but its owner counts as one open. |
| `GET /v1/shares/<id>/o/<name>` | One object under `files/<fileId>/`, as the store serves it. |
| `POST /v1/shares/<id>/received` | The receiver has the whole file. The server notes the time, once, for the owner to see; nothing is deleted. A link needs no sign-in. |
| `POST /v1/shares/<id>/report` `{reason, detail?}` | Reports a share to the people who run the server. A link needs no sign-in; an account share is reported by its recipient, signed in. Any other report is answered the same and not kept. |

A share the reader may not see and a revoked one answer 404. A share that is there but lacks the object asked for
answers 404 with `{error: "no_object"}`, so a reader can tell an object still being uploaded from a share that is
gone without reading the envelope again, which would spend an open. A share past its end time or its opens answers
410; a share taken down under the copyright policy answers 451.

### Downloading through several routes

A file version can be read from more than one place at once, since every object is checked under the file key
before it counts: the head by its seal and its file id, the index by its seal, and each chunk by the tag in its
name and its seal. `downloadFile` takes its routes in order and, for each object, uses the first route that hands
over bytes that pass.

- A route other than the last is first asked for `head` and given `probeMs` (1500 ms) to answer, then `readMs`
  (30 s) for each object. The last route has no deadline but its own.
- A route that does not answer, fails, or hands over bytes that do not pass is left alone for `retryMs` (15 s),
  doubling up to eightfold while it keeps failing. When every route is down they are all asked again.
- An object no route hands over is asked for again every 2 s for up to `waitMs` (2 minutes), since a sender may
  still be uploading it. The last round asks every route, down or not. An object for which every route handed over
  bytes that do not pass is `unreadable` at once.
- A head with a counter below the caller's `minCounter` does not pass, so a route cannot serve an earlier version
  as the current one to a caller that has seen a later one.
- A chunk is written once, at `n * chunkBytes`, so a download is resumed by naming the version and the chunks
  already written.
- `not-shared` and `taken-down` from any route, an abort, or a failed write end the download at once, reads in
  progress included.

### Nearby route

While a sender shows a link as a QR code, its device can serve the file's objects on the local network, so a receiving
app nearby reads them there first, with or without the internet. Anyone holding the link holds the file key and could
seal a head or index of their own and answer at the sender's address, so the objects that choose what is read are
signed by a P-256 key the sender's device makes for the occasion and keeps only in memory.

- **QR link**: the share link with `.` and a hint after the link key, both after `#`: `<base><shareId>#<linkKey>.<hint>`.
  The hint, base64url, is byte `1`, the first 16 bytes of SHA-256 of the signing public key (uncompressed, 65
  bytes), then one to four addresses, each a length byte (4 or 16), the IPv4 or IPv6 address, and the port as two
  bytes, high first. A reader of a hint whose first byte is above 1 says `update-needed`; one with anything else
  wrong, or bytes after the last address, refuses the link. A reader that only goes online ignores the hint, though
  readers of keepwell 0.8 and before refuse a link that has one. The QR link names local addresses and so is shown
  in person; the link sent online has no hint.
- **Requests**: `GET http://<address>:<port>/keepwell-nearby/<shareId>/<object>` with `Authorization: Bearer
  <access>`, where `access` is the first 16 bytes, base64url, of HKDF-SHA-256 of the link key (empty salt, info
  `keepwell lan files v1 access`). Anything else is answered 404, as is an object the device does not have yet; a
  source the device cannot read is answered 500, and read again on the next request.
  `OPTIONS` is answered for a browser's preflight, allowing `Authorization` and private network access.
- **Objects**: `share`, the UTF-8 JSON `{"fileId","envelope"}` with a link envelope ("Sharing files") the device
  seals itself; `head`, sealed by the device naming the version and counter of the head it wrote to the store;
  `card`; `<version>/index`, answered once the device has the chunk tags from the source; and
  `<version>/<n>.<tag>`, sealed from the source when asked for, under a new nonce. A chunk's name and plaintext are
  those the upload writes, so a download takes chunks from either route.
- **Signature**: `share`, `head`, `card` and the index carry `X-Keepwell-Key` (the public key, base64url) and
  `X-Keepwell-Signature` (64 bytes, r then s, base64url): the device signature (the `keepwell device v1 signed`
  prefix, as for a device's roster key) over the MAC fields `lan files`, `1`, the share id, the object's name, and
  the SHA-256 of its bytes in hex. A reader refuses one whose key does not hash to the hint or whose signature does
  not verify, and so learns the file id and key from the device alone. A chunk is checked by the index, as on any route.
  A reader asks each address in turn until one hands over bytes that pass, since anything can answer at a local
  address; a 404 is unsigned, so `not-shared` from nearby says nothing of the share online.
- A web page cannot reach a device on the local network, so a receiver with no app uses the web route only.

## Shared collections

A shared collection is a folder, Space or playlist that one account shares with other accounts, to read or to edit.
It lives on Tiamat Drive under the owner's account, apart from the account's own files. Every name below is inside the
collection. This section holds the formats and the checks; the server routes come with the account server. Vectors
are in `test/vectors/collections.json`.

A collection's id is 16 random bytes in lowercase hex. An account is named by its id on the account server, 1 to 64
of letters, digits, `_` and `-`. A number (a `generation`) is a whole number from 1, under 2^53 - 1. Signatures are
device signatures (see "Account key") by the key named, which is never a device's own. The collection has three keys,
made on the owner's device:

- **Owner key**, a P-256 key pair held only by the owner's account. It signs the record. The owner's account pins its
  public half when it makes the collection, and a guest's account when it first takes a record ("Pinned
  collections"); neither takes a record signed by another key, so nobody holding the write key, a removed editor
  included, can sign the next change of keys or people.
- **Reading key**, 32 random bytes, numbered. Its id is the first 16 bytes, in lowercase hex, of HKDF over the key
  with info `keepwell collection v1 id`. Owner, editors and viewers hold it. A new one is made whenever someone is
  removed.
- **Write key**, a P-256 key pair, numbered. Owner and editors hold the private half; the record carries the public
  half, so the store and every reader can check. A new one is made whenever an editor is removed or made a viewer.

### Record

`record/<generation>`: `{format, id, generation, owner, reading, earlier, writing, people, kept, signature}`, `format`
1, written create-only by the owner. `owner` is `{account, key}`, the owner's account and the owner key's public half
(the uncompressed point, base64url). `reading` is `{generation, keyId}` and `writing` `{generation, key}`, each
numbered at most the record's own generation. `earlier` is `{nonce, sealed}`: every earlier reading key, each as
its generation (8 bytes, big-endian) then the key, under AES-256-GCM with the key HKDF(current reading key, info
`keepwell collection v1 earlier`) and associated data the MAC fields `collection earlier`, `1`, id, reading
generation, keyId; each is numbered under the current one. `people` is at most 50 `{account, role, to}`, ordered by
account, the owner not among them: `role` is `view` or `edit`, and `to` the sharing public key ("Sharing files") the
owner sealed to. `kept` is at most 10,000 hashes, ordered and without repeats, of entries taken under earlier write
keys (below). `signature` is the owner key's over the MAC fields `collection record`, `1`, id, generation, owner's
account and key, reading generation and keyId, earlier's nonce and sealed, writing generation and key, the count of
`people` and each one's account, role and to, the count of `kept` and each hash.

A device takes the record with the highest generation that checks against the owner key it remembers, and none below
the generation it last took (its **floor**). A record follows the one before only by the same owner, a higher
generation, and keys that do not move back: a reading or write key keeps its number only with the same id or public
key. The format is strict: a record in a later `format` stops that collection with `update-needed`.

### Grants

`grants/<generation>/<account>`: `{format, id, generation, role, to, enc, sealed}`, `format` 1. `role` is `view`,
`edit`, or `owner` for the owner's own account. `sealed` is HPKE base mode (see "HPKE") to `to`, info
`keepwell collection v1`, with associated data the MAC fields `collection grant`, `1`, id, generation, role, to,
and `enc` its `enc`. Sealed inside is the UTF-8 JSON `{owner, reading, writing, ownerD, invite}`: `owner` the owner
key's public half; `reading` `{generation, key}`; `writing` `{generation, d, key}` for an editor and the owner, absent
for a viewer; `ownerD`, the owner key's private scalar, only in the owner's own grant. A private scalar is taken only
when it signs for its public half. `invite`, when present, is `{from, name, kind, count, signature}`: `from` the
owner's name for themselves or null, held to a card's `from` rules ("Sharing files"); `name` held to a card's `name`
rules; `kind` `folder`, `space` or `playlist`; `count` a whole number from 0; `signature` the owner key's over the MAC
fields `collection invite`, `1`, id, generation, role, to, from (empty for null), `1` or `0` for whether there is a
from, name, kind, count. A grant whose invite does not check opens as nothing.

A device opens its grant with its account's sharing key, or one from a retired account key, and takes it only with a
record that checks against the grant's owner key, at or above the grant's generation, whose current reading key has
the grant key's id, whose current write key is the grant's for an editor, and which lists the grant's `to` with the
grant's role. It then pins the owner key and the record's generation as the floor ("Pinned collections"). A grant for
a collection the account has pinned is taken only when its owner key is the pinned one and with a record that checks
against that key at or above the floor, so a grant naming another owner key changes nothing. An `owner` grant is
taken only for a collection the account has pinned: the owner pins its own key when it makes the collection, and base
mode lets anyone seal a grant to the sharing key. A collection made before pins were kept in the account's folder has
none, and nothing on the device or the store vouches for its owner key. `adopt(id)` is the one step that pins it: it
takes an `owner` grant for an unpinned collection only when the record lists this account as the owner and checks
against the grant's owner key, and an app calls it once the user has confirmed the collection is theirs. A grant in a
later `format` is left out.

### Pinned collections

- **The file**: `share-keys/collections.json` in the account folder, sealed as `share-keys/pins.json` is ("Pinned
  sharing keys") but under HKDF info `keepwell collection pins v1`, with associated data the MAC fields
  `collection pins`, `1`, `account`, of the UTF-8 JSON `{"counter","collections":[{"id","ownerKey","floor","at"}]}`.
  `id` is the collection's; `ownerKey` the owner key's public half as the record carries it; `floor` the highest
  generation the account has taken; `at` the epoch ms of the first pin. It is replaced with the store's revision
  check, and a writer that loses reads it again.
- **Pinning**: the owner pins its own owner key at generation 1 when it makes the collection, before the collection
  is stored. A device taking a record raises the floor to its generation. A guest with no pin pins the owner key of
  the first record it takes. A pin is never taken off, by a decline, a leave, a deletion, or a listing that leaves
  the collection out.
- **What a device remembers**: the highest `counter` it read or wrote, in its own storage; a file with a lower one,
  or no file once it has seen one, rejects with `rolled-back`, one that does not open with `unreadable`, and a
  `format` above 1 with `update-needed`. A pin an app kept itself (the deprecated `pins` option) counts as well: the
  floor is the higher of the two, and two that name different owner keys reject with `unreadable`.
- **After a rotation**: a device takes a pin file sealed under a retired account key only when its `counter` is the
  highest this device has read or written; the device that rotates seals both files again under the new key, so a file
  written under a retired key afterwards is refused with `unreadable`, as a removed device's write is everywhere else.
- **Entries taken**: an owner's device keeps, in its own storage, the hashes of the entries it took in collections
  the account owns and that `kept` does not list yet, at most 10,000 per collection. A new write key's record lists in
  `kept` the union of the earlier `kept`, the entries the store lists then, and those. An editor's device keeps none.
- **People**: an owner's change lists the people the owner asked for. An account the server reports as declined or
  left stays listed until the owner takes it off; asked again, it is taken off and then listed again, since the
  server keeps a listed account's answer.

### Entries

`e/<hash>`: the UTF-8 JSON `{format, id, w, r, nonce, sealed, signature}`, `format` 1, where `hash` is the lowercase
hex SHA-256 of exactly these bytes. `w` is the write key's number and `r` the reading key's. `sealed` is the body, at
most 64 KiB, under AES-256-GCM with the key HKDF(reading key, info `keepwell collection v1 entry`), nonce `nonce`, and
associated data the MAC fields `collection entry`, `1`, id, w, r. `signature` is the write key's over the MAC fields
`collection entry`, `1`, id, w, r, nonce, sealed, with the lower of the two `s` values that verify (`s` at most
half the group order). An entry has one encoding: exactly these fields in this order, as `JSON.stringify` writes
them, with no space and no byte order mark, and the signature base64url with no padding. So the store cannot copy an entry under a second
name. An entry is only ever created, never replaced, so no editor can rewrite another's.

A reader takes an entry when its bytes hash to its name and are its one encoding, its id is the collection's, its `r` is at most the current
reading generation, and either `w` is the current write generation and the current write key signed it, or `w` is
lower and the record's `kept` lists its hash. So a key change lists the entries already taken, and a removed editor's
old write key counts for nothing new. An entry in a later `format` is left out.

### Writes

Every write to an object of the collection, by owner or editor, carries the write key's signature over the MAC fields
`collection write`, `1`, id, write generation, op (`put` or `delete`), name, hash (lowercase hex SHA-256 of the body
for `put`, empty for `delete`), and rev (the revision it replaces, empty for a create). The store takes it only when
the signature is the current write key's, the body it receives hashes to `hash` (checked as the body streams in,
and the write dropped if it does not), and the name is an object's: slash-separated
parts of letters, digits, `.`, `_` and `-`, none starting with `.`, at most 512 characters, the first not `record` or
`grants`. An entry's write is a create whose hash is its name's. The signature covers the revision replaced, so a
captured write cannot be played again over a later one.

### What collections do not hold against

- **The first share trusts the server for the email.** The owner seals to the key the server lists for the guest,
  and a guest takes the owner key from its first grant; whoever controls the server can stand in on either side
  before that. A device of an account that has pinned the collection holds to the pin; only the account's first
  device to take it trusts the server's answer. A device that never saw the pin file can be handed an account
  folder without it.
- **A removed person keeps what they had**: every key and every body they could open before. They get nothing later.
- **The server can withhold**: hide new entries or grants, or serve a record no later than the device's floor.
- **An editor can hand keys on** with other software, and can replace or delete files (not entries) in the
  collection.

## Trusted accounts

An account keeps a list of who may send it files and who it can send to, for direct sends. Being trusted is one-way
and each side's own choice. Nothing is addressed by email: an account is reached only through a token it handed out.

- **Entries**: on the account server (`/v1/trust`, see tiamat-account's README), each with an id, a kind and a sealed
  part. A `sender` entry lets the account it names send here; the server also keeps the SHA-256 of its token, in hex,
  to find the entry when a send arrives. A `destination` entry lets this account send there and is not tied to the
  other account by anything the server sees.
- **Token and pair key**: when Ben lets Ana send to him, his device makes a random 32-byte token and a random 32-byte
  pair key, stores a sender entry, and passes both to Ana in the exchange below. Ana's device stores them in a
  destination entry. A send carries the token; the file key in it is sealed under the pair key.
- **Entry ids**: the first 16 bytes, as hex, of HKDF-SHA-256 of the token (empty salt, info `keepwell trust v1 sender
  id` or `keepwell trust v1 destination id`). The labels differ so the two accounts' ids for one grant do not match,
  and saving the same grant twice is one entry.
- **Sealed part**: the UTF-8 JSON `{"format":1,"account","nonce","sealed"}`: AES-256-GCM under HKDF-SHA-256 of the
  account key (info `keepwell trust v1 entry`) of `{"name","pairKey","token"?}` (keys base64url), with associated
  data the MAC fields `trust entry`, `1`, the entry id, the kind, `account` (the account key's id). `token` is present
  in a destination and absent in a sender. `name` is the name this account saved the other under, held to the rules
  of a card's `from` ("Sharing files"). An entry that fails any of this is left out of the list, except that one
  sealed in a newer `format` rejects the whole list with `update-needed`. Entries sealed under
  a retired account key open with it; a rotation does not re-seal them.
- **Exchange**: a code is 16 random bytes, base64url (22 characters), shown as a QR code or passed by message. From
  it, HKDF-SHA-256 (empty salt) gives the exchange id (info `keepwell trust v1 exchange id`, first 16 bytes as hex)
  and its key (info `keepwell trust v1 exchange`, AES-256-GCM). The server holds the id, never the code, so it
  cannot read or forge a message. The maker leaves `hello`; whoever joins answers in `b`, the maker in `a`. Each
  slot is written once, `a` and `b` only while `hello` is there, and the exchange ends 24 hours after `hello`. The
  server takes a `hello` for an id once ever, so an ended code cannot be greeted again. A
  grant whose `expiresAt` has passed when it is read is not saved. A message is `{"format":1,"nonce","sealed"}`,
  AES-256-GCM under the exchange key of `{"name","grant"}` with associated data the MAC fields `trust exchange`, `1`,
  the exchange id, the slot. `name` is what the writer calls itself. `grant` is null, or `{"token","pairKey",
  "expiresAt"}` letting the reader send to the writer until `expiresAt` (epoch ms, or null for no end). `hello`
  never carries a grant, so seeing a code is not enough to be let in: its maker still chooses after reading who
  answered.
- **Removing** an entry deletes it on the server at once. A removed sender's token then finds nothing, and a send to
  it is answered as any other ("Direct send", to come).
- **What it does not hold against**: whoever holds a code can answer it as anyone. The name in a message is that
  person's own claim, so an app shows it as such, and the code is handed to one person, in person or by a channel
  the two already trust.

## Direct sends

A file on Tiamat Drive is offered to an account that trusts this one ("Trusted accounts"), through the account
server, which learns neither the file's name nor its key and cannot tell the sender whether the offer reached anyone.

- **Offer**: the UTF-8 JSON `{"format":2,"kind":"direct","keyId","nonce","sealed"}`, version 2 of the `share`
  format. `sealed` is AES-256-GCM under HKDF-SHA-256 of the pair key from the destination entry (empty salt, info
  `keepwell direct v1 offer`) of `{"fileKey","name","type","size"}` (`fileKey` base64url), with associated data the
  MAC fields `direct`, `2`, fileId, `keyId` (the file key's id), and the id of the recipient's sender entry for this
  grant ("Trusted accounts": HKDF of the token, info `keepwell trust v1 sender id`), which the sender works out from
  the token it holds. `name` and `type` follow a card's rules ("Sharing files"), and `size` is the file's bytes. A
  reader leaves out an offer that does not open, whose file key's id is not `keyId`, or that fails any of these.
- **Sending**: `POST /v1/sends` `{token, fileId, offer, expiresAt?}` with the destination's token, base64url. The
  server finds the recipient's sender entry by the token's SHA-256; for a token it does not know it keeps the send
  the same way with no recipient and answers alike. A send ends at `expiresAt`, by default 7 days on and at most 30.
- **Receiving**: `GET /v1/sends/inbox` lists waiting offers, each with the id of the sender entry it came through.
  The recipient opens it with that entry's pair key and shows "Accept file from" the name it saved, with the file's
  name, type and size, and nothing else: no object is fetched before `POST /v1/sends/<id>/accept`, and the server
  serves `GET /v1/sends/<id>/o/<name>` (an object under `files/<fileId>/`) only after it. `DELETE /v1/sends/<id>`
  declines or lets go, and for the sender withdraws. An offer goes once its sender entry is removed or ends.
- **Reporting**: `POST /v1/sends/<id>/report` `{reason, detail?}`, with the reasons and limit of a share's report,
  lets the recipient report a send that has not ended and that it has not declined or let go. Any other report is
  answered the same and not kept, and the sender is not told.
- **What the sender sees**: `GET /v1/sends` lists its sends that have not ended, and nothing of who has them or
  whether they were taken. The server keeps trusted entry ids and token hashes unique only within each
  account and never delivers a send to the sender's own entries, since the sender can work out both from the token:
  otherwise saving them in its own list would show, by a clash, whether the recipient still holds its entry.
- **Own devices**: a send to the account's own other devices goes by handoff, which asks nothing.
- A direct send carries the file key at the time it was sent: moving the file to a new key ends what it can read.

## Membership

An account starts with no membership: every paired device is equal, and nothing in `members/` exists. A device
founds one, and from then on each member has a role and a record signed by the member that admitted it. Membership
decides who may let devices in and cut them off (see Pairing into a membership); it does not yet decide what a
device can read: a paired device that is not a member still holds the account key and reads and writes as before,
and a store asks whether a device is a member only once the founder locks it (see "Store lock"). A client that does not know membership, the Swift
and Kotlin ports among them, never reads or writes `members/`, and cannot pair into an account that has one.

### Roles

`founder`, `admin`, `sub-admin`, `basic`, in that order. A member signs records only for roles below its own: the
founder for `admin`, `sub-admin` and `basic`, an admin for `sub-admin` and `basic`, a sub-admin for `basic`. A member
changes or renews only a member whose present role is below its own, and never itself, so two members can never act
on each other. There is one founder.

### Records

A record is a JSON file. The founder's is at `members/founder.json`. Every other record is at
`members/device-<device>.<by>.json`, where `<device>` is the member and `<by>` the member that signed it, so a
member can hold several records, one from each signer, and no signer can write over what another signed. Device
ids here are 1 to 64 of the characters `a-z`, `0-9`, `_` and `-`; a file whose name or content has any other is
not a record.

```
{format: 1, group, deviceId, sig, name, role, by, version, joinedAt, issuedAt, validUntil, signature}
```

- `group`: 32 lowercase hex characters, 16 random bytes made at founding. Every record of the membership carries it.
- `deviceId`, `sig`: the member's device id and its public signing key (see "Account key", Files).
- `name`: the device's roster name when the record was signed.
- `role`: one of the four roles. `by`: the signer's device id; the founder's record names the founder.
- `version`: a whole number from 0 to 2^53 - 2, which removals are measured against. A signer sets it to the
  largest of: its clock in epoch ms; the removal floor it holds for the device in the role the record gives (see
  Removal); one more than the version of its own earlier record for the device; and one more than the highest
  version among the other records that check for the device, leaving out any numbered more than 366 days past its
  clock. The founder's own record takes only the clock and one more than its earlier version. When the result
  would pass 2^53 - 2 no record can be written: the device id can no longer be given that role.
- `joinedAt`: epoch ms of the member's first admission, kept when a record is signed again for the same `sig`.
  `issuedAt`: epoch ms of this signing. `validUntil`: epoch ms after which the membership has lapsed. All three are
  whole numbers by the signer's clock. `issuedAt` is at most `validUntil`, and `validUntil` at most 366 days after
  `issuedAt`.
- `signature`: the signer's device signature, base64url, over the MAC fields `member`, `1`, group, deviceId, sig,
  name, role, by, version, joinedAt, issuedAt and validUntil.

The founder's record carries five more members, `code`, `codeNonce`, `codeSealed`, `n` and `handover` (see Founder
code), and its signature is over the same MAC fields followed by those five in that order. A file at
`members/founder.json` without them is not a record.

Beside the signature, and not covered by it, the founder's record carries its **binding** to the account: `boundKey`,
the account key's id, and `bound`, base64url of HMAC-SHA-256 under the key HKDF-SHA-256 of the account key with info
`keepwell founder bound v1`, over the MAC fields `member founder bound`, `1`, boundKey, group, deviceId, sig, code and
n. Every device that writes the founder's record binds it under the account key it holds. A record bound under an
earlier key, or without a binding, as a version before this one writes it, is still a record.

### Checking

A device keeps, in its own storage, an **anchor**: the `group`, the founder's `sig`, and the founder's `code`,
`codeNonce`, `codeSealed`, `n` and `handover`. The founding device sets it. Any other device takes it from the first
`members/founder.json` it reads that has role `founder`, names itself in `by`, is signed by its own `sig` and is bound
under the account key the device holds; one that is not bound under it is passed over, so whoever can write the
folder without the account key cannot plant a founder. Afterwards the anchor changes only as Founder code says, and
the binding plays no part.

A device that holds an anchor and finds the folder's founder's record checking, but not bound under the account key
it holds, binds it again and writes it back over the revision it read: a record written by an earlier version, or
bound under a key since replaced, then reads as found on a device that reads it first. Each renewal does this, and so
does the device that finishes a key change, once it holds the new key.

A device founds a membership only while the folder holds no founder's record signed by its own `sig`, not counting
one whose `boundKey` is the account key's id and whose `bound` does not verify under it: that one was made without the
key. A record without a binding, or bound under another key id, stands in the way only when the account vouches for
its founder: the roster entry at `devices/<deviceId>.json` for the record's `deviceId` carries the record's `sig` with
a `sigMac` that verifies under the account key (see Signing key), or the device founding pinned that `sig` for that
device id (see Pins). A real founding is made by a device of the account, whose entry carries its signing key, and a
rotation signs that key again under the new account key; whoever can only write the folder can make neither.

The founder's record **checks** when it has role `founder`, names itself in `by`, carries the anchor's `group`,
`sig`, `code` and `n` and is signed by that `sig`. Any other record checks when all of these hold:

- The file is at the path its `deviceId` and `by` name, its role is below `founder`, and its `group` is the anchor's.
- Its `version` is not below the removal floor for its device and its role (see Removal).
- Its signer is a member in a role above the one the record gives, the signer's `validUntil` is at or after the
  record's `issuedAt`, and the signature verifies under the signer's `sig`.

A device is a **member** in the highest role any record that checks gives it. Among records of that role the one
with the highest `version` is its record, and among equal versions the later `validUntil`. A record of a lower role
changes nothing while one of a higher role checks, whoever signed it and whatever its version, so a member cannot
lower an equal or anyone above it by signing a record for them. Roles are settled from the top: the founder, then
admins, then sub-admins, then basic members, each read against the signers and removals already settled above it.

A member is **current** while `validUntil` of its record has not passed by the reading device's clock. Only a
current member signs records; the founder alone may sign its own record again after it has lapsed, and writes it
again when the folder's copy is gone or does not check. A signer's lapse does not undo the records it signed while
current.

What a member signed is read against the record it has now, so it stops checking when that record is lowered,
replaced with another signing key, or removed. The member that makes such a change first signs again, in its own
name: every removal of the changed member's that counted, with the same `deviceId`, `below` and `under`; and the
record of each current member whose record the changed member signed, when that member's `sig` is the signing key
the acting device itself has pinned for that device id on the roster, with a `validUntil` no later than the old one
and no later than 90 days on. A record for a device or a key the acting device cannot vouch for from the roster is
left to stop checking.

### Founder code

The founder code lets another device take the founder's place when the founder's device is lost. At founding the
device makes a second ECDSA P-256 key pair, the **code key**, and a code of 16 random bytes, shown to the user once
as 26 characters of Crockford base32 and kept nowhere. The founder's record carries:

- `code`: the code key's public half, in the form of a device's `sig`.
- `codeNonce`, `codeSealed`: base64url of a 12-byte nonce and of the code key's 32-byte private scalar under
  AES-256-GCM, with the key HKDF-SHA-256 of the code bytes with info `keepwell founder code v1`, and as associated
  data the UTF-8 of `keepwell founder code v1`, the group and `code`, joined by newlines.
- `n`: how many times the founder has changed, 0 at founding, at most 999999999999999.
- `handover`: empty at founding. Otherwise the code key's signature, made as a device signature is, over the MAC
  fields `member founder`, `1`, group, n, and the `deviceId` and `sig` of the founder the record names.

A paired device that is given the code opens the code key from its anchor and writes `members/founder.json` anew:
itself as founder, the same `group`, `code`, `codeNonce` and `codeSealed`, `n` one above its anchor's, and the
`handover` for that. Before that write it signs again, in its own name, what the earlier founder had signed, as
when a member is lowered (see Checking), so those records and removals check from the moment its own record does.
The earlier founder's device gets no record. The code key is not replaced, so the same code works again.

A device that holds an anchor moves it to the founder a `members/founder.json` names when that record is signed by
its own `sig`, carries the anchor's `group` and `code` and an `n` above the anchor's, and its `handover` verifies
under the anchor's `code`. The anchor never moves otherwise, and so never to a lower `n`.

A device also keeps the text of the founder's record it last found to check. It reads the membership against that
text when the folder's record is missing, does not check, or has a lower `version`, so deleting the founder's file
or putting an earlier one back changes nothing on a device that has read it. A founder writes its record again when
the folder's is not the one it holds. The founder's file is always written over the revision read at the start of
the same call, so of two devices that use the code at once one is refused.

### Renewal

A membership lasts 90 days unless the signer chose otherwise, from 1 to 366. A member in the second half of its
time writes `members/ask-<device>.json`:

```
{format: 1, group, deviceId, version, signature}
```

where `version` is the version of its present record and `signature` its own device signature over the MAC fields
`member ask`, `1`, group, deviceId and version. A current member above it that finds the ask, with the record still
current and at that version and the signature verifying under the record's `sig`, signs a record for it with a new
`version`, `issuedAt` and `validUntil` and the same role and `joinedAt`. An ask names one version, so it renews
once. A member that has lapsed is admitted again by a member above it. The founder renews its own record.

### Removal

A removal is a JSON file at `members/removed-<by>-<n>.json`, where `<by>` is its signer and `<n>` counts the
removals that signer has made: a whole number from 1 to 999999999999999, written without leading zeros.

```
{format: 1, group, deviceId, below, under, by, n, signature}
```

`below` is a whole number from 0 to 2^53 - 1 and `under` one of the four roles. `signature` is the signer's device
signature over the MAC fields `member removed`, `1`, group, deviceId, below, under, by and n. It says that no
record for `deviceId` with a `version` under `below` stands in any role below `under`. A removal **counts** when it
is at the path its `by` and `n` name, its `group` is the anchor's, its signer is a member whose role is `under` or
above it, and the signature verifies under the signer's `sig`. A removal therefore never reaches the role of its
signer or any above, and one signed again by a higher member reaches no further than it did: a member cannot remove
an equal or anyone above it.

A removal is never withdrawn. For each device id and each of the roles `basic`, `sub-admin` and `admin`, a device
keeps in its own storage the **floor**: the highest `below` among the removals it has read that count and reach
that role. It goes on refusing lower versions after the file, or its signer, is gone. A signer keeps the last `n`
it used and takes the next for each removal; only a removal that verifies under its own key moves that count, and
a number whose path is already taken is passed over. Removal files are created, never rewritten.

- **Removing a member**: a member above it signs again what the member had signed (see Checking), signs a removal
  with `below` one above the highest version of any record that checks for the member and `under` its own role,
  deletes the member's records and ask, and rotates the account key with the member's device revoked (see
  "Rotation"). The removed device can be admitted again, by a record numbered at the floor or above, once it has
  paired again.
- **Lowering a member's role**, or admitting it with another signing key: its signer signs a removal with `below`
  at the version the new record will carry and `under` its own role, so the earlier record does not check if put
  back, and then writes the new record.

### Pairing into a membership

In an account with a membership, a device approves a pairing request or opens an invite only while it is a current
member in the role `sub-admin` or above. Its grant is `format` 3 (see "Account key", Pairing), and `members` is the
JSON text of:

```
{by, founder, floors, signature, admit}
```

`by` is the approving device's id and `founder` the text of the founder's record it holds. `floors` is the JSON
text of an object from device id to the three floors the approving device holds for that id, in the order `basic`,
`sub-admin`, `admin`, and `signature` its device signature over the MAC fields `member vouch`, `1`, group, by and
floors. `admit` is `true` when the approving device named a role, and otherwise absent.

A new device that has no anchor takes its anchor and its kept founder's record from `founder`, when that record has
role `founder`, names itself in `by` and is signed by its own `sig`. It keeps `floors` and `signature` apart until
it reads a record that checks for the device `by`. If the signature then verifies under that record's `sig`, it
raises its own floor to each passed floor in the roles below that device's role; the rest, and floors whose
signature does not verify, it drops. A device that already has an anchor takes nothing from `founder` or `floors`.

The approving device may name a role for the new device, below its own. It cannot sign the record yet, because the
request carries no signing key. When `admit` is `true`, the new device, once it has written its roster entry, writes
`pairing/<slot>.joined`, where `<slot>` is the name its request and grant had:

```
{format: 1, deviceId, sig, mac}
```

its device id, its public signing key, and HMAC-SHA-256 over the MAC fields `joined`, `1`, slot, deviceId and sig,
under the grant's joined key, which only the device whose key the request named can open. The approving device
keeps that key, the slot, the role and the length of the membership in its own storage. When it next renews (see
Renewal) and finds the file with a MAC that verifies, and the signing key it has pinned for `deviceId` is `sig`, it
signs a record for that device as for any admission and deletes the file. An admission still unmade seven days after the approval is dropped.

In an account with a membership, a device removes a roster entry or rotates the account key to revoke devices (see
"Rotation") only while it is a current member in the role `sub-admin` or above, and never names a member of its own
role or above. A rotation this device had begun and not finished is finished first, whatever its role is now.

### What membership does not yet hold against

- **These rules are kept, not enforced.** Who may approve a pairing, remove a roster entry or rotate the key is a
  rule every keepwell client follows. Any device that holds the account key can do all three with other software.
  What such a device cannot do is make itself or anyone else a member.
- **What the approving device passes on.** A new device takes the founder from the device that approved it, so it
  is as right as that device is. Removals are passed on only as far as the approving device could have signed them.
- **A role named at pairing can be held up.** Whoever holds the account key can write a roster entry that keeps the
  approving device from pinning the new device's keys. The new device is then not admitted; nobody else is in its
  place. A member above it admits it once the roster is put right.

- **First sight.** A device takes the first founder bound under the account key it reads. Whoever holds the account
  key can put a founder of their own in the folder, bound, before a given device first reads it; whoever can only
  write the folder cannot. The same holds for the signing key an admitting member reads for a device (see Pins).
- **An unbound founder in the folder.** A founder's record without a binding is taken by nobody reading the folder
  first. It keeps a device from founding only while the account vouches for its founder's signing key (see
  Checking), so whoever can only write the folder cannot stop an account founding a membership; whoever holds the
  account key can, as with First sight. The other way round, a real founding from an earlier version, not yet bound
  again by a device that has read it, no longer stands in the way once nothing vouches for its founder: when the
  founder's device was cut off by a device that had not taken the membership, when it paired again and so has a new
  signing key, or when a key change an earlier version began did not sign that key again and the device founding had
  not pinned it. Founding there starts a second membership; devices that hold the first keep it, from the record
  they last checked. A device with no founder of its own that reads one from a locked store's copy (see "Store
  lock") does not ask for the binding, since the copy may hold the record from before it was bound.
- **The founder code.** Whoever holds the code and a paired device becomes the founder. A device with no anchor takes
  the folder's founder record as its anchor for this one call, when that record checks and the code opens its
  `codeSealed`, bound or not: nobody without the code can make such a record, so a membership an earlier version
  founded, whose record no device has bound since, still gets a founder after every device is lost. The code is made once: it
  cannot be changed, and a founder that has lost both the code and the device cannot be replaced. A device that
  has never read the membership cannot use the code while the founder's file is missing. A device reading the
  folder for the first time takes whatever founder's record is there, an earlier one put back included, and then
  follows the code forward from it.
- **The earlier founder's device.** Taking the founder's place does not revoke the earlier device from the account
  key. Until it is revoked, and to every device that has not yet read the change, it is still the founder: what it
  signs in that time those devices take, and a removal among it they keep. Revoke a lost founder's device at once.
- **A device that has read nothing.** Whoever can write the folder can delete a removal and put back the record it
  removed. A device that had read the removal refuses the record; one that reads the folder for the first time
  afterwards takes it. Deleting records puts members out until their signers write them again; deleting the
  founder's, or putting back an earlier one, does so on devices that had not read it, until the founder's device
  next renews.
- **A removal has no date.** A member whose time has run out can still sign one, against a member below it.
- **A lapsed signer's clock.** A member whose time has run out can still sign a record dated inside it, which then
  stands for up to 366 days from that date.
- **A member's own reach, used badly.** A member can sign a record for any device id in any role below its own,
  with any version. Such a record does nothing while the device holds a higher role, but if a member above lowers
  the device and the record is numbered more than 366 days ahead, the device falls only to the role that record
  gives, until the record's signer is itself lowered or removed. A member can likewise sign a removal with any
  `below` for any device id, in the roles under its own: that device id can then no longer be given those roles,
  the device needs a new id, and removing the signer does not undo it. And a removal of a device goes above every
  record that checks for it, so a record numbered at the top leaves the removed device's id unusable afterwards.
- **A removal half done.** `removeMember` signs the removal before it rotates the key. If the rotation then fails,
  the device is no longer a member but still holds the account key until `revokeDevices` succeeds.

## Areas

An area is a part of an account's data that only members of one role and up can read. It has a **rule**, which
names that role, and a **reading key**, 32 random bytes, which is replaced whenever a member stops being a reader.
keepwell keeps the rule and hands out the key; the app seals the area's data under the key itself, as the `key` of a
stream, as a file key, or in its own format, and keeps the key's number beside what it sealed. An account needs a
membership to have areas. Data outside any area is under the account key as before, read by every paired device: an
account with no areas is one area that everyone reads. Everything is under `areas/` in the account folder, which a
client that does not know areas ignores. Vectors are in `test/vectors/areas.json`.

An area's name is an app folder's: 1 to 63 of `a-z`, digits and `-`, not starting with `-`. A number (a rule's
`version`, a key's `generation`) is a whole number from 1, under 2^53 - 1, written without leading zeros. Signatures
are device signatures (see "Account key") by the signer's membership key: the `sig` of its member record, never a
key read from the roster. A signer's role is its role in the membership as the reading device checks it now.

### Rule

`areas/<area>/rule.<by>.json`: `{format, group, area, reads, version, by, signature}`, `format` 1. `group` is the
membership's. `reads` is `basic`, `sub-admin` or `admin`: the lowest role that reads the area. The founder reads
every area, so `founder` is not a value, and every device able to sign a rule can read the area it signs for.
`signature` is over the MAC fields `area rule`, `1`, group, area, reads, version, by.

A rule counts when its path names its area, its signer is an `admin` or the founder, and its
`version` is no more than 366 days ahead of the reader's clock. The rule in force is the one with the highest
`version`; of two with one version, the one whose `reads` is the higher role, then the lower `by`. A signer numbers
a rule with its clock, or one more than the highest version it has read if that is later.

A device remembers the rule it last accepted for each area, and takes another only with a higher version. While
that rule's signer is still an admin or the founder, it stands though its file is gone or an earlier one is back.
When the signer is not, as after its removal, the area has no rule on this device until a later one counts; no
earlier rule is taken in its place, since it may let more read. An admin or founder that remembers a rule the
folder no longer shows, or one whose signer can no longer sign it, signs it again with the same `reads` and a higher
version on its next `syncAreas`.

### Reading key

`areas/<area>/key-<generation>.json`: `{format, group, area, generation, reads, keyId, earlier, without, by, signature}`,
`format` 1. `keyId` is the first 16 bytes, in lowercase hex, of HKDF over the key with info `keepwell area v1 id`.
`reads` is the lowest role its signer sealed the key to. `earlier` is `{nonce, sealed}`: every earlier key of the
area its signer held, oldest first, each as its generation (8 bytes, big-endian) then the key (32 bytes), under
AES-256-GCM with the key HKDF(this key, info `keepwell area v1 earlier`) and associated data the MAC fields
`area earlier`, `1`, group, area, generation, keyId. A reader takes from it no key numbered at or above the
record's own generation, and none for a generation whose key it already knows by another id. `without` is a list of
`{deviceId, below}`, ordered by device id: the devices its signer knew removed or lowered out of the area's reading
roles, each with the removal's `below` for the area's role (see "Membership", Removal). `signature` is over the MAC
fields `area key`, `1`, group, area, generation, reads, keyId, the nonce and sealed of `earlier`, the count of
`without` and each entry's deviceId and below, by.

A key record counts when its path names its area and generation, the generation is no more than 366 days ahead of
the reader's clock, and its signer is a member whose time has not run out, of at least the role the rule names, at
least the record's own `reads`, and at least `sub-admin`. Those are the members able to remove a reader, so whoever removes one can give
the area its next key. The **current key** is the record that counts with the highest generation. A device
remembers the generation and key id it last accepted for each area and takes no record below that generation, nor
another key id at it. When no record counts, as when the current key's signer was removed or has lapsed, or its file was deleted,
the area is **between keys**: nothing is to be sealed until a member that may sign one makes the next, numbered
above every generation it remembers.

The current key goes to members of the role the rule names or the record's `reads`, whichever is the higher role.
So a key made under a rule a device has not read, because the rule's file was deleted before it looked, is still
not handed below the role its signer sealed it to. A key carries the earlier ones with it, so a new key is sealed
no lower than the last unless an admin or founder changes the rule in the same call. Changing a rule's `reads`
always makes a new key.

The key goes to no device listed in `without` while the member record that makes it a reader, as the device handing
the key on reads the membership, is numbered under that entry's `below`. A device that was away for a removal or a
lowering, and is then shown the membership as it was before, so hands the new key to nobody its signer left out. A
member admitted or raised again afterwards has a record numbered at or above the removal, and is a reader again. A
new key's `without` is the last key's, with every device its signer has read a removal of that reaches the area's
role; an entry is never dropped.

### Grants

- `areas/box-<device>.json`: `{format, group, deviceId, pub, signature}`, `format` 1. `pub` is the member's device
  key (X25519, see "Account key"), and `signature` is over the MAC fields `area box`, `1`, group, deviceId, pub. A
  key is sealed only to a `pub` whose statement its member signed: the device key in the roster is vouched for by
  the account key alone, which every paired device holds.
- `areas/<area>/to-<generation>.<device>.json`: `{format, ephemeral, sealed}`, `format` 1. `sealed` is the key under
  HPKE base mode (see "HPKE") to the member's `pub`, info `keepwell area v1`, and `ephemeral` its `enc`. The
  associated data is the MAC fields `area grant`, `1`, group, area, generation, deviceId, keyId. A grant is not
  signed: the device that opens it takes the key only when its id is the `keyId` of the record that counts, or of a
  key it remembers. Any reader that holds the key seals it to a current member of a reading role that has a
  statement and no grant file, unless the record's `without` leaves it out; a member whose time has run out is given
  nothing until it is renewed. A device that
  finds a grant to itself that does not open deletes it, so that the next reader writes another.

A device also remembers the id of every key it has opened or found in an `earlier`, and opens its own grants for
those generations whatever has become of their records.

### Changing the key

The device signing a new key makes 32 random bytes, numbers the key with its clock, or one more than the highest
generation it has read or remembers if that is later, passing by any number whose path holds a file, seals it to
every current reader with a statement, itself included, and only then creates the key record, create-only. If
another record took the path, it tries the next number. The grants come first so that no key is current that nobody
can open.

- **Removal and lowering.** Before `removeMember`, or an `admitMember` that may lower a member, the device notes in
  its own storage each area that member reads. Afterwards, and on every `syncAreas` until done, it gives each noted
  area the member no longer reads a new key. The signer of a removal outranks the member removed, so it reads every
  area that member read and may sign their keys. A note for a member that still reads the area is dropped: the
  removal did not happen.
- **A signer removed.** Its key records stop counting, so the areas it last gave a key are between keys until the
  remover's key change, above, or any `syncAreas` by a member that may sign one.
- **What a removed reader keeps.** Every key it held, and so what was sealed under them. It is given no later key.
  The app seals again under the current key what should not stay readable, as with locked spaces after a rotation.

### What areas do not hold against

- **A device that has not read the latest.** Whoever can write the folder can delete an area's latest rule and key
  record and leave earlier ones. A device that had read the later ones refuses the earlier; any device that had not,
  whether or not it has read the area before, takes them, and seals under a key that a member since removed may hold. So removing a member also
  rotates the account key and, on a drive provider, needs the device signed out of the drive (see "Rotation").
- **Readers pass keys on.** Any reader can give a key to anyone, with other software. What a member cannot do is
  have keepwell clients seal a key to a device whose role does not read the area.
- **Deleting.** Whoever can write the folder can delete grants, records and statements. Readers lose the keys they
  had not yet opened; nobody gains one. Deleting a current key's record makes the area's next signer change the key.
- **A signer of keys, used badly.** A `sub-admin` or above can give an area it reads a key of its own and seal it to
  nobody, or to fewer roles than the rule names. An admin's `setArea`, or removing that member, puts it right; the
  member reads nothing it did not already.
- **A signer shown an earlier membership.** A key's `without` stops a device handing that key to a member it left
  out. It is carried from key to key, so it also covers a later key made by a device that had read the earlier one.
  A device that signs a key having read neither the removal nor any key made after it seals that key to the member
  it is shown.
- **A lapsed admin's rule.** A rule counts though its signer's time has run out, so that an admin's absence does not
  close the areas it made. Such an admin can still sign a rule; it cannot sign a key, and a key goes no lower than
  the last, so the rule can keep readers out but lets nobody new read.
- **The membership's own limits** (see "What membership does not yet hold against") carry over: a device that takes
  a wrong founder or a wrong signing key for a member takes that member's rules, keys and statements too.
- **During a key change.** A reader that read the folder before a removal was written can seal the old key to the
  removed member in that moment; it never seals the new one once it has read the removal.

## Policy

The policy is the account's one statement of how long a membership lasts and where each part of the data is to be
kept. An admin or the founder signs it, and every device checks the signature, so only they change it. An account
with no policy, or with no membership, has the defaults: memberships of 90 days and every part on every device.

`members/policy.<by>.json`: `{format, group, version, by, policy, signature}`, `format` 1. `policy` is JSON kept as
a string, so the signature covers its exact bytes: `{"memberDays","placement","areas"}`. `memberDays` is a whole
number from 1 to 366. A **placement** is `{"on":"every-device"}` or `{"on":"spread","copies":N}` with N from 1 to
16: a copy on every device, or N copies spread over the devices with room. `placement` is for data whose area has
none of its own and for data outside any area; `areas` gives a placement by area name. `signature` is a device
signature, by the signer's membership key, over the MAC fields `policy`, `1`, group, version, by, policy.

A policy counts when its signer is an `admin` or the founder, its `group` is the membership's, its `version` is no
more than 366 days ahead of the reader's clock, its `by` is the one its path names, and the reader knows every
key and value in `policy`: a reader that meets a key, a placement or a range it does not know takes none of that
policy, since it could not follow it. `policy` holds exactly the three keys above, and a placement exactly `on`, or
`on` and `copies` when it is `spread`. It is spelled one way: no whitespace, the keys in the order given here,
`areas` by name in code unit order, whole numbers in digits alone; a reader refuses any other spelling, a key given
twice among them. The policy in force
is the one with the highest `version`; of two with one version, the lower `by`. A signer numbers a policy with its
clock, or one more than the highest version it has read if that is later.

A device remembers the policy it last accepted and takes another only with a higher version, or with the same
version and a lower `by`. While that policy's
signer is still an admin or the founder it stands, though its file is gone or an earlier one is back. When the
signer is not, the account has no policy on this device, and the defaults, until a later one counts; no earlier
policy is taken in its place. An admin or founder that remembers a policy the folder no longer shows, or one whose
signer can no longer sign it, signs it again under its own name on its next `syncAreas`.

keepwell applies `memberDays` itself: a member record signed with no time named is valid for that many days.
Placements are read by whatever stores the data; which roles read an area is the area's own rule (see "Areas").

What it does not hold against is what an area's rule does not: a device that has not read the latest policy takes
the one the folder shows, and a policy counts though its signer's time has run out. Two more follow from who signs
it. `memberDays` reaches every record signed with no time named, the founder's and other admins' included, so an
admin can make memberships it could not sign itself run out sooner or later; a signer that names a time is not
bound by it, and the founder renews though its own time has run out. And a policy signed again after its signer
fell is in force under the new signer's name: lowering or removing an admin does not undo the policy it set, a new
`setPolicy` does.

## People

A member is a device. A **person statement** says which person carries one, so that an app can show an account's
people and read a person's role from their devices. It gives no access and takes none away: roles, areas and keys go
on following devices.

`members/person-<deviceId>.<by>.json`: `{format, group, deviceId, sig, by, version, provider, subject, label,
signature}`, `format` 1, exactly these keys. `deviceId` is the device spoken of and `sig` the signing key in its
member record; `by` is the signer's device id. `provider` is a name of 1 to 32 characters, a lowercase letter then
lowercase letters, digits and dashes: `google`, `microsoft`, `dropbox` and `tiamat` are the sign-ins keepwell knows,
and an app may use others of its own. `subject` is that provider's id for the person, 1 to 255 characters. `label`
is what to show for them, up to 128 characters, and is never compared. Neither holds a control character (U+0000 to
U+001F, U+007F to U+009F, U+2028, U+2029). An empty `provider` with an empty `subject` and `label` says the signer
names nobody: it is how a statement is taken back. `signature` is a device signature, by the signer's membership
key, over the MAC fields `member person`, `1`, group, deviceId, sig, by, version, provider, subject, label.

A statement is read when its `group` is the membership's, its `deviceId` and `by` are the two its path names, its
`by` is a member whose key signed it, and its `version` is no more than 366 days ahead of the reader's clock. A
reader skips a file of another `format` or with any other key.

It **stands**, and is the device's link, when the device is a member that signs with `sig`, and the signer's role
is above the device's; or when the founder signed it for its own device. The link in force for a device is the
standing statement with the highest `version`; of two with one version, the lower `by`. Two links are one person
when `provider` and `subject` are both equal. A person's role is the highest role among their linked devices whose
membership has not lapsed.

A statement a member signed for its own device, other than the founder's, is a **claim**: that device's word, shown
apart from the links, for a member above it to sign as a link or not. Claims are numbered apart from links.

A signer numbers a statement with its clock, or one more than the highest version among the statements that stand
for that device (for a claim, among the device's own claims) if that is later.

A device remembers the links it has accepted, and keeps one though its file is gone or an earlier one is back, for
as long as it still stands by the rules above. It takes another for the same device only with a higher version, or
the same version and a lower `by`.

What it does not hold against:

- The signer's word is all there is. keepwell does not check that the person signed in, on that device or anywhere;
  a member above a device can link it to anyone. An app that needs proof checks an ID token on its own server.
- A link falls with its signer: when the member that signed it is removed, or lowered to the device's role or
  under it, the link stops standing, and nobody signs it again in its place. A member that outranks the device
  states it anew.
- A device that reads for the first time has only what the folder shows, so anyone who can write to the folder can
  hide a link from it by deleting the file, or show it an earlier one.
- A statement stands though its signer's time has run out, as a member record does.
- `label` is whatever the signer wrote. Showing it as proof of who someone is would be a mistake.

## Phone bridge

On a phone keepwell runs in the app's web view, and the app's own code does what a web view cannot: keep files in
the app's folder and keys in the phone's secure storage, listen for other phones, send requests to them, and
announce and find phones on the Wi-Fi. The web view asks by name and the app answers; the app also sends events.
Arguments, results and event data are JSON; bytes are base64 (the app may answer in either alphabet, with or
without padding). A call the app cannot do is rejected. `@jojos-creations/keepwell/phone` is the web view's side.

| Call | Arguments | Result |
| --- | --- | --- |
| `kv.get` | `key` | the string stored, or null |
| `kv.set` | `key`, `value` | none; an empty `value` clears the key |
| `keys.get` | `id` | the key's bytes, or null |
| `keys.set` | `id`, `key` | none |
| `keys.delete` | `id` | none |
| `files.list` | none | every key held, as an array of strings |
| `files.read` | `key`, and `start` and `end` for a part | the bytes, or null when there is no such key; a part is the bytes from `start` up to `end`, or to the end if that is sooner |
| `files.write` | `key`, `bytes` | none; the key holds all of the new bytes or all of the old, never part |
| `files.remove` | `key` | none, whether or not the key was held |
| `http.fetch` | `url`, `method`, `headers`, `body` when there is one | `{status, body}`; rejected when nothing answered |
| `listen.start` | `port`, 0 for any | `{port, addresses}`: the port listened on and this phone's addresses on the Wi-Fi, as text |
| `listen.answer` | `id`, `status`, `headers`, `body` when there is one | none; the app writes the answer to the request `id` |
| `listen.stop` | none | none |
| `lan.publish` | `type`, `instance`, `host`, `port`, `txt` | none; replaces what this instance announced |
| `lan.unpublish` | `type`, `instance` | none |
| `lan.browse` | `type` | none; the app then sends `lan.up` and `lan.down` |
| `lan.stopBrowse` | `type` | none |

| Event | Data |
| --- | --- |
| `listen.request` | `id`, `method`, `path`, `body` when there is one: a request the listener received. Every request is answered with one `listen.answer` |
| `lan.up` | `instance`, `addresses`, `port`, `txt`: an announcement seen, or seen changed |
| `lan.down` | `instance`: an announcement withdrawn |

`keys.*` keep their values in the Keychain or the Android Keystore, outside the app's files and backups. `kv.*`
and `files.*` are in the app's own folder. A file key is 64 hex characters then `.meta` or `.bin`: the SHA-256 of
the file's name, with the name, revision and time as JSON in `.meta` and the bytes in `.bin`. The contents are those
a home computer's folder holds, which names its record `.meta.json`. The listener and its answers are the home computer's (see "Home computer", "Home network"), and
`type` is `keepwell-home`, announced as `_keepwell-home._tcp` with the records given there. The app keeps no
request longer than 64 MiB (67,108,864 bytes) and passes on only the method, the path and the body.

## Store lock

A store that runs code of its own, the Tiamat account server or a home computer ("Locking a home computer"), can
refuse a device that is not a member. It needs no key of the account for it. It keeps a **copy** of the membership's signed files, reads it by the
rules of "Membership", Checking, and serves a sign-in only once that sign-in has proved, with a member's signing
key, which member it is. A drive provider runs no code and cannot be locked: there, a removed member is kept out by
rotating the account key and signing the device out of the drive (see "Rotation"). The code is in
`@jojos-creations/keepwell/lock`, which a store runs as it is.

Signatures here are device signatures (see "Account key") by the key the member's record names. `token` in a signed
message is the SHA-256, in lowercase hex, of the UTF-8 of the access token the message is sent with, so what one
sign-in signed is no use to another.

### The copy

The copy holds `members/founder.json`, `members/device-<device>.<by>.json` and `members/removed-<by>-<n>.json`,
under those names and with their text unchanged, each at most 4096 bytes, at most 8192 files. Asks, the policy and
everything else stay in the account folder alone. Beside the files the store keeps what a device keeps in its own
storage: the anchor, the founder's record it last found to check, and the floors. Those outlive the files, so a copy
put back as it was before a removal still refuses the removed member.

Any sign-in of the account may **offer** files, up to 256 at a time. The store reads its copy with the offered files
beside it, each offered file one more candidate and never a replacement, and keeps an offered file when:

- it is a member's record that checks, and the copy holds no record at its path that checks with the same or a later
  `version`;
- it is a removal that counts, and the copy holds no removal that counts at its path;
- it is the founder's record the membership was then read against: the one with the highest `version` that checks,
  the copy's own before an offered one of the same `version`.

Afterwards it reads the copy alone, and drops every file in it that no longer checks or counts. So nothing that does
not check is ever kept, whoever offers it, and offering is open because a founder whose time has run out, or a
device taking the founder's place with the code, must be able to hand the store its new record before the store
will serve it.

The store **locks** an account when the founder says so: an offer that holds the founder's record together with a
proof (below) by the founder that record makes. An offer to an account that is not locked keeps nothing, so such an account has no copy, and the store serves it
as before. The store takes its anchor from that first offer, as a device takes its own on first sight.

### Proof

`{deviceId, signature}`, the signature over the MAC fields `store lock`, `1`, group, deviceId, token. The store
takes the sign-in for that member when `deviceId` is a member of the copy whose `validUntil` has not passed by the
store's clock and the signature verifies under that member's `sig`. It asks again whenever the access token
changes. From then on every call of that sign-in is served only while that device is still such a member, so a
removal the store has kept, or a membership that runs out, refuses the device on its next call.

A sign-in that has proved nothing is served only what a device needs before it can be a member: reading
`keys/account.json`, `keys/recovery.sealed`, `keys/retired/` and `keys/handover/`, reading, writing and deleting
the `pairing/` request and grant files, and the lock's own calls.

### Join pass

A newly paired device is no member until the device that approved it signs its record (see "Membership", Pairing
into a membership), and it must write its roster entry first. The approving device, a current `sub-admin` or above,
gives the store a pass:

```
{by, hash, until, signature}
```

`hash` is the SHA-256, in lowercase hex, of the **join secret**: HKDF-SHA-256 of the grant's joined key with info
`keepwell store join v1`. `until` is epoch ms, at most seven days after the store's clock when it takes the pass. The
store serves the pass until `until` or one day after it takes it, whichever is first; a device signs `until` two days
ahead, the day it serves and a day for a clock behind the store's. A store keeps a pass it took until its signed
`until`, after its day too, and does not take it again, so a pass sent twice serves one day.
`signature` is over the MAC fields `store join`, `1`, group, by, hash, until.

The new device sends, in place of a proof, `{secret, sig, signature}`: the join secret in base64url, its public
signing key, and that key's signature over the MAC fields `store joining`, `1`, group, the secret's hash, sig, token.
The store serves it as it would a member until `until`, while it holds a pass of that hash, and holds the pass to
the first `sig` that used it. Once its record is in the copy the device proves itself as any member does.

### Release

`{deviceId, signature}`, the founder's signature over the MAC fields `store unlock`, `1`, group, deviceId, token.
The store then forgets the copy, what it kept beside it, every pass and every proof, and serves the account as it
did before it was locked.

### On Tiamat Drive

All with the bearer token of a sign-in to the account, JSON bodies.

- `GET /v1/store/lock`: `{"locked","group","member","joining","files":[{"name","hash"}]}`. `member` is the device id
  this sign-in has proved and is still served as, or null; `joining` is true while it is served on a pass; `hash`
  is the SHA-256 of a copied file's text in lowercase hex, so a device offers only what the copy lacks.
- `GET /v1/store/lock/files`: `{"files":[{"name","text"}]}`, the copy.
- `POST /v1/store/lock/on` `{"files":[{"name","text"}],"proof"}`: locks the account. 403 `{"error":"not_founder"}`
  when the proof is not the founder's, 409 `{"error":"locked"}` when it is locked already.
- `POST /v1/store/lock/files` `{"files":[{"name","text"}]}`: an offer. `{"kept":[name]}`; 409
  `{"error":"not_locked"}` on an account that is not locked.
- `POST /v1/store/lock/prove` `{"proof"}` or `{"joining"}`: `{"member","role"}` or `{"joining":true,"until"}`; 403
  `{"error":"not_member"}`.
- `POST /v1/store/lock/join` `{"pass"}`: 204, or 403 `{"error":"not_member"}`. A store holds at most 64 passes
  that have not ended for one account.
- `POST /v1/store/lock/off` `{"release"}`: 204, or 403 `{"error":"not_founder"}`.
- On a locked account every other `/v1/store` call, the watch included, answers 403 `{"error":"not_member"}` to a
  sign-in the store is not serving as a member or on a pass, apart from the calls named under Proof. So do the
  account's sharing calls, an account share read by its id by its owner or its recipient included, its `/v1/trust`,
  `/v1/sends` and signed-in `/v1/linked` calls, and every write
  to the recovery copy; a link answers anyone as before, and the recovery copy's PIN tokens stay open with its reads.

- A full answer for one account: 429 `{"error":"too_many_passes"}` past 64 passes, 413 `{"error":"too_large"}`
  for a pairing file over 8192 bytes written by a sign-in the store is not serving, and 429
  `{"error":"too_many_pairings"}` once such a sign-in would add a 65th pairing file.

### What a device does

A device learns that a store is locked from the store's refusal, a 403 `not_member`, and answers it without the app:

- **Proof.** It sends a member's proof for the access token it was refused with and makes the refused call once
  more. When the store refuses the proof, and the device was paired within the last two days, it sends the
  joining statement instead, with the join secret it kept from its grant. A new access token is refused and proved
  the same way, and so is a call made with `fileShares`, `trustedAccounts`, `directSends` or `linkedDevices`.
- **The copy is owed.** A device that writes a member's record, the founder's record or a removal to the membership
  folder owes the store's copy that file. It notes the debt in its own storage before the write, offers the copy
  every such file whose hash the store's listing lacks straight after the change, and on a failure tries again on
  its next sync. The change itself never waits on the store.
- **Pairing.** The approving device hands the store the pass before it writes the grant, signed to end two days on,
  the day the store serves it and a day for a store clock behind the device's. A store that refuses the pass ends
  the approval with nothing written. On a locked store a device admitted with a role is refused from the end of its
  pass's day until the approving device's renewal admits it.
- **The founder whose time ran out** cannot read the folder, so it reads the copy in its place: it signs its own
  record again against the copy, as lasting as the record it replaces, offers it, proves itself, and writes the same
  record to the folder once it is served.
- **The founder code** on a device the store does not serve works the same way against the copy: the device takes
  the founder's place there, offers what it signed, proves itself and then writes those files to the folder. A device
  that already holds the membership's founder signs again only the members whose signing keys it pinned while it
  could read the roster. One that holds no founder of its own reads only the copy's founder record, takes it only
  when it is the first founder's or carries the founder code's word for its device, and keeps none of the members or
  removals the earlier founders signed: it admits the members again once it is served. A device
  that holds only the recovery code is no member: it takes the founder's place with the founder code first.
- **Locking and unlocking** are the founder's: the device offers every copied file of the folder with its proof to
  lock, and its release to unlock. Before it locks, the founder's device checks that every member whose record has not run out states, in
  its roster entry, that it reads `store-lock` 1 ("Versions"); one that does not, states nothing, or is no longer on
  the device list would be refused with no way to prove itself, so the lock is refused with `update-needed` naming
  those devices, which are updated or removed as members first. A device that is not the founder is refused with
  `not-member` before any of this. Files signed against the copy that the folder has not taken yet are still owed to
  it after an unlock, and are written there straight after it and on each later sync until they land.
- **What the copy is trusted for.** The copy is clear, so a device keeps what it learns from it (the founder it will
  hold every later record against, and the removal levels) only when the store took what it signed and serves it. A
  founder code that does not fit the copy's founder record leaves the device as it was.
- **A store that cannot answer.** A 404 from `GET /v1/store/lock` is a server without the lock: not locked. When the
  call fails any other way, a device that has never seen this store locked pairs and syncs as on a store without
  one, and what it owes the copy stays owed; a device that has seen it locked fails an approval, which is made again,
  because the new device would be refused without its pass. A sync never fails over the copy.

### What a store lock does not hold against

- **The store itself.** The lock is the store's own check. It keeps other devices out; it does not keep the store's
  operator out of what the store holds, which is what sealing is for.
- **What the store learns.** The copy is clear: a locked account shows its store the device ids, device names,
  roles and signing keys of its members, who admitted whom and when, and every removal.
- **Roles.** The store tells members from everyone else, not one role from another: every name it holds is sealed,
  so any member reads and writes whatever the account key opens. What a role may read is the area's key (see
  "Areas").
- **A removal not yet offered.** The store refuses a removed member once it has been given the removal. The device
  that removes a member offers it at once, and until then the store serves the member.
- **A device on a pass.** For up to a day it is served though it is no member, and a removal does not reach
  it; the pass ends by itself.
- **The first founder shown.** As with a device's first sight, the store's founder is the one in the offer that
  locked it. Only the founder that offer names can lock, so a device cannot lock an account under another's name;
  whoever holds the account's sign-in and has founded no membership can found one of its own and lock with that.
- **The membership's own limits** (see "What membership does not yet hold against") carry over.
## Versions

Every format has a name and a version number, and every build reads a range of each. What a build writes is in the
sections above; this table is what the current build reads, and where a reader finds the version before it trusts
anything else in the file.

| Format | Lowest | Highest | Where the version is |
| --- | --- | --- | --- |
| `account-file` | 1 | 1 | `format` in `keys/account.json` |
| `recovery-file` | 1 | 1 | `format` in `keys/recovery.sealed` |
| `device-file` | 1 | 1 | `format` in `devices/<device>.json` |
| `pairing` | 2 | 3 | `format` in a pairing request and grant |
| `handover` | 2 | 2 | `format` in a file under `keys/handover/` |
| `retired-keys` | 1 | 1 | `format` in `keys/retired/<keyId>.json` |
| `locked-space` | 1 | 1 | the fourth byte of the file, and `format` in its header and manifest |
| `stream-chunk` | 1 | 2 | the version byte after the magic of an encrypted chunk |
| `sealed-name` | 1 | 2 | the first byte of a sealed name on Tiamat Drive, and the upgrade mark |
| `sealed-body` | 1 | 3 | the first byte of a sealed body |
| `file` | 1 | 1 | the first byte of a chunk and of the index, and `v` in the index |
| `file-head` | 1 | 1 | the first byte of a shared file's head |
| `share` | 1 | 2 | `format` in a share's envelopes and copies (1) and in a direct offer (2) |
| `share-card` | 1 | 1 | the first byte of a shared file's card |
| `share-pins` | 1 | 1 | `format` in `share-keys/pins.json` ("Pinned sharing keys") |
| `collection-pins` | 1 | 1 | `format` in `share-keys/collections.json` ("Pinned collections") |
| `file-history` | 1 | 1 | the first byte of a file's history ("Older versions and deleted files") |
| `files-key` | 1 | 1 | `format` in `keys/files-key.json` ("Files list") |
| `files-list` | 1 | 2 | the first byte of a record under `files-list/` ("Files list"); 2 only when the record carries `important` |
| `trusted-accounts` | 1 | 1 | `format` in a trusted entry's sealed part and in an exchange message |
| `handoff` | 1 | 2 | `v` in a handoff state |
| `handoff-handled` | 1 | 1 | `v` in a device's own record of the handoff items it handled ("Handoff") |
| `pool-settings` | 1 | 1 | `format` in the settings once opened |
| `recovery-copy` | 1 | 1 | `format` in the copy's box |
| `store-lock` | 1 | 1 | the `1` after the label in a lock proof, joining statement, pass and release ("Store lock") |
| `moved-note` | 1 | 1 | `format` in the note a move leaves |
| `member` | 1 | 1 | `format` in a record under `members/` |
| `person` | 1 | 1 | `format` in a `members/person-<device>.<by>.json` record |
| `area` | 1 | 1 | `format` in a record under `areas/` |
| `policy` | 1 | 1 | `format` in the policy file |
| `home-channel` | 2 | 3 | the digit after `kwh` in a sealed message |
| `home-invite` | 1 | 1 | `v` in a home computer invite |
| `home-lan` | 1 | 1 | `v` in the announcement on the home network |
| `lan-files` | 1 | 1 | the first byte of a QR link's nearby hint ("Nearby route") |
| `home-parts` | 1 | 1 | the operations `readPart` and `writePart`, `max` on `read` and `upload` on `write` ("Big files") |
| `home-rekey` | 1 | 1 | `v` in a signed change of key ("Changing the key") |
| `home-lock` | 1 | 1 | the operation `lock` and the refusal marked `lock` ("Locking a home computer") |
| `home-order` | 1 | 1 | `ifRev` on `remove`, and a device that sends its changes one at a time, each later than the last ("Sealed messages") |
| `collection` | 1 | 1 | `format` in a shared collection's record ("Shared collections") |
| `collection-entry` | 1 | 1 | `format` in a shared collection's entry |
| `collection-grant` | 1 | 1 | `format` in a shared collection's grant |
| `account-events` | 1 | 1 | `format` in every message and in the counters ("Account events") |
| `web-allow` | 1 | 1 | the digits after `tw` in a web allow code, and `v` in a grant ("Web allow") |

- **`share-pins` stays at 1**: a pin gained `checked` (inside the seal) before any release read or wrote the file,
  so no reader or writer of version 1 existed to be told apart.
- **`web-allow` stays at 1**: the grant gained `accountId` (inside the MAC) and the page no longer names an account before
  the release that has web allow, so no reader or writer of version 1 existed to be told apart.
- **Statement**: `{"keepwell":"<package version>","formats":{"<name>":[lowest,highest], ...}}`. A device publishes
  its own in its roster entry ("Account key", "Files"), and a home computer and a device exchange theirs in the hello
  ("Home computer"). A reader takes a statement only whole: `keepwell` is 1 to 32 characters of letters, digits,
  `.`, `+` and `-`; there are at most 128 names, each 1 to 32 characters of `a-z`, `0-9` and `-`, not starting with
  `-`; each range is two whole numbers from 0 to 65535, lowest first. Anything else is no statement. A name the
  reader does not know is kept, not refused. Decide by `formats`; `keepwell` is for showing and for logs. A side
  that has stated nothing is on 0.7 or earlier and reads nothing introduced since.
- **A newer version is not damage.** When a reader finds a version of a format above the highest it reads, in the
  place the table names, it reports `update-needed` and writes nothing in answer: not `unreadable`, `wrong-code`
  or `not-paired`, which are for bytes no version explains. A version that is not a whole number, or is below every
  version there has been, is damage as before. This holds for every format above but the next two groups.
- **Signed records skip, not stop.** A record under `members/` or `areas/`, the policy file, or a shared
  collection's entry or grant, with a higher `format` is left out as if absent, so one new record cannot lock an older device out of the account. A change
  that every device must follow raises a strict format instead.
- **Left as they were**: a handover in a later format reads as a missed rotation (the device pairs again), a
  moved note in a later format as no note, a roster entry in a later format as no entry, a share envelope in a
  later format as one that does not open, and an announcement on the home network in a later version is ignored.
- **Unverified.** The version is read before any key is used, so whoever can write the folder or the store can make
  a device report `update-needed` in place of `unreadable`. Both stop the device, and neither makes it write or
  accept anything.
- **Raising a format.** A release that reads version N+1 of a format ships before any release writes it. A writer
  moves to N+1 once every device on the roster states it reads N+1 (a device that states nothing does not), or
  when the user chooses to leave the others behind. For a change no device may miss, the writer raises `format` in
  `keys/account.json` on a drive, and on a sealed store leaves the upgrade mark under a current name: every 0.8 or
  later device then stops with `update-needed`. A new format gets a row here and in the list the build states.
- **Releases before 0.8** know none of this. Against a newer format they fail as "Older clients" says, and the
  release test holds each published version to a table of exactly those failures.

## Reserved for later versions

- A pairing that vouches for the founder: see "Membership".

