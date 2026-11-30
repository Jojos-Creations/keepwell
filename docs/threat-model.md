# keepwell: threat model

keepwell is a client library, so its threat model is about what a device accepts from a store and what it keeps on the
device. The account server's own model, including the pages it serves, is in the tiamat-account repository.
Findings from reading the code are in [audits/](audits/); formats are in [SPEC.md](../SPEC.md).

## What we protect

In order of what an attacker would want first:

1. **The keys that open an account.** The account key, the Files key and the vault key. Devices hold them in the
   platform key store, never in the `kv` that holds tokens (SPEC.md "Where a device keeps the key"). Whoever holds the
   account key can open everything sealed, so no other asset matters if this one goes.
2. **Sealed content.** Names and bodies on Tiamat Drive (`src/sealed.ts`), requests to and from a home computer (its files on its own disk are plain files), locked spaces
   (`src/locked.ts`) and the recovery copy (`src/recoveryCopy.ts`).
3. **What a device is willing to believe.** A body is only accepted at the path and time it was sealed for, a key only
   from a device this one pinned, a new device only after the user's camera or hands vouched for it.
4. **The drive tokens.** The OAuth tokens for Dropbox, Google Drive and OneDrive sit in the host's `kv`, which is
   ordinary app storage. They open every plain file in that folder.
5. **Availability.** Not defended: a store can always withhold or delete.

## Who we defend against, and who we do not

We defend against:

- **A store that reads, replays, reorders or edits.** The Tiamat account server, its object store, a relay and anyone
  on the network path see ciphertext, and the checks below refuse what they edit.
- **Someone who can read or write the account folder**, such as a stolen sign-in. They must never learn a key and never
  get a device to accept one of theirs (SPEC.md "Account key").
- **A stranger who finds a share link, an invite or a pairing code** after its time is up or without the secret.

We do not defend against:

- **A device that holds the account key.** Every paired device is trusted fully. Membership and rotation rules are kept
  by every keepwell client but cannot stop a device running other software (SPEC.md "What membership does not yet hold
  against").
- **Another program running as the same user.** Electron's `safeStorage` on Windows and Linux can be opened by it, and
  the web key store only keeps the raw key away from script that runs later (SPEC.md "Where a device keeps the key").
- **Code the server serves into a browser tab.** keepwell in a page is only as honest as the page. The native apps do
  not have this problem.
- **A store that withholds.** Deleting or hiding data is never detected as an attack. A missing file is not taken as a
  delete, so a store cannot make devices drop local data either.
- **A drive provider reading plain files.** On Dropbox, Google Drive and OneDrive a document is one plain file so the
  folder is also a readable backup. Only locked spaces and the account's key files are sealed there (DESIGN.md "Plain
  files").
- **A hostile host app.** The app passes in `kv`, the key store, the Argon2 function and the passkey and PIN hooks.

## Entry points

- Everything read from a store: listings, file names, bodies, `keys/*`, `pairing/*`, tombstones, records. All of it is
  untrusted input and every parser must refuse bad shapes.
- Answers from the account server: sign-in tokens, the share-key lookup, entitlements, the events socket.
- Pairing: the code shown by one device and scanned or typed on another, invites, the web allow QR code
  (`src/webAllow.ts`), the recovery code.
- Share links (the key after `#`), direct sends, trusted-account codes (`src/trust.ts`), the nearby route
  (`src/nearby.ts`).
- The home computer: its listener on the home network (`src/homeLan.ts`), the relay (`src/homeRelay.ts`), its control
  pipe and state file.
- The package itself: the npm tarball and its runtime dependencies (`@hpke/core`, `@noble/ciphers`, `@noble/hashes`,
  `@scure/base`, `oauth4webapi`, `write-file-atomic`).

## Trust boundaries

- **Device to store.** The store is untrusted for content. Bodies are AES-GCM sealed with the path, edit time and
  counter bound in as associated data (`src/sealed.ts`). The account file carries a MAC under the account key over every
  field, including the PIN work factors (`src/account.ts`).
- **Device to device.** A new device is vouched for by a secret that travels by camera or by hand. The request id is a
  hash of the device key and the request is MACed with that secret, so a store cannot swap the key
  (`src/account.ts`, SPEC.md "Pairing"). Home computer messages are HPKE in auth mode from a paired device key
  (`src/homeChannel.ts`).
- **keepwell to host app.** keepwell has no UI. It trusts the host's key store to keep keys per key id and apart from `kv`.
- **Publisher to user.** The package is built and published by one workflow in this repository, started by hand.

## Top attack paths

| Path | What stops it today | Gap that remains |
| --- | --- | --- |
| The account server answers a share-key lookup with its own key and opens a file shared with a person by email | A re-seal of an existing share goes only to the key in the recipient copy, and a shared collection pins its owner's key on the first grant (`src/shares.ts`, `src/sharedCollections.ts`) | The first share with a person takes their key from the server, so the server can stand in on it unless the two people compare safety codes (`safetyCode()`, SPEC.md "Safety codes"). Later shares are held to the key pinned then and refuse a changed one with `key-changed` (`src/sharePins.ts`) |
| The store serves an older body | The counter is inside the sealed body, and a device that has seen a newer one refuses it as `rolled-back` (`src/sealed.ts`) | Only a device that saw a newer counter within the tombstone window refuses. A new device, or one back after the window, takes the older body. Stream chunks are named by content and not counted |
| The store serves an older Files key file | The file is sealed under the account key, and each device remembers the highest generation it opened and refuses a lower one as `rolled-back`, never replacing it (`src/filesKey.ts`, `src/filesFloors.ts`) | A newly paired device, or one that signed out, has no memory and takes the first file it is handed |
| The store serves an older Files list entry, file head or file history, or one written under a Files key from before a rekey | Each device remembers the highest counter it saw per entry, head and history and refuses a lower one: a listing leaves the entry out and counts it, a sweep leaves it alone. A finished rekey drops the earlier keys from the key file, so a record under one opens on no device (`src/filesList.ts`, `src/shares.ts`, `src/fileHistory.ts`) | Floors are per device: a newly paired one takes what it is handed, and two devices can be shown different states. A record withheld is not caught. A record an old key's holder wrote before the rekey, or during its pass, is kept. Whoever read the list still knows each file's own key, so new versions of a file can be forged until each file moves to a new key (DESIGN.md "Step 7, not built") |
| The store serves an older account file | A file that names a key this device saw retired is `rolled-back`; a file that does not retire the held key is refused (`src/account.ts`) | An older PIN wrap under the same key id is not detected. Its value is low because the PIN is mixed with the account key |
| The store or a stolen sign-in joins a device to the account | Pairing needs the code's secret, and the server only relays a grant it cannot make (`src/account.ts`) | Pairing requests carry the new device's name in clear, so the store learns device names |
| Someone with a stolen sign-in reads the recovery copy | The copy is sealed on the device under a PIN vault key (`src/recoveryCopy.ts`); the server cannot open it | Apps do not offer the passkey lock, because the owner of its domain could open copies (SPEC.md "Why no passkey lock") |
| The server serves changed page code that reads a key in a browser tab | A web page gets only the Files key by web allow, never the account key (`src/webAllow.ts`) | Nothing in keepwell can check the page that runs it |
| A poisoned release reaches an app | Exact dependency versions. The publish workflow runs by hand only, names a full commit id, waits for approval in the `npm-release` environment, and refuses a known high vulnerability (`.github/workflows/publish-release.yml`) | One job builds and publishes, so the publish identity is present while dependencies build. Provenance is added only once the repository is public |

## What a user can rely on

- On Tiamat Drive and with a home computer, the server and the relay cannot read names or bodies, cannot move a body to
  another path or time, and cannot add a device or forge a pairing grant.
- A stolen sign-in alone opens nothing sealed.
- Rollback is caught, per device, within the window above. It is never caught for withheld data.
- A device that cannot check something says `rolled-back`, `unreadable` or `update-needed`, and nothing from it reaches
  the app.
- Sharing with a person by email trusts the account server the first time, until the two people compare safety codes;
  after that a changed key is refused with `key-changed`.
  A link share is only as private as the page that opens it.
- On a plain drive, the provider can read the files.
