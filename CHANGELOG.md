# Changelog

## 0.15.0

- Audited before release: `docs/audits/0.15.md` in the package says what was checked, what was found and fixed,
  and what is still open.
- The PIN screen holds the PIN in a real password field inside a form (`autocomplete="new-password"`, numeric keyboard,
  labelled), so a password manager can fill and save it and paste and dictation work; the pad writes into the same
  field, non-digits are refused with a message, and the new `account` option adds the hidden username. The form is a
  `dialog` form, and the screen stops a script's `form.submit()` itself, so a submit the screen did not start sends
  nothing and does not navigate. In Safari before 15.4 and Firefox before 98, which do not know `dialog` forms, that
  holds for the page's own scripts only: a browser extension's `form.submit()` still reaches the browser's own submit
  and sends the PIN and the account by GET. The screen asks for no "Save in password manager" choice; the manager's own
  offer saves the PIN, and the platform's keyboard and autofill can see it.

### Upgrading from 0.14.0

What an app must do or know when it moves from 0.14.0 to this release. SPEC.md "Versions" lists every format and which
release reads it.

- `signOut()` on a `Sync` and on a session deletes the account key and this device's own keys from the `keyStore`
  (`signOut({ keepKeys: true })` keeps them, for a personal device). A
  user with one device and no recovery code who signs out can never open what is sealed under the key (locked spaces,
  Files, every document on Tiamat Drive): say so before they confirm, and never call it to refresh a session or in
  answer to `signed-out`. A `keyStore` shared with another sync of the same account loses the key for it too. A move
  to another storage keeps the keys: use the session's `moveUrl` and `moveWithCode`, or `moveAccount(from, to, { leave:
  true })`, and do not call `from.signOut()` after a move.
- A default sign-out finds the keys of every device id this release records. A device that signed out and in again
  under 0.14.0 got a new id then, and the private and signing keys of the id before stay in its key store, where no
  sign-out of this release can find them; that id is still on the account's devices. Removing it there
  (`revokeDevices`) replaces the account key without sealing it to that id, which makes those keys useless.
- Collections made on 0.14.0 do not open on this build until `sharedCollections(sync).adopt(id)` has been called for
  each, once the user confirms the collection is theirs. `open` rejects `unreadable` and its message says so.
- `box.setup({ pin, vault })` returns `recoveryCopyError` when the PIN could not be stored (a storage with no recovery
  copy, or a vault that cannot be reached); the account is set up and the recovery code is all there is. Check
  `sync.recoveryCopy !== undefined` before showing the PIN screen. `lockWithPin` and `box.setup` still take any string
  as the PIN: only `pinEntry` and the PIN screen refuse weak ones, through `PinEntryState.weak`.
- Marking a file important (`box.save(name, data, { important: true })`, `filesList().setImportant`) rejects `update-needed`
  (`other-device`) and writes nothing while a device of the account is on 0.14.0. Show the error's message, which names
  the device. A 0.14.0 device does not know the mark: update every device that balances a pool before marking files.
  A 0.14.0 device that adds a file in the seconds another device changes the Files key can lose that entry from the list.
- `box.remove(name, { forever: true })` rejects `conflict` for up to a day while another device's save into the file may
  still be running; keep the name and try again.
- The PIN screen refuses a first PIN that is one digit, a run, a repeated block or a common one, and says so. It takes
  `labels` and `lang`; an app that drew its own screen around `pinEntry` reads `weak`. `onDone` is awaited and the
  screen disables itself while it runs.
- `keepwell-home` refuses an option it does not know with `unknown option` and exit 2, where it used to ignore it. A
  script that passed a misspelt or retired flag now fails.
- `finishSignIn` rejects `sign-in-failed`, not `signed-out`, when the provider refuses the sign-in code. A callback
  that repeats its `state` or `code`, or carries an implicit-flow `token` or `id_token`, is refused as not started on
  this device.
- A share or collection invite to an email whose key changed rejects `key-changed` and seals nothing until the app
  calls `fileShares(sync).acceptNewKey(error.keyChange)`. Show the safety code (`safetyCode`, `keyChangeSafetyCode`)
  first. `share-keys` is now a reserved app folder name. The `pins` option of `sharedCollections` is deprecated.
- A device removed from a 0.14.0 device while pin files exist leaves them under the retired key. Devices of this build
  that had read them seal them again; if none had, sharing calls reject `unreadable` until a pin is written again.
  Remove devices from a device on this build once any app has pinned a sharing key or a collection.
- A store that hands back an older copy of a Files entry, a file's history or the Files key file than this device has
  seen is refused with `rolled-back`; `filesList().list()` leaves such an entry out and counts it in `rolledBack`, so
  show a one-line notice while that is above 0.
- An app that implements `HomeHost` itself must add `senderOf`; a custom `SyncProvider` should honour the new optional
  `ifRev` argument of `remove`.
- `lockWithPasskey` and `prfPasskeyLock` are deprecated: lock new recovery copies with the PIN only. Anything still
  locked with a passkey opens as before.
- A new device can seal its name when it pairs (`requestPairing(name, { sealName: true })`); it is off by default, and an
  approver on an earlier release shows `Device` for that request.

### Added

- `signOut` (on a `Sync` and on a `SyncSession`) takes an optional `{ keepKeys: true }`. By default signing out still
  deletes the account key and this device's own keys, so the next sign-in has to pair again or recover. With
  `keepKeys: true` the device keeps them and its own state (device id, pins, retired keys, biometric unlock), so
  signing back in to the same account needs no recovery code or pairing and the device returns as the same listed
  device with its role; the vault is locked again. An unfinished setup is kept with them, and `setUpAccountKey`
  finishes it. Offer it on a personal device only: anyone who can use the device's key store can sign back in without
  a code. The kept keys belong to one account: another account of the same provider reads `unset` or `unpaired`, as
  on a new device, and setting up, pairing or recovering there, or moving an account onto that storage, first forgets
  the kept keys and the device's identity, so the device joins it as a new device; signing in alone, or a move there
  that fails, forgets nothing, and until the device joins, removing a document or writing a stream there rejects with
  `not-paired`, so that storage never sees the kept device id. A later `signOut()` with no options, also
  while signed out, deletes the kept keys (a session remembers where they are, also for a provider the app no longer
  configures). A default sign-out deletes the pairing and signing keys of every device id the device recorded, not
  only the current ones.
- The PIN screen takes `labels` (every sentence, so an app can translate it; `PinScreenLabels` is exported from
  `@jojos-creations/keepwell/pin-screen`) and `lang`, which is set on the screen's root (`en` unless `labels` is
  given). The number pad and the dots keep their left-to-right order on a right-to-left page, and the filled dots stay
  distinct in forced colours.
- The recovery PIN screen, typed twice with two rings. `pinScreen(container, { onDone, onSkip })`, from
  `@jojos-creations/keepwell/pin-screen`, draws "Close the vault": a number pad and two rings, the outer closing on
  the first PIN and the inner on the repeat, green on a match, with a real PIN field a password manager can save and "Not now". A repeat
  that does not match shakes the rings and empties only the repeat. `pinEntry()` is the same entry without a screen,
  for an app that draws its own. SPEC.md "The PIN screen" has the rules. If `onDone` throws or rejects the screen catches it, says the PIN
  did not save and starts over; `onError` hears the error.
- `box.setup({ deviceName, pin, vault })` sets an account up in one call: the account key and recovery code, and with a
  `pin` and its `vault` the PIN-locked recovery copy. It resolves `{ recoveryCode, recoveryCopy, recoveryCopyError? }`;
  a vault that cannot be reached leaves the account set up and puts the error in `recoveryCopyError`, so the code is
  never lost. A new app is: sign in, `box(sync).setup(...)`, `save`.
- The box: `box(sync)` saves a file under a name and opens it by that name, the two calls an app needs.
  `files.save('trip.jpg', photo)` and `await files.open('trip.jpg')`, with `list` and `remove` beside them. A `/` in a
  name makes folders, `open` takes `{ as: 'text' | 'blob' | 'stream' }`, and `save` takes `{ important, onProgress,
  signal }`. A box file is an ordinary File in the Files list, so every app that lists Files sees it. Two devices
  saving one new name at once keep both: the newer edit has the name and the other is renamed `name (other device
  xxxx)`.
- Important files. `save(name, data, { important: true })` marks a file to be kept in more copies; on a pool it keeps
  `importantCopies` of them (default 3, at most the number of drives, set in `pool({ importantCopies })`). A pool
  that cannot find room says so: `list` and `save` give `copies: { have, wanted }`, and `status()` counts the important
  files still short. New pool calls: `important(fileIds)`, `keep(fileId)` (adds copies, never removes) and
  `copiesOf(fileId)`. Saving never removes a copy; `balance` trims what an unmarked file no longer needs, but only once the pool has been
  told which files are important (a box call does it, or `pool.important([])`), so a restart never trims marked files.
- The mark is a flag in the sealed Files list entry, and the record's first byte (clear, outside the seal) tells the store
  which files are marked. A marked entry is written as `files-list` version 2 and an
  unmarked one stays version 1, so a release that reads only version 1 refuses a marked entry with `update-needed`
  instead of sealing it again without the mark. `Files list` in SPEC.md says so, and `files-list` now reads 1 to 2.
- Web allow test vectors in `test/vectors/webAllow.json` for the Swift and Kotlin ports: a code, a grant that opens, bad
  grants that must not, and codes that must read as `ok`, `update-needed` or `bad-scan`. No format changed.
- Safety codes for sharing. `fileShares(sync).safetyCode(email)` gives the code for this account and a person it
  shares with: 60 digits in 12 groups of five, made from this account's sharing key and the one pinned for them, and
  their app shows the same code for this account. When the two people's codes match, no one between them swapped a
  key. For a `key-changed` error, `keyChangeSafetyCode(error.keyChange)` gives the code with the new key, to compare
  before `acceptNewKey`. `markSafetyCodeChecked(code)` notes, for every device of the account, that the user
  compared it, and later codes carry `checkedAt` until either person's key changes. `sharingSafetyCode(a, b)` makes
  the code from two sharing keys directly, and SPEC.md "Safety codes" has test vectors for other apps and the ports.
- Shared collections now pin each collection's owner key for the whole account, sealed under the account key at
  `share-keys/collections.json` (new format `collection-pins`, version 1). A collection this account makes is pinned
  to the owner key it just made, before anything is stored, and a joined collection to the owner key of the first
  record any device of the account takes. Every other device, and the same app after a restart, holds to that pin, so
  a server that swaps in a record and grants under keys of its own is refused with `unreadable`, for the owner too.
  An owner grant for a collection the account never pinned is refused the same way. A store that drops or rolls back
  the pin file is refused with `rolled-back` by any device that has seen it. The `pins` option of
  `sharedCollections` is deprecated: pins an app kept there are still read and carried over to the account.
- State machine tests for sign-in, home computer pairing (devices, private devices, partner computers), account pairing
  and handoff, with fast-check (a new dev dependency): random steps against a model, with replayed, late, out-of-order
  and forged messages from the relay or the folder.
- Coverage-guided fuzzing with Jazzer.js for every decoder that reads bytes from a store, a peer or a person:
  `npm run fuzz -- [target...] [--seconds N] [--jobs N]`, weekly and by hand in the `Fuzz` workflow. `npm test`
  replays each target's seeds and saved findings.
- A new device can ask for its name to be sealed when it pairs: `requestPairing(name, { sealName: true })` writes the
  name sealed under the pairing code, so the folder, and Tiamat Drive's server, no longer read it. An approver on this
  release shows the real name; an approver on an earlier release shows `Device` for that one request, which is why it
  is off until you turn it on. The name in the roster is unchanged and still sealed with the account.
- Two checks against a real network, outside `npm test`, run weekly and by hand from the `Live checks` workflow.
  `npm run check:faults` puts the fake account server behind Toxiproxy (delay, silence, reset, a cut answer, a trickle)
  and fails if any call of the Tiamat provider hangs. `npm run check:live` signs in a test account at the real account
  server, writes, reads, lists, watches, updates and deletes one object, and removes it again; `-- --sign-in` makes the
  test account's refresh token once. A run that could not start exits 2, never 0.
- `relayFreeInvite(invite)` rewrites a home computer invite so the device it pairs never reaches the Tiamat relay: no
  relay address, no ticket, marked private. A device paired this way that cannot reach the computer directly fails with
  `relay-not-allowed`, whatever its `allowRelay` says. Apps that kept their own invite rewriter can use this one.
- `moveAccount(from, to, { leave: true })` signs `from` out when the copy is done and keeps the keys `to` shares, which
  `from.signOut()` would delete. A session's `finishSignIn` after `moveUrl` and `moveWithCode` do this themselves.

### Changed

- Licensing: every source file of the package and of the Swift and Kotlin ports now carries the Exhibit A notice of
  the Mozilla Public License 2.0, and a test holds it. The README's licence section says so and now describes 0.1.0
  to 0.5.0 correctly: they carry the same terms under the title "phonux Public License 1.0.0".
- The package now ships `CHANGELOG.md`, `docs/threat-model.md` and `docs/audits/`, and the README points at the
  shipped copies, names a security contact (support@trytiamat.com) and says the audit reports were written by an AI
  model. The README explains the PIN `vault` (a `SyncPinVault` the app supplies, fed by `pinTokens()`), that the
  recovery PIN is not the locked spaces' PIN, and `requestPairing`'s `sealName`. DESIGN.md names all six runtime
  dependencies and lists the Files key file, reports and the direct connection's STUN server among what the servers
  see; the threat model no longer says new shares compare nothing or that a home computer's files are sealed;
  `SyncKv` and `SyncError` say what they hold. "The server can never open it" now says what holds: the server cannot
  open the copy without the PIN, while the vault's realms are run by others.
- Recovery copy on the account server: apps lock it with the PIN only. A passkey's PRF output is available to any
  page on its domain, and Tiamat would own that domain, so a court order could make it serve a page that opens copies;
  the PIN vault's key is split across realms Tiamat does not run. `lockWithPasskey` and `prfPasskeyLock` are
  deprecated and still work, and `open` still opens a copy locked with a passkey. SPEC.md "Recovery copy" and the
  README say so. No format changed.
- An owner's change to a shared collection no longer takes off an account the server reports as declined or left.
  It stays listed, with that status in `people()`, until the owner calls `remove`; inviting it again takes it off and
  lists it again as new. At a change of write key, the entries the owner's device has taken before are kept beside
  the ones the store lists then, so an entry the store held back at that moment still reads afterwards.
- The README now says when an app should call `signOut()`: only when the user chooses to sign out, never in answer to
  a `signed-out` error, since it clears this device's memory of what it has seen (the sealed counters, the Files
  floors, and the counters of the sharing key and collection pins).
- Behaviour change: `Sync.finishSignIn` and `SyncSession.finishSignIn` now reject with `sign-in-failed` when the
  provider refuses the sign-in code (HTTP 400 or 401). They used to reject with `signed-out`. An app that treated
  `signed-out` from `finishSignIn` as "this sign-in did not work" should check for `sign-in-failed` instead.
  `signed-out` from other calls still means the provider ended the sign-in. A session already signed in to one
  storage now stays signed in when a sign-in to another fails this way.
- `SyncSession.signOut` cancels a sign-in that was started and not finished; its callback is refused afterwards.
- The publish workflow now runs in two jobs. The first checks out the commit, installs without running dependency
  scripts, runs the gate and packs the tarball, and holds no publish identity. The second downloads that tarball,
  checks its sha256 against the first job's, and publishes exactly it through npm trusted publishing; it checks out
  and installs nothing. Provenance is added when the repository is public, since npm refuses it from a private one.
- A Files key change is now final: once the list is sealed under the new key, the earlier keys are dropped from the
  key file, so whoever kept an old Files key can no longer write entries the account's devices open. 0.14.0 devices
  read the shorter key file as they are. On Google Drive, whose listing can lag, an entry added on one device in the
  seconds another device rekeys can drop out of the list; the file itself is kept. See SPEC.md "Files list".
- The privacy text now says what the servers see: DESIGN.md has a section listing it for Tiamat Drive's store and the
  rest of the account server, and SPEC.md, the README and the `tiamat` doc comment no longer say the store cannot tell
  which app wrote a file. The server records the app of each file, a sealed name is the same for one path every time,
  and a Linked devices name is sent to the account server in the clear.
- SPEC.md "Recovery copy" now says which site the recovery passkey must belong to: a domain of its own that serves no
  pages, only the two files that let the native apps use it. A passkey on the sign-in site would let a changed sign-in
  page open the copy the server holds. Only native apps lock with a passkey; the web build offers the PIN lock. No app
  ships the passkey lock until that domain is chosen. No code or format changed.
- `check:live -- --sign-in` and `check:home` wait 15 minutes for the browser sign-in, and send the account server a
  `wait_until` time, so an Allow pressed after they stop listening gets a page that says so rather than a refused
  connection.
- Hand-written code swapped for vetted libraries, with no change to any stored or sent format:
  - SHA-256 without waiting is `@noble/hashes`; base64, base64url and Crockford base32 are `@scure/base`.
  - The home computer's files and the Node folder store are written with `write-file-atomic`.
  - `keepwell-home` reads its options with Node's `parseArgs`, so `--port=9` now sets the port, a bare `--` ends the
    options, and `-x` is read as a flag rather than a word.
  - The Kotlin port's HKDF is Bouncy Castle's.
  - Three copies of the base64 decoder are now one, `fromB64url`, which reads either alphabet.
  - The OAuth sign-in's state, PKCE verifier and challenge, nonce, callback check and token requests are
    `oauth4webapi` 3.8.9, a new runtime dependency. A generated state or nonce is now 32 random bytes rather than 16.
    The token request's content type names UTF-8, it asks for JSON, it does not follow a redirect, and outside a
    browser it sends a `user-agent`. A callback that repeats its `state` or `code`, or carries an implicit-flow
    `token` or `id_token`, is refused as not started on this device, and a refresh with an empty refresh token signs
    out without a request. The token endpoint's answer is still read by keepwell, so error codes, kept tokens and the
    nonce check are unchanged.
- The Swift and Kotlin ports read text as the TypeScript package does where the shared vectors did not look. A new
  vector file, `test/vectors/bytes.json`, pins each case:
  - base64: both ports read standard and url alphabets, padded or not, skip ASCII whitespace and drop stray low bits
    in the last character, as `fromB64url` does. Kotlin used to refuse `+` and `/`. Swift used to refuse them too,
    and padded a short group itself.
  - A code or invite pasted with any character JavaScript's `\s` matches, such as a no-break space, now reads on
    Android. Swift now drops exactly that set: before, it also dropped U+0085 and kept U+FEFF.
  - Kotlin reads a JSON number as JavaScript does, so `"format": 1.0` is format 1 and a MAC field of `65536.0` or
    `6.5536e4` is checked as `65536`.
  - Kotlin's `UrlConnectionHttp` turns caching off, as Swift's client already did, and takes `totalMs` (default
    120000), a limit on the whole request, so a server that trickles its answer cannot hold it open.
  - A huge `expires_in` from the token endpoint is read as one year in both ports. Before, Swift trapped on the
    multiply and Kotlin wrapped to an expiry in the past.
  - A sign-in redirect that repeats a parameter takes the first value in both ports, and Swift reads `+` as a space,
    as the TypeScript package does.
  - Kotlin depends on Bouncy Castle 1.84, up from 1.82.
- The doc comments of `SyncRecoveryCopy` and `SyncPinVault` say what the PIN lock holds against, as the README and
  SPEC.md do: the server cannot open the copy without the PIN, and that holds only while the vault's realms are run by
  others than the account server's owner.

### Fixed

- Fixed: a move that failed at its last step, such as when the note in the old storage could not be written, deleted
  the account key and this device's keys, so the device ended unpaired and a retry did not bring them back. A failed
  move now keeps them, and the device stays paired. After a failed `moveAccount`, do not call `to.signOut()` either.
- Fixed: a device that signed in to the storage an account had moved to before it heard of the move lost its keys and
  had to pair again. It now keeps them when that storage holds the account key the device already has.
- Fixed: after a move to another storage, no device of an account with a membership had a role: the founder could not
  let a device in, change a role or remove a device, and an admin could not either. A move now carries the device's
  signing key with the rest of its place in the account, and a device that follows to the new storage does too, so
  every role holds. An account that a 0.14.0 build moved is not repaired by this: its devices made new signing keys
  there, and the founder code written down at founding (`becomeFounder`) is the way back for the founder; the other members have to be removed and paired again.
- Fixed: a pin file sealed again after a 0.14.0 device removed a device is tried again at a later key check or after a
  restart when the first write failed, until it is done.
- Fixed: a home computer sent the text of a file system error, which names a path under its owner's home folder, to a
  paired device. It now sends a fixed sentence for anything that is not a `SyncError`.
- Fixed: `keepwell-home` refuses an option it does not know (`--no-realy`, `--privat`, `-x`) with `unknown option` and
  exit 2, where it used to drop it and carry on, which could start with the relay on. `--help` and `-h` print the
  help, and `--port=9` and `--` read as `node:util` `parseArgs` reads them.
- Fixed: the recovery PIN screen could not undo a typo in the first PIN. The repeat now has "Start over", which goes
  back to the first PIN, and a mismatch says so. While `onDone` runs the screen says it is saving, turns the field
  read-only, disables the buttons (so "Not now" cannot answer a save in flight) and says the PIN is set only after `onDone` resolves.
  Digits typed into an input, a text area, a select or an editable element of the page no longer go into the PIN.
  The lead no longer says the PIN is the only way back or that Tiamat cannot read it; it says to keep the recovery code too.
- Fixed: the README's locked space example now compiles (`card: card.card`, a typed `argon2id`), and a test compiles it.
- A founder's record put in `members/founder.json` without the account key no longer keeps an account from founding
  its membership. `foundMembership` still refuses over an unbound founder's record, which an earlier version may have
  written, when the account's roster entry for that founder carries the record's signing key, or this device has
  pinned that key for it; over any other it founds the membership.
- Fixed: the owner of a shared collection made on 0.14.0 could not open it on this build, since it has no pin in the
  account's folder. New `sharedCollections(sync).adopt(id)` opens such a collection and pins its owner key for every
  device of the account; an app calls it once per collection after the user confirms the collection is theirs, when
  `open` rejects with `unreadable`. An app that passed `pins` in 0.14.0 needs no change. Collections made on this build
  are pinned at `create`.
- Fixed: an account founded on 0.14.0 could get no founder back once every device was lost. `becomeFounder(founderCode)`
  on a device with no founder anchor now takes the folder's founder record as the anchor when the founder code opens
  the key sealed in it, though no device has bound that record under the account key yet.
- On Google Drive, Dropbox, OneDrive and a home computer, whoever could write the account folder could put a founder
  of their own in `members/founder.json`, and every device reading it took that founder for good: the account could
  then no longer pair a device or cut one off. The founder's record now carries a binding made with the account key,
  beside its signature, and a device reading the membership for the first time takes only a founder bound under the
  key it holds. A founder put there without the key is passed over, so pairing and cutting off work as in an account
  with no membership. A founder's record from an earlier version, or from before the account key changed, is bound
  on the next `renewMembers` of any device that has read the membership, and the device that changes the account key
  binds it under the new key. Older versions still read the record, and ignore the binding.
- A home computer lets one computer in per partner invite even when two requests carrying it arrive at once. Before,
  both could pair while the computer read whether it was locked.
- A home computer remembers a request until the time the request states has passed too, up to an hour, so one refused
  because the device's clock ran fast cannot be sent again by the relay and served once the computer's clock catches
  up. A request dated more than 50 minutes ahead is still forgotten after the hour.
- Damaged data from a store or a peer now fails with a `SyncError` everywhere fuzzing reached, where before some of it
  threw a plain `TypeError` or `DOMException`:
  - An account file that is JSON `null`, an array or a number reads as `unreadable` (a device holding the key reports
    `changed`), and one whose MAC is not base64 reads as not signed.
  - A pairing request in the folder that is `null`, an array, or has a MAC or device key that is not base64 is refused
    with `wrong-code`.
  - A home computer answers a paired device's request that is JSON but not an object with an `http` error, where
    before the request failed inside the computer and got no answer.
  - Any base64 field that is not base64 throws `SyncError` `unreadable`.
- A request that passes its own `signal` keeps it: the provider timeout is added with `AbortSignal.any`, where before it
  replaced the caller's signal.
- Fixed: a Files key change no longer drops the earlier keys while a record it could not seal again (one in a later
  format, or older than this device has seen) is still under one, which would have left that entry, and the file key
  in it, opening on no device. The earlier keys stay until a later reseal finds nothing left behind.
- Fixed: marking a file important (`box.save(name, data, { important: true })` or `filesList().setImportant`) now
  waits until every device of the account states that it reads `files-list` 2. Before, a 0.14.0 device left the marked
  file out of its list with no error. While one does not, the call rejects `update-needed` (`other-device`) and writes
  nothing, so an app ships 0.15 to every device before it offers the mark.
- Fixed: `recoveryCopy.lockWithPin` on an account that already has a copy no longer leaves a stored copy that no PIN
  opens when storing the new one fails. The old copy is deleted (best effort), so `status()` says there is none, and
  the call still rejects so the app locks again.
- Fixed: setting an account up can be repeated after a failure. If the account file landed and its answer was lost
  (a gateway timeout, a dropped connection), `setUpAccountKey` and `box.setup` no longer delete the key and answer
  `already-set-up`: they find the file names this device's key and carry on. If the setup stopped after the account
  file, before the recovery file was stored, calling it again, also after the app restarted, stores the recovery file
  and resolves a code; before, the account had no recovery code and none could be made after a restart. Until it
  finishes, this device keeps the two setup keys in its key store.
- Fixed: removing a box file for good and `box.tidy()` no longer strand bytes. The record that holds a file's key is
  removed only after the file's bytes are, so a failure (a dropped connection, a save that stopped part way) leaves
  something to try again and `tidy` carries on past one file's failure, then rejects with its error. A stopped
  `box.save` removes the chunks it stored. A version that no history lists, with no index and not written to for a day,
  is a save that stopped for good and no longer keeps its file from being purged. `filesList().sweepBin` takes
  `{ before }` to do that work while the record is still there.
- Fixed: a `box.save` that finished while another device removed the same name was listed nowhere, and its bytes were
  deleted 30 days later. The save now takes the name out of the bin, so a resolved save is listed.
- Fixed: `box.setup({ pin, vault })` on a storage with no recovery copy (anything but Tiamat Drive) dropped the PIN and
  reported the same as a setup with no PIN. It still sets the account up, and now returns `recoveryCopyError`, a
  `not-stored` `SyncError` saying the PIN was not used and the recovery code is the only way back. An app checks
  `sync.recoveryCopy !== undefined` before it shows the PIN screen.
- Fixed: moving an account to another storage (`finishSignIn` after `moveUrl`, `moveWithCode`) deleted the account key
  on the device that moved and, when each followed the move, on every other device, because the old storage was signed
  out with `signOut`, which deletes keys the new storage shares. A move now leaves the old storage without deleting any
  key. `signOut` itself is unchanged.
- Fixed: after a 0.14.0 device removed a device, the pin files stayed under the retired key and devices of this build that
  had not read them, and devices paired later, got `unreadable` from every sharing call. A device of this build that takes
  the new key seals the pin files again under it when they are exactly the files it last read; a file that is not the one
  it read stays refused. A device of this build that never read the files cannot do this, so when no other device of
  this build had read them, they stay `unreadable` until a pin is written again from one that can.
- Fixed: `signOut` during an unfinished setup left the account key in the key store: it now also deletes the two keys a
  setup keeps until its recovery file is stored.

### Security

- Security: a device removed by a 0.14.0 device can no longer have a pin file it rewrote under the retired key taken
  for the account's own. A device of this build seals again, and reads, only the exact bytes it last read; a device that
  has not read the file under this build yet still goes by the counter alone.
- Security: `pinEntry` and the PIN screen refuse a first PIN that is all one digit, a run (234567, 876543), one block
  typed again (1212, 123123) or among the most common PINs (1234, 123456, 112233 and a short list more), and say so.
  `PinEntryState` has a new `weak` flag. The shortest PIN stays 4 digits.
- Security: `signOut` now deletes the account key and this device's own keys from the `keyStore`, so the next sign-in
  on that device pairs again or recovers with the recovery code instead of being paired at once. Plain files and the
  account stay as they were. Behaviour change: an app that signed out and in again to refresh a session must not call
  `signOut` for that; a `keyStore` shared with another sync of the same account loses the key for it too.
- Handoff: whoever could write the storage folder could put back an item a device had already marked done, and the
  device offered it again until it expired. `done` now notes each item in the device's own storage (never in the
  folder) until it expires, and `inbox` leaves out every noted item, also after the app restarts. Signing out
  forgets the notes. Nothing in the folder changes, so older versions read handoff as before. The note is a new
  format in the device's storage, `handoff-handled` version 1 (SPEC.md "Handoff"); a note from a newer keepwell
  makes `inbox` and `done` reject with `update-needed`.
- Security: a removed device can no longer write the pin files. A rotation now seals `share-keys/pins.json` and
  `share-keys/collections.json` again under the new account key, and a device refuses a pin file still under a retired
  key unless it is the one that device last read, so a safety code or collection owner key planted under a retired key
  is not taken.
- A delayed or replayed delete can no longer remove a newer file on a home computer. The device now says which
  revision it means to delete (`remove` takes an optional `ifRev`, and `SyncProvider.remove` an optional third
  argument), and the home computer leaves a file that has changed since and answers `conflict`; the engine takes that
  to mean the file is newer and lets the next pull weigh it against the delete. A device also sends its changes to one
  home computer one at a time, each sealed later than the last, and the home computer refuses a copy older than a
  change it has applied from that device while it runs, not only after a restart. Both are named `home-order` in
  the formats a device states. A change that is refused as older than one already applied (a device restarted with its
  clock behind, or two processes of one device sending in the same millisecond) fails with an `http` error before
  anything is applied, so a later attempt can send it again. Devices and home computers from before this release work as they did: a remove without
  a revision deletes what is there.
- Sharing with a person now remembers their sharing key. The first `shareWithAccount` to an email, or the first
  shared collection invite to it, pins the key Tiamat gives for that email, for every device of the account. A later
  share or invite that gets a different key, or a different account, stops with the new `SyncError` code
  `key-changed` and seals nothing; `error.keyChange` holds the pinned and the new key. Once the user has checked with
  the person, `fileShares(sync).acceptNewKey(error.keyChange)` pins the new key. The pins are kept sealed under the
  account key at `share-keys/pins.json` (new format `share-pins`, version 1), so `share-keys` is now a reserved app
  folder name. A store that drops or rolls back that file is refused with `rolled-back` by any device that has seen it.
- A relay ticket's expiry is read only as the plain digits it was signed with, so `verifyTicket` and `ticketExpiry`
  refuse the same ticket spelled `01767…`, `+1767…`, with spaces or in hex, which they used to accept.
- A store can no longer make a device delete or replay files by misreporting times. On a sealed store a device now
  opens a file before it treats it as older than a delete, so a listing that dates a remade document too early does
  not remove it, and an old copy listed with a late time is dropped once it opens as old. A listing that names a move
  note the store cannot produce no longer reports the account as moved. A move note withdrawn by moving back is
  remembered by the devices that saw it, so the store serving it again does not refuse their writes; a later real
  move is still obeyed. Removing the old copy after a move reads the note and each file's edit time from the files
  themselves, not the listing. Pooled storage still trusts the times its drives report when it balances copies: not
  changed here.
- A store or home computer that sends back too much is refused with an `http` `SyncError` instead of being buffered
  without end:
  - One answer is read up to 256 MiB, or 32 MiB when read as JSON or text; the read stops there, and a declared length
    over the limit is refused before any of it is read. A listing stops at 10,000 pages or 1,000,000 entries, Drive and
    Dropbox included. The limits are the new `maxBodyBytes`, `maxJsonBytes`, `maxListEntries` and `maxListPages`
    options of every provider (and of the other store clients that take request options).
  - OneDrive follows a `nextLink` only when it is an https address on Microsoft Graph, so the access token is never
    sent to another host, and stops at folders nested more than 32 deep.
  - Dropbox's watch waits at most 5 minutes when the server asks for a backoff.
  - A home computer's answer on the home network is read up to 64 MiB (`maxAnswerBytes`), and the size it states for a
    file is checked against `maxFileBytes` (default 512 MiB) before memory is set aside for it.
- Files never go back. Each device now remembers the newest copy it has seen of every Files list entry, every file's
  current version and history, and the Files key file, on every store, not only Tiamat Drive. A store that hands back
  an older one gets `rolled-back` and nothing is written over it. `list()` leaves such an entry out, shows the rest,
  and counts it in the new `SyncFilesListing.rolledBack`; show a one-line notice above the list while it is above 0,
  and list again to try again. A sweep leaves such an entry or file alone, so a restored file is never emptied from
  the bin because the store handed back the trashed copy. A replayed Files key file is refused rather than replaced by
  a new key. Signing out forgets what was seen, as for documents.
- The home network listener (`serveHomeOnLan`, and `startHomeComputer`) no longer holds whatever anyone on the
  network sends it. It reads the first bytes of a request, refuses anything that is not a sealed request, and lets a
  device that is not paired send at most 64 KiB; only a paired device may send up to 64 MiB. It caps connections
  (32 at once, 8 per address), the bytes it holds across all requests (128 MiB) and the time a request may take
  (10 s for the headers and first bytes, 10 s between bytes, 2 minutes in all). A refused request is a 413, 431 or 503
  and a closed connection, which a device treats as an address that did not answer. Change any of these with the new
  `limits` option (`HomeListenerLimits`, defaults in `HOME_LISTENER_DEFAULTS`); `limits.acceptFrom` closes connections
  from addresses you do not want before anything is read. `HomeHost` has a new method, `senderOf`, which the listener
  uses to make the check.
- Through the Tiamat relay, a home computer answers at most 32 requests at once and drops the rest, which the device
  times out and sends again, and it no longer opens a request longer than 64 KiB from a device that is not paired.
- A nearby share checks a request's access value with WebCrypto's constant-time HMAC verify instead of a string
  compare, so a neighbour on the network cannot time its way to the value.

## 0.14.0

- Audited before release: `docs/audits/0.14.md` in the repository says what was read, what was found and what
  is still open. Fixes from it:
  - A document named `toString`, `valueOf`, `hasOwnProperty` or `__proto__` is now pushed like any other. Before,
    `push` answered that it was deleted and never uploaded it.
  - In a sync session, a failed save to the device no longer stops the saves after it.
  - The token request, the Linked devices calls and the account events poll now give up after 60 seconds.
  - Google Drive uploads use a random multipart boundary, so no file's own bytes can cut it short.
  - A Files list record whose name a writer would refuse is no longer listed, and `get` rejects it as `unreadable`.
  - A locked space file with a malformed header rejects with `unreadable`.
  - Swift and Kotlin ports: `keys/files-key.json` and `files-list/<id>` are clear paths, and `areas` and `files-list`
    are reserved app folder names, as in the TypeScript package.
  - The publish workflow takes only a full commit id, checks the changelog names the version, and can rehearse.
- keepwell is licensed under the Mozilla Public License 2.0, in place of the keepwell Public License 1.0.0. Versions
  already published keep the license they shipped under.
- Shared collections now have one limit per owner for what editors write across all their shared collections together,
  instead of one per collection. `sharedCollections(sync).sharedLimit()` reads `{ limit, used }` and `setSharedLimit(bytes)`
  sets it (`unauthorized` on a locked account for a device that is not an admin or the founder). `create`'s `limit` is
  now optional and left out of the request when absent. `create`'s `limit` and `SyncCollection.setLimit` still work but
  do nothing against an account server with the joint limit, and are deprecated. A `quota` rejection from `add` now
  says the owner's space for editors across their shared collections, or the owner's own space, is full. Needs an
  account server that answers `sharedLimit` on `GET /v1/collections` and takes `PUT /v1/collections/limit`. Minor bump
  at the next release.
- Web allow, phone first: `startWebAllow()` takes no account id. A page makes a one-time key, secret, request id and a read
  secret (`readSecret`, and `readHash` to tell the server) and the `tw1.` text for a QR code; the phone that scans it
  brings the account. `waitForGrant` resolves `{ filesKey, accountId }`, taking the account from the grant, and opens it
  only when the MAC (which covers `accountId`) holds, keeps waiting after a bad one, and drops the key and secret at
  2 minutes or the first good grant. The grant is `{ v, accountId, enc, sealed, mac }`. `answerWebAllow` is the phone's
  side: it refuses a scan that is not the pending request, needs the phone's own unlock, seals the Files key to the page
  and signs the grant; three wrong scans in an hour block approvals on that phone for an hour (`webAllowBlockedUntil`).
  A phone with no valid pending id refuses with `not-claimed` and counts nothing. `webAllowRequestId` reads the id from
  a code so the phone can claim it at the server first, and `isWebAllowRequestId` checks the one id form (32 lowercase
  hex digits). New format `web-allow`, 1. Transport is left to the caller.
- The Files list: `filesList()` keeps the names, folders and each file's key, size and modified time for the things a user
  means as Files, with a bin that holds a trashed entry 30 days (`list`, `get`, `addFile`, `addFolder`, `rename`, `move`,
  `update`, `setFileKey`, `trash`, `restore`, `listBin`, `purge`, `sweepBin`, `reseal`). It is sealed under a new per-account
  Files key, not the account key: `filesKey()` makes it on first use, `rekeyFilesKey()` replaces it and seals the list
  again, and `revokeDevices` does the same as part of a rotation. Each entry is its own record at `files-list/<id>`, so
  two devices adding at once keep both. A session that holds only the Files key reads the list with
  `filesList({ key })`. New formats `files-key` and `files-list`; older builds ignore both, but one that revokes a device
  leaves the key file under the retired account key until a current build replaces the Files key. `files-list` is now a
  reserved app folder name. Each file's own key is not changed by a rekey; see DESIGN.md "Files list".
- Phone storage limits: `limitedFiles(files, limitBytes)` refuses a write that would take a device past its own limit
  with a `quota` error. `placeCopies(placement, bytes, holders)` chooses which devices keep a copy under a policy's
  placement, by room left and with existing copies kept. Phone-to-phone copying does not use placement yet.

## 0.13.0

- Older versions and deleted files: `saveFileVersion` replaces a file and keeps the version it replaced for 7, 30 (the
  default) or 90 days, or without a limit; `fileHistory` lists what is kept; `keepFileVersion` (for good) and
  `deleteFileVersion` act on one version; `trashFile`, `restoreFile` and `purgeFile` give a file a Recently deleted
  state; `sweepFiles` removes what has stayed past its time. An old version is restored by saving its bytes again,
  which writes a new version. Kept copies count toward the user's space until they are swept. New format
  `file-history`, a file beside the head that older builds ignore.

## 0.12.0

- `sharedCollections(sync)`: share a folder, Space or playlist on Tiamat Drive with other Tiamat accounts, to view or
  to edit. The owner makes one with `create`, invites by email, changes roles and removes people (new keys each time
  someone leaves, so nothing written after opens with what they held) and sets how much editors may fill. A guest sees
  `invites()`, answers with `accept`, `later` (Not now, which keeps the invite) or `decline`, and can `leave`. Joined
  accounts read entries and editors add them. A device remembers each collection's owner key (`pins`) and takes no
  record from another. Needs an account server with `/v1/collections` that names the caller as `account`. On a locked
  account only an admin or the founder changes shares: the others reject with `unauthorized`.
  An `unauthorized` with status 403 no longer refreshes the access token and repeats the call; only a refused token
  (401) does.

## 0.11.0

- Account events: `tiamatEvents({ token, onChange })` listens to the Tiamat account server and calls `onChange`
  with the topics that changed (`entitlements`, `purchases`, `sign-ins`, `account`, `credits`) the moment they do,
  so an app reads a purchase or a sign-in again at once instead of polling for it. While no socket can be opened it
  asks every two minutes and reports the same way, and against a server that keeps no events every poll reports
  "anything may have changed", as polling did. New format `account-events`. Needs an account server with
  `GET /v1/events`.

- Shared collections, the formats and checks: a collection's owner-signed record of keys and people, grants sealed
  to another account's sharing key with a signed invite, entries stored under their own hash and signed by the write
  key, and the write signature a store checks. Three new formats, `collection`, `collection-entry` and
  `collection-grant`. Not yet reachable from the package: the account server and client come next.

## 0.10.0

- A file sent straight to this account can be reported: `report(reason, detail?)` on an offer from
  `directSends(sync).offers()` and on the file `accept()` returns. Report before declining or `done()`, after which
  the server no longer takes it. Needs an account server with `POST /v1/sends/<id>/report`.
- A locked store, Tiamat Drive or a home computer, now serves a newly paired device on its join pass for one day from
  when it takes the pass, not seven; the device must be admitted as a member within that day. Passes signed up to seven
  days ahead are still taken, so older apps keep pairing. New `LOCK_JOIN_SERVES_MS` in `./lock`; partner computers pass
  on the end each pass serves to, so a partner that hears of a pass later does not serve it longer.
- A file shared to this account can be reported: `report()` on a share from `inbox()` now sends the report signed
  in as its recipient, where it rejected with a `TypeError` before. Needs an account server that keeps reports of
  account shares; an older one answers the same and drops the report.

- A home computer can be locked to the account's members, as Tiamat Drive can: `Sync.lockStore()`,
  `Sync.unlockStore()` and `Sync.storeLock()` now work on `home()`, and a locked computer refuses a paired device that
  is no member with `not-member` and status 403 until it proves itself. Locking needs every member to read the new
  format `home-lock`. Partner computers carry the lock: a lock, an unlock or a removal made on one reaches the others
  on the next mirror, a computer joining a locked group takes the lock first, and locking waits with `update-needed`
  while a partner runs a keepwell without it. Holders on one network (`mesh`) do not carry it yet, so a computer
  that meshes cannot lock. `SyncStoreLock` gains `binds` and `format`, `SyncStoreLockStatus` gains `changes`, and
  `on` and `off` take the founder's signed change on a store that counts them.

## 0.9.0

- `Sync.lockStore()` refuses with `update-needed` (`outdated: 'other-device'`) while a member device runs a keepwell
  that does not state it reads the new format `store-lock`, since the locked store would shut it out.
- Store lock, the device's side: `Sync.lockStore()`, for the founder, locks Tiamat Drive to the account's member
  devices, `Sync.unlockStore()` undoes it and `Sync.storeLock()` reads the state (null on a provider whose store
  cannot lock, which is every one but `tiamat()`). Nothing else changes for an app: a device proves itself when the
  store asks, hands the store each membership change it makes, gives a device it pairs a pass, and a founder whose
  time ran out, or a device with the founder code, is let back in against the store's copy. A locked store rejects a
  device that is no member with `not-member` and status 403, and `fileShares`, `trustedAccounts`, `directSends`
  and `linkedDevices` prove the device the same way. Unlocking writes to the folder what was signed against the store's copy and had not reached the folder yet.
  `SyncProvider.storeLock` is the provider's side. An
  account server without the lock routes reads as not locked, `lockStore()` on one rejects with `http` 404, and a
  store that cannot say whether it is locked never fails a sync. A device that holds no founder of its own and uses
  the founder code against the store's copy keeps none of the members or removals there and admits members again.
- The nearby route of a share link. `nearbyShare(upload, source)` serves a file just shared with `shareFile` from
  this device on the local network, and its `link(addresses)` is the link to show as a QR code. On Node,
  `serveNearbyOnLan` runs the listener. A receiving app calls `openNearbyLink(link)`, which needs no account
  server, and puts its `route` before the web in `downloadFile`. Chunks are sealed from the source when asked for,
  so a receiver nearby need not wait for the upload. The head, card, index and key are signed by a key named in the
  QR link, so another holder of the link cannot pass off a file of its own. `shareFile` now also returns the head it
  wrote and its chunk size, and `parseShareLink` takes the hint. New format `lan-files` (SPEC "Nearby route").
  Apps on keepwell 0.8 refuse a QR link, even for the web, so show it only to apps on this release or later.

- Direct send, the second half. `directSends(sync).send({ to, fileId, fileKey, name, type, size })` offers a file on
  Tiamat Drive to a trusted destination; `offers()` lists what others offered this account, with the name it saved
  the sender under and the file's name, type and size, for "Accept file from N?"; `accept()` then gives a route for
  `downloadFile`, and `decline()` says no. The sender's `sent()` shows nothing of who took what. Offers are version 2
  of the `share` format (SPEC "Direct sends"). Needs the account server's `/v1/sends` routes.

- Trusted accounts, the first half of direct send. `trustedAccounts(sync)` keeps the list of who may send this
  account files and who it can send to: `invite({ name })` makes a code to show as a QR code or pass by message,
  `join(code, { name })` takes one, and each side then `allow()`s or `decline()`s the other, one-way and by its own
  choice; `check()` reads the answer and saves the entry it carries. `list()` and `remove(id)` manage the list.
  Names, tokens and keys are sealed under the account key, and nothing is addressed by email. New format
  `trusted-accounts`. Needs an account server with `/v1/trust` (tiamat-account). SPEC.md "Trusted accounts".
- `SyncSharedFile.report(reason, detail?)` reports a share to the people who run the server, with no sign-in sent;
  `SHARE_REPORT_REASONS` lists the reasons.
- Sharing in one call: `fileShares(...).shareFile(source, { name })` makes the file, its link and its card and
  returns the link at once, while the upload runs on (`SyncShareUpload.uploaded`); whoever opens the link early
  waits, and gets the file's bytes once the upload has ended (a version's index is written last), so a reader of
  a large file needs a `waitMs` to match. The file is stored only for the link unless `keep` is set.
- A shared file can carry a card (`SyncShareCard`: name, type, size, the sender's own name), sealed under the file
  key at `files/<fileId>/card`: `Sync.setFileCard` and `Sync.fileCard` write and read it, and
  `SyncSharedFile.card()` reads it for whoever opened a share. New format `share-card`; a build without it never
  reads the file. `Sync` gains two required members, so a hand-made `Sync` in an app's tests needs them.
  `moveToNewKey` takes the card to the new key.
- Home computer, files of any size. A device now reads and writes a file bigger than 4 MiB a part at a time, on
  every route, so the Tiamat relay's 8 MB a message no longer limits a file: the provider's `read`, `write`,
  `writeNew` and long `readRange` do it without the app doing anything, and partner computers mirror big files the
  same way. The computer holds a file's parts in memory until the last one and then writes it in one step; it takes
  files up to 512 MiB unless the app sets `createHomeHost({ maxFileBytes })`. `HomeFiles` gains an optional
  `stat(name)`, which spares the computer reading a whole file to learn its size; `folderFiles` has it. A device on
  this release still works with a home computer on an earlier one, and the other way round, with the earlier limit.
  Operations in SPEC.md "Big files".
- Home computer, a removed partner loses the key. Removing a partner computer (`removeDevice` of a device whose
  `partner` is true) now gives the group a new key and a new relay gate that the removed computer never receives.
  Paired devices and the remaining partners follow by themselves, on their next request, after checking a signature
  only the computer the group started on can make; nobody paired on this release pairs again. A device or partner
  paired on an earlier release holds no key to check that signature with, reports `signed-out` after a removal, and
  is paired again. A removal is now final for that pairing whatever a partner's shared state says; a device pairs
  again as a new pairing, and a computer removed as a partner joins again from a new folder. Invites made before the change stop working.
  `HomeHost` gains `onKeyChange(listener)` and `earlierGates()`; `connectHomeRelay` and `advertiseHome` already
  follow a change. A stored pairing gains `rot` and `gen`, which an app that keeps the token as an opaque string
  never sees. Needs an account server that knows `gate-was` (tiamat-account, same day); against an older one a
  device away from home pairs again after a removal. What a removed computer can still do, and for how long, is
  stated in SPEC.md "Changing the key".
- Home computer with no window. `startHomeComputer({ dir })` from `@jojos-creations/keepwell/node` runs a whole
  home computer in one call: files and key under `dir`, the listener for the home network, the announcement, the
  mirror with a partner, and the Tiamat relay once signed in (`signInUrl`, `finishSignIn`, `signOut`). `fileKv(path)`
  is the `SyncKv` it keeps its state in. The package now installs a command, `keepwell-home`: `run` is the
  computer, and `status`, `invite`, `devices`, `remove`, `join`, `signin` and `signout` talk to the one that is
  running; `service` prints a launchd or systemd definition that starts it at login. It signs in as the OAuth
  client `keepwell-home`.
- Phones copying to each other: `HomeHost.mesh({ fetch, finder })` keeps a holder's files the same as those of every
  other holder of its partner group it can reach on the network, so phones on one Wi-Fi sync with no computer in the
  middle. One of each pair copies (the one that joined the other, else the one whose room sorts first), with a
  record of the last match per pair. `localHome(host)` and `HOME_LOCAL_URL` let the phone's own app pair with its
  own holder and read its files with no network. Rules in SPEC.md "Holders on one network". Additive on the wire:
  the answers to `partner` and `list` now name the holder's `room`, and a meshing holder's entry in the shared
  state carries `joined` and `device`; older partners ignore both. A holder answering a meshing one proves which
  device it is (`partner` takes a `nonce` and the answer adds `device` and `proof`), and every request of a pass
  names the holder it is for (`to`), which any other holder refuses: holders share the group's key, so neither the key
  nor the address tells them apart. A key the group changes to when a holder is removed reaches the others through
  the mesh, as it does through the mirror.
- The name a home computer announces on the network now ends in six random characters, since partners share the
  tag it was made from and took each other's name. Devices find a computer by the `id` record, as before.
- Partners: a file both already hold at the same content revision is recorded as matching without being read.
- People: a member device can be linked to a person. `Sync.linkPerson(deviceId, { provider, subject, label })`, for a
  member above the device or the founder for its own, states who carries it, and `null` takes that back;
  `Sync.claimPerson(person)` is a device's own unconfirmed word, such as who `Sync.identity()` resolved, for a
  member above it to confirm; `Sync.people()` lists the links, the open claims, and each person with the highest
  role among their current devices. Links are signed statements in new files, `members/person-<deviceId>.<by>.json`,
  which earlier versions and the Swift and Kotlin ports pass over; no existing file changes. A link gives and takes
  no access: roles stay on devices. keepwell does not check that the person is who the signer says. `Sync` gains
  three required methods, so a hand-written stand-in needs them. Format and stated limits in SPEC.md "People".

## 0.8.0

- Version safety. Every device and home computer now says which keepwell it runs and which version of each format
  it reads: `syncSpeaks()` is this build's statement, `SYNC_FORMATS` and `SYNC_KEEPWELL_VERSION` its parts,
  `SyncDevice.speaks` (from `Sync.devices()`) what each device on the account last stated, signed under the account
  key and null for a device on 0.7 or earlier, and `syncReads(speaks, format, version)` answers whether a side
  reads a version. A home computer states it in its hello answer (`HomeOptions.onSpeaks`), and a device in its
  pairing and its first request after each hello (`HomeDevice.speaks` from `HomeHost.devices()`).
- New error code `update-needed`, with `SyncError.outdated` saying which side to update (`this-device` or
  `other-device`), and its own sentences from `describeSyncError`. A file, sealed body, stream chunk, locked space,
  pairing request, recovery file, invite or account file written in a format newer than this build reads now
  rejects with it, where it used to reject with `unreadable`, `wrong-code` or `not-paired`; damaged data still
  reports those. An app that matches on `unreadable` to mean "written by a newer version" matches `update-needed`
  instead. A pairing request from a device before 0.5 is `update-needed` naming the other device. A store that
  answers HTTP 426 is `update-needed`. Member, area and policy records in a later format are still skipped.
- Home computers: a request in a channel version the computer does not open gets an unsealed version notice in
  place of silence (the body of the 400 on the home network; `homeVersionNotice` for a listener of an app's own), so
  the device reports `update-needed` instead of timing out. A request the home computer does not know is answered
  `update-needed`. A device never moves to an older channel version because of a notice.
- Compatible with 0.7.0 both ways: nothing 0.7.0 reads has changed, and the new fields sit where 0.7.0 and the Swift
  and Kotlin ports ignore them. `test/compat.test.ts` runs every published version against the tree and holds each
  to a table of its known failures. Format list and rules in SPEC.md "Versions".
- Phones: `@jojos-creations/keepwell/phone` is keepwell for an app's web view. The app answers a `PhoneBridge`
  of named calls, and `phoneFiles`, `phoneKv`, `phoneKeyStore`, `phoneFetch`, `servePhone` and `phoneLan` turn it
  into the files a home host holds, the settings and key stores, a `fetch` that goes out through the app, a
  listener other phones reach, and the transport `advertiseHome` and `findHomes` (exported here too) announce and
  find phones with. The entry pulls in nothing from Node. The calls are in SPEC.md "Phone bridge"; no phone app
  answers them yet, so they may change before one ships.
- A policy is now taken only in its one spelling (no whitespace, keys in order, areas by name), so a body with a
  key given twice is refused. `setPolicy` has always written that spelling.
- Store lock, the store's side: `@jojos-creations/keepwell/lock` is what a store that runs code keeps and checks so
  that it serves only current members of an account. `lockOffer(shelf, files)` takes membership files into the
  store's copy, keeping only those that check; `lockState(shelf)` reads the members from it; `checkLockProof`,
  `checkLockJoinPass`, `checkLockJoining` and `checkLockRelease` check what a device signs for the store, and
  `lockProof`, `lockJoinPass`, `lockJoinSecret`, `lockJoining` and `lockRelease` make those. `LockShelf` is the
  storage a store supplies. Nothing in `Sync` uses it yet, and no existing file or format changes. Format, the
  Tiamat Drive calls and stated limits in SPEC.md "Store lock".
- Fixed: an area named `constructor` is an area like any other. Before, a device read what every object inherits as
  the rule it remembered, and the area's rule number was no number. What a device remembers of other devices' signing
  keys is kept the same way, so a device id of that name is pinned like any other.
- Phones: a read that lands while a write is between its two files waits for the write instead of failing, and a
  listener that throws while phones are being found no longer keeps the sighting from the others (it goes to
  `onError`).
- Fixed: a removal naming the device id `__proto__` or `constructor` is now remembered like any other. Before, the
  first wrote a number onto what every object in the process inherits from, and the second was forgotten on the next
  restart, so a member removed under that id could come back.

- Downloading through several routes: `downloadFile(routes, { fileId, fileKey }, { write, ... })` reads one file
  version from several places at once, such as the sender's device nearby and the account server, taking each chunk
  from the first route that hands over bytes that open under the file key. A route that does not answer within
  `probeMs`, fails or hands over wrong bytes is left alone for a while and the next one used, so a download that
  began nearby finishes over the web. Chunks a sender is still uploading are waited for. `version` with `done`
  resumes an interrupted download without fetching a chunk twice. `minCounter` refuses a head older than one the
  caller has seen, and `onHead` reports the one accepted. A route's `read` is passed a `signal` that aborts when its
  answer is no longer wanted. New types `SyncFileRoute`, `SyncDownloadOptions` and `SyncDownloadProgress`. SPEC.md
  "Downloading through several routes".
- Share link rules. `fileShares(...).createLink({ expiresAt, maxOpens, transit })` sets when a link ends, how many
  times it may be opened, and whether the stored file is kept only for this share. `SyncShare` gains `expiresAt`,
  `maxOpens`, `opens`, `receivedAt` and `transit`; `SyncSharedFile` gains `expiresAt` and `received()`, which tells
  the server the whole file arrived. A link past its end or its opens rejects with `not-shared`, status 410. A
  shared file's `read` no longer reads the envelope again to learn why an object was missing when the server says
  `no_object`, so waiting for an upload does not spend a link's opens. Needs an account server with these rules:
  an earlier server ignores the new fields of `createLink`, and refuses `received()` from a link's holder with
  `unauthorized`.
- Signed-in identity for Dropbox and Tiamat. `dropbox({ identity: true })` and `tiamat({ identity: true })` add the
  OpenID scopes to sign-in, and `Sync.identity()` resolves who signed in as it does for Google and Microsoft;
  `verifyIdToken` takes `provider: 'dropbox'` and `provider: 'tiamat'`, the latter with an optional `origin` for an
  account server other than `https://account.trytiamat.com`. `SyncIdentityProvider` gains `'dropbox'` and
  `'tiamat'`, so a `switch` over it needs the two cases. With `identity`, a Dropbox sign-in names its permissions
  (the three file ones, plus `account_info.read` with the new `accountInfo: true`) instead of asking for all the
  Dropbox app has. A Dropbox ID token with no nonce is kept on the device, since Dropbox does not say it returns
  one; a token with another sign-in's nonce still fails the sign-in. `name` is now the given and family names
  joined when the token states no whole name. `emailVerified` is what the token says for Dropbox and Tiamat. Tiamat
  identity needs an account server set up to state it (SPEC.md "Server API"); without `identity` nothing changes.
- Policy: `Sync.setPolicy({ memberDays, placement, areas })`, for an admin or the founder, sets how long a
  membership lasts and where each part of the data is to be kept (on every device, or spread with a number of
  copies), in one signed file every device checks; `Sync.policy()` reads it. A member record signed with no
  `validDays` now lasts the policy's `memberDays`, 90 until a policy says otherwise. `placement` is recorded and
  handed to the app; nothing in keepwell acts on it yet. Format in SPEC.md "Policy".
- Areas: parts of an account's data that only members of a role and up can read. `Sync.setArea(name, { reads })`,
  for an admin or the founder, makes an area or changes the lowest role that reads it; `Sync.areaKeys(name)` gives a
  reader the area's current reading key and the earlier ones, for the app to seal that data under; `Sync.areas()`
  lists them; `Sync.syncAreas()`, called by every member as it syncs, hands each key to the readers that lack it and
  finishes any key change owed; `Sync.rekeyArea(name)` changes a key on demand. `removeMember`, and an `admitMember`
  that lowers a member, give every area that member read a new key, sealed only to the readers that remain. Keys are
  sealed to a public key each member signs for itself, and rules and keys are signed by members whose role allows
  it, so a paired device cannot give itself a key by writing to the folder. Everything is under `areas/`, which
  earlier versions and the Swift and Kotlin ports ignore; an account with no areas works as before, and `areas` is
  now a reserved app folder name. Format and stated limits in SPEC.md "Areas".
- Signed-in identity for Google and Microsoft. `googleDrive({ identity: true })` and `onedrive({ identity: true })`
  add the `openid email profile` scopes to sign-in and keep the ID token; `Sync.identity()` and
  `SyncSession.identity()` resolve `{ provider, idToken, subject, email, emailVerified, name, claims }`, or null for
  a provider that states no identity. Sign-in sends a nonce and fails with `sign-in-failed` when the ID token does
  not answer it; `signInUrl({ nonce })` takes one an app's server issued. A refresh keeps the newest ID token the
  provider returns. On a server, `verifyIdToken(token, { provider, clientId, nonce?, tenant? })` from
  `@jojos-creations/keepwell/node` checks the signature against Google's or Microsoft's published keys, the issuer,
  the audience, the expiry and the nonce, and rejects with `unauthorized`. Off by default: nothing changes for an
  app that does not ask. New option `SyncOAuth.identity` for a provider of an app's own. `Sync` and `SyncSession`
  gain a required `identity()`, so a hand-written stand-in for either needs one. `verifyIdToken` shares one key read
  between checks that arrive together, waits a minute after a failed read (checking meanwhile with keys read within
  the last day), reports an unreachable provider as `http`, and refuses a Microsoft key that states
  no issuer, a token for several audiences without `azp`, a token not in canonical base64url, and an empty `nonce` option.
- Membership: an account can have members with roles. `Sync.foundMembership()` makes this device the founder; it
  resolves a founder code to write down, and `Sync.becomeFounder(code)` on another paired device takes the founder's
  place with it when the founder's device is lost; `Sync.admitMember(deviceId, role)` admits a device on the roster
  as `admin`, `sub-admin` or `basic`, or changes or renews one below the caller; `Sync.removeMember(deviceId)` signs
  a numbered removal that is never withdrawn and replaces the account key as `revokeDevices` does; `Sync.members()`
  lists the members whose records lead back to the founder and gives this device's role; `Sync.renewMembers()` keeps
  memberships from lapsing after their 90 days. Records and removals are signed with device signing keys and kept
  under `members/`, one record file for each member and signer; a member holds the highest role any signed record
  gives it, so no member can lower an equal or anyone above it. In an account with a membership only a `sub-admin`
  or above approves a pairing, opens an invite, removes a roster entry or revokes devices, and never against a
  member of its own role or above; `approvePairing` and `startInvite` take `{ admit: role }` to admit the new device
  at the approving device's next `renewMembers`; and the pairing grant passes the founder on (grant format 3), so a
  new device does not take its founder on first sight. An account without a founder works as before, and membership
  does not yet decide what a device reads: a paired device that is not a member still syncs. New error code
  `not-member`. Format in SPEC.md "Membership".
- Every device has its own signing key (ECDSA P-256), published in its roster entry as `sig` and `sigMac` and pinned
  by the other devices beside its device key. `Sync.signAsDevice(data)` signs as this device and
  `Sync.verifyDevice(deviceId, data, signature)` checks a signature against the pinned key; `SyncDevice.signingKey`
  is that key. Signing rejects with `unreadable`, and makes no new key, when the key store has lost the key; pairing
  the device again makes a new one. A device on an earlier version ignores the new fields, and the Swift and Kotlin
  ports read and write entries as before. A host's key store now also holds `sign:<device id>`.
- Swift and Kotlin `TiamatSession` keep a phone signed in: `accessToken()` renews the tokens a minute before they
  run out, hands the new pair to a save callback (refresh tokens rotate), and throws `auth` when the sign-in cannot
  be renewed. Calls during a renewal wait for it. Swift `TiamatTokens` gains a public initializer, for tokens read
  back from the Keychain.
- Swift `Joining.requestInvite` and `request` replace a request an earlier try left behind, as Kotlin already did.
- `createHomeHost` runs in a browser page or web view: holding a session key no longer calls a Node-only timer
  method, which made every request to such a host fail.
- `test/phone/` holds the real-phone test page (`node test/phone/build.mjs`): keepwell bundled into one page that
  checks the encryption it needs and times a sync pass between two home hosts, for a web view inside a phone app.

## 0.7.0

- Invites: asking again with the same code after an earlier try left its request (the app restarted) replaces that
  request instead of failing with `conflict`; an invite a device already used still fails with `conflict`. An invite
  also expires on time when a request already sits in its slot. Kotlin `Joining.requestInvite` retries the same way;
  the Swift one does not yet.
- A storage the account moved away from refuses writes: `push`, `remove`, `appendChunks`, `writeSnapshot` and
  `uploadFileVersion` reject with `moved` once `moved/to.json` is there, as `pull` already did, so an edit made on a
  device that has not pulled since the move is no longer reported as synced into a storage nobody reads. The note
  is read once before a write and remembered: after it is found no write makes a request to check, and a read that
  found none is trusted for 5 seconds. Format in SPEC.md "Moving to another storage".
- Invites: a signed-in device shows one code and a new device joins the account with it, signing in and getting the
  keys with nothing else to type or approve. `linkedDevices(sync).invite()` makes the code and `sync.checkInvite()`
  grants the request when it comes; `linkedDevices(sync).joinInvite(code, name)` joins from another TypeScript device,
  and Swift and Kotlin `Account.parseInvite`, `TiamatAuth.join` and `Joining.requestInvite` join from a phone. The
  code is 36 characters; the account server never sees the part that guards the keys. Format in SPEC.md "Invites".
- Swift and Kotlin `TiamatAuth.join(code)` sign a phone in with a one-time code from a signed-in device, with no
  browser. The account server now gives these codes to any account, so `linkedDevices(sync).code()` on a desktop
  signed in with an email makes one too.
- Swift `URLSessionHttp` no longer follows redirects: a 3xx comes back as the answer, as it does in Kotlin, so a
  bearer token is never sent on to the host a redirect names.
- Forward secrecy between a device and its home computer: requests and answers are now `kwh3`, keyed to ephemeral
  keys that are gone when the exchange ends, so a leak of the home computer's or a device's key later opens none of
  the traffic the relay or anyone else recorded. The home computer keeps a session key in memory only and replaces it
  every 10 minutes; a device asks for it once per run with an empty request. Home computers answer both `kwh3` and
  `kwh2`, so an older device keeps working, and devices send only `kwh3`. A device on this version cannot reach a
  home computer still on 0.6, which ignores the unknown format: the device sees the usual "the home computer did not
  answer" after its timeout, as if it were off. Update home computers before devices. Format in SPEC.md "Sealed
  messages".
- Finding the home computer on the home network (`@jojos-creations/keepwell/node`): `serveHomeOnLan(host, { advertise:
  true })` or `advertiseHome` announces it with mDNS, `findHomes()` listens, and `home({ discovered:
  finder.urlsFor })` tries the addresses found for the computer's key, so a paired device reaches it after its
  address changed with no drive or relay. The announcement holds only a value derived from the computer's key and
  the port; a name is announced only while `setPairing(name)` has it in pairing mode, and `finder.pairing()` lists
  those. Needs the optional package `bonjour-service`, or pass a `LanTransport`; its sockets close with the last `stop()`,
  and the machine's own host name is never announced. `HomeHost.publicKey()` is new.
  Format in SPEC.md "Reaching the home computer".
- Handoff carries files: `handoff(...).attach(source)` stores a file with Files and `publish` and `send` take
  `{ attachments }`, so a device that lacks the file, such as the song now playing, reads it through
  `state.attachments[i].read()`. The file key travels inside the encrypted handoff. A handoff without attachments
  is unchanged; one with them is skipped as unreadable by keepwell older than this. Format in SPEC.md "Handoff".
- Docs for `automergeStorage`: writing the value a key already holds (a boolean, number or `null`) makes no change, so
  an add that must beat a concurrent delete writes a fresh value each time; and a nested object created on two
  devices apart loses one side after a merge, so create shared structure once or keep flat keys on the root.
- Native ports of the folder format for phone apps: `swift/` (a Swift package, `Keepwell`) and `kotlin/` (a JVM
  library). They cover names, encrypted stream chunks, Tiamat Drive sealing and joining an account by pairing, and
  pass every vector in `test/vectors/`. Not on npm.
- `test/vectors/sealed.json`: Tiamat Drive sealed names and bodies, so a port can be checked against them.
- The Kotlin port also talks to Tiamat Drive: `TiamatAuth` signs in (PKCE, scope `store`), `TiamatDrive` lists,
  reads, writes and batches objects, `SealedAccount` seals them with the rollback counter, `Joining` joins an account
  by pairing with a device already in it, and `StreamStore` appends and reads encrypted stream chunks. A test runs it
  against the TypeScript package on a local fake server (`test/interop/desktop.ts`).
- The Swift port does the same, with `async` calls over `URLSession`, and runs the same test.

- Away from home, a device whose home computer has left the relay tries a partner's relay room after 15 seconds,
  not after the whole minute a request may take.
- An error code from a home computer that keepwell does not define arrives as `http`.
- Pool copies by file size: `copies` (in `pool` and in saved pool settings) may be `{ smallCopies, largeCopies,
  largeFromBytes }` instead of one number, and `status().copiesBySize` gives it back; `status().copies` is then the
  larger count. A plain number means what it did. Saved settings with a rule are unreadable to an older keepwell.

## 0.6.0

- Sharing: a re-seal after a revoke now goes only to the recipient key the owner's device approved when sharing,
  kept with the share under the account key, never to a key the server lists later; a recipient whose key changed is
  reported in `failed`. Account shares made before this have no such copy and are reported too: share them again.
- `moveToNewKey` reads and writes one chunk at a time, so a revoke works on a file of any size.
- `uploadFileVersion` also takes a `SyncFileRangeSource`, `{ size, read(start, end) }`, read one chunk at a time.
- Sharing files on Tiamat Drive: `fileShares(sync)` shares a file with another Tiamat account by email
  (`shareWithAccount`) or as a link that opens with no sign-in (`createLink`, `openShareLink`), lists and revokes
  shares, and opens the files shared with this account (`inbox`). The file key is sealed on the device: to the
  friend's sharing key, derived from their account key, or under a key carried after `#` in the link. `moveToNewKey`
  finishes a revoke by uploading the file again under a new key and re-sealing every remaining share before switching
  it, so the revoked holder opens nothing new. `fileHead` and `setFileHead` read and switch which version of a file
  is current. New error codes `not-shared` and `taken-down`. Format in SPEC.md "Sharing files".
- Files of any size: `uploadFileVersion(fileId, fileKey, source)` writes a file version at the account folder in 4 MiB
  chunks sealed under the file's own key, one request per chunk, then an index, so no store's per-request limit caps
  the file (Tiamat Drive's 25 MB, the relay's 8 MB). A `Blob` source is read one chunk at a time. An interrupted
  upload resumes from the chunks already stored when called again with the same `version`. `readFileVersion` reads
  all of a version or a byte range, fetching only the chunks it covers, and also takes a plain reader so a shared
  file reads the same way. `fileVersionInfo`, `listFiles`, `listFileVersions`, `removeFileVersion` and `fileKeyId`
  come with it. `files` is now a reserved app folder name. Format in SPEC.md "Files".
- Pool settings shared by every device: `pool.saveSettings(accountKey, settings)` keeps them sealed on every drive,
  `readPoolSettings` reads them from any one, and `poolFromSettings` builds the pool from them, a drive this device
  has not signed in to counting as offline. `autoBalance` balances a pool on a timer.
- `removeOldCopy(from, to)` empties the storage a move left, keeping the move's notes and the account file, once the
  new storage holds the same account key and every file it would remove, checked by content; stream chunks and delete
  logs it lacks are copied there first. Devices on keepwell older than 0.6 do not read the move's note and go on
  syncing to the old storage; update every device first.
- Pools with two or more copies: an edit that reached only some copies, as from a device not signed in to every
  drive, is no longer overwritten by a concurrent write through another copy; that write gets `conflict`. A write is
  stored later than any copy it could not replace, so a copy left on a drive that was offline never wins on a slow
  clock or a whole-second tie.
- Pool balancing renews its lease during a long copy and before every delete, and stops when the lease was lost. The
  lease names the device by a hash, not its name.
- Pooled storage: `pool({ drives, copies })` keeps one account across several drives as one space, each drive with a
  space limit, new files going to the drive with the most room left, and as many copies of every file as asked for,
  each on its own drive. Files are sealed on every drive. `balance()` moves files off a drive over its limit or being
  removed, fixes the number of copies, and can even the drives out; a move never removes a copy before the new one
  reads back the same. `pool` is now a reserved app folder name.
- `SyncProvider.space` reports a drive's free space: Google Drive, OneDrive and Dropbox (with `account_info.read`).
  Listings from those three and from `memorySyncProvider` now carry each file's `size`.
- A sealed store's own `signInWithCode`, `refresh` and `signOut` now reach the engine.
- `pool(...).status()` gives `capacityBytes`, the pool's size, and each drive's `provider` (the service it is), for
  a screen that shows the pool as one space split by source.
- `automergeStorage(...).resend(documentId?)` uploads again, as this device's own, every chunk of a document (or of
  every document, with none given) it holds that the folder lacks, for a device joining the account in a storage it
  has not used, as after a move.
- The Tiamat storage is called Tiamat Drive in the docs and in error messages. `tiamat()`, the provider id `tiamat` and
  the server API keep their names.
- Moving to another storage: `moveAccount(from, to)` copies a whole account between two signed-in storages, every
  app's documents, deletes and streams and the account key, so devices keep their key and need no pairing, and leaves
  a note in the old storage. `SyncSession.moveUrl` and `moveWithCode` run it from a session, with `get().moving` for
  progress. A device still on the old storage gets the new `moved` error, with `SyncError.movedTo` and
  `get().movedTo` naming where the account went. `moved` is now a reserved app folder name. A session that signs in
  to another storage while signed in now signs out of the one it was on. Before this, switching
  storage meant signing out and in again: the new storage started empty, took only the signing-in device's documents,
  and needed a new account key, so every device paired again.
- Home computer: partner computers. `host.invite({ urls, partner: true })` makes an invite another always-on computer
  opens with `host.joinPartner(invite)`, taking the first one's key, relay gate and paired devices; `host.mirror()`
  then keeps both computers' files and devices the same, both ways, so either can be off. A device paired with either
  reaches both, on the home network and through each one's relay room, and stores the group with its pairing.
  `HomeDevice.partner` marks a partner, and a removal on any computer reaches the others. A device now renews its
  relay ticket daily, to learn of a new partner. `folderFiles` revisions are now made from content and edit time, so
  partners report the same revision for the same file.
- Home computer: direct connections. A device the home network does not reach sets up a WebRTC data channel to the
  computer, the offer carried by a mailbox in the user's own drive (`syncMailbox`, served by `serveHomeMailbox`) or the
  relay, and the relay then carries only the setup. The computer takes them with `host.acceptDirect` and
  `homeDirectAcceptor`, which runs wherever WebRTC is, and hands out its current addresses (`host.setAddresses`, also
  set by each invite), so a device finds it again after its address changes. With no WebRTC the mailbox carries the
  requests itself. `DEFAULT_ICE_SERVERS` is Cloudflare's STUN server.
- Direct connections hold bounded state: a channel closes when the other side leaves more than 32 messages half sent
  or more than 64 MiB in them, answered requests stop watching the channel, and `homeDirectAcceptor`'s `maxPeers`
  counts connections still opening, each released when it fails, closes or never opens.
- `linkedDevices(sync)`: Linked devices, a Tiamat Drive account with no email. `start()` makes one, `code()` gives
  another device a ten-minute code for `join(code)`, and `devices`, `removeDevice` and `deleteAll` manage it. Needs
  the account server's `/v1/linked` routes.
- LICENSE is titled the keepwell Public License and its Source Code line names this repository. The terms are
  unchanged.
- Home computer: `serveHomeOnLan` answers the browser's cross-origin check and marks every answer readable from any
  origin. Without it an app running as a web page, such as an Electron window loaded from `file://`, could not read
  any answer from the home computer, even over loopback; Node's `fetch`, which the tests use, does not enforce the check.
- Home computer: `HomeHost.invite({ urls, private: true })` pairs a device that uses the Tiamat relay only after its
  app allows it through the new `home({ allowRelay })`, asked each time the relay is needed again after the home
  computer answered directly. Until then, a request that cannot reach the computer directly fails with the new code
  `relay-not-allowed` and nothing reaches the relay. `HomeDevice.private` and `HomeInvite.private` mark such a pairing.

## 0.5.0

This version changes the stored format; every device on an account and a home computer with its devices move to it
together. SPEC.md "Older clients" has what an older device sees.

- Sealing to a device's public key is now HPKE (RFC 9180) through `@hpke/core`, in place of keepwell's own X25519,
  HKDF and AES-GCM construction: pairing grants (base mode), rotation handovers and home computer requests (auth
  mode). Pairing requests and grants and handovers are `format` 2, home messages `kwh2`. A 0.5 device told to approve
  a 0.4 device's pairing says the other device needs updating; the recovery code still works across versions.
- Tiamat Drive names are AES-GCM-SIV (RFC 8452) through `@noble/ciphers`, in place of the hand-built synthetic IV.
  Bodies are unchanged. A 0.5 client moves each file a 0.4 client named the first time it lists the account, without
  opening or re-sealing its body, and finds a not-yet-moved file on a read before then. It leaves one 0.4-named
  `UPGRADE KEEPWELL` mark in its app folder, so a 0.4 client fails closed with `unreadable` instead of seeing an
  empty account.
- keepwell now has two runtime dependencies, `@hpke/core` and `@noble/ciphers`, both MIT.

## 0.4.2

- Home computer: the Tiamat relay admits a device only with a ticket its home computer signed, so the room name, which
  every invite and paired device carries, no longer lets a stranger fill the room's device slots or spend its daily
  bytes. The host keeps a gate secret beside its key (made on the next start for a host set up earlier), shows it to
  the relay through `connectHomeRelay`, puts a ten-minute ticket in each invite and gives a paired device a 30-day one,
  renewed through the new `ticket` request. `HomeHost.gate` is the secret. SPEC.md "Relay tickets" has the format;
  a relay that does not yet check tickets admits the same devices as before.
- `SyncProvider.refresh` is an optional hook a provider renews its own credential with, in place of the OAuth refresh;
  `home` uses it for the ticket. `SyncTokens` names what a `Sync` stores for a signed-in provider.
- `createSync({ now })` also decides when the stored tokens are about to expire; it used the wall clock there before.

## 0.4.1

- Home computer: after a restart, a device whose clock runs behind the home computer's is no longer refused for as long
  as it lags; a recorded change is still refused through the per-device floor, and a recorded read is only answered again.
- `Sync.signOut` on a home computer pairing tells the computer, which drops the device from its list (`unpair`);
  `SyncProvider.signOut` is the optional hook. The sign-out completes whether or not the computer answers.
- `home({ folder })` and its account-level provider share one transport, so a device opens one relay connection per home
  rather than two.
- `sync.accessToken()` rejects with `sign-in-failed` for a provider marked `credentialOnly`, which `home` is: a pairing is
  the device's own credential, not a bearer token.
- The home computer's relay socket has an error listener, for a `WebSocket` built on an event emitter.

## 0.4.0

- Home computer: `home()` keeps the account on the user's own always-on computer, which runs `createHomeHost` over a
  folder (`folderFiles` and `serveHomeOnLan` from the new `@jojos-creations/keepwell/node` entry) and
  `connectHomeRelay` for devices away from home. Devices pair with a one-time invite through the new
  `sync.signInWithCode`. Requests and answers are sealed end to end; SPEC.md "Home computer" has the format.
- `SyncProvider` gains optional `signInWithCode` and `readRange`.
- Sessions: `session.signInWithCode(provider, code)` signs in with a code, such as a home computer's invite, and joins
  the account as `finishSignIn` does.
- `sync.accessToken()` returns the signed-in provider's current access token, refreshed when about to expire, such as
  for the token a home computer's `connectHomeRelay` needs.
- A home computer remembers each device's latest change across restarts, so a recorded write or delete cannot be
  replayed after one.

## 0.3.0

Tiamat Drive's sealed body and the encrypted stream envelope change format, so a 0.2 device on the same account
reads what this version writes as `unreadable`. Move every app on an account to this version together. This version
reads everything 0.2 wrote.

- Rollback: every sealed body on Tiamat Drive carries a counter under its seal, and each device remembers the
  highest it has read or written per path. A body below it, or one from 0.2 once a counted copy has been seen, rejects
  with the new code `rolled-back` and never reaches the app. A device that never saw the newer copy cannot tell,
  which DESIGN.md "A device never goes back past what it has seen" says plainly.
- A device that has seen its key retired, even by an account file it could not check because its handover never
  came, refuses an account file naming that key again with `rolled-back`, and `keyStatus()` says `rotated`.
  Pairing again or recovering clears it, and so does signing out, as it does the counters. A store that forges a
  rotation can therefore make a device pair again even after it puts the real file back.
- Encrypted stream chunks bind the writer's device folder, so a chunk moved into another device's folder is
  `unreadable`. Handoff states and sent items can no longer be relabeled to look as if another device sent them.
- `describeSyncError` has text for `rolled-back`.

## 0.2.0

- Revoking devices: `sync.revokeDevices(ids, { pin })` replaces the account key and the vault key, hands them to
  every other device whose key this device pinned before the revocation began, removes the named devices from the
  roster and resolves a new recovery code (`SyncRevocation`). A revoked device keeps what it has and what stays under
  a retired key; it cannot read anything sealed under the new keys, and devices that took them accept nothing it
  writes under the old one. A device offline throughout, a rolled-back or deleted folder, a write during the rotation
  and an entry the device planted that was already pinned are the exceptions, so the app also revokes the device's
  sign-in: on Tiamat with `POST /api/devices/revoke`, on a drive provider by signing it out of the drive. On Tiamat
  Drive every file is sealed again under the new key. A crash part way is finished by the next call; two devices
  revoking at once leave one rotation and a `conflict`. SPEC.md "Rotation" is the format.
- Device keys: each device has an X25519 key pair, its private key in the key store under `device:<id>`, its public
  key signed into its roster entry (`pub`, `keyMac`). A device that paired with 0.1 adds one the first time it uses the
  account key. Devices pin each device's key on every account call; `SyncDevice.keyed` says whether a rotation can
  reach it, and an entry whose key changed reads as unsigned. A pin last confirmed under a retired key moves to an
  entry signed under the current one, so a device a rotation left unreached is confirmed everywhere once it pairs
  again. Only the ids a rotation declared unreached stay open: a handover names them (`unreached`, in its associated
  data) and its receiver carries every other fixed pin forward on taking it; a pin already open, or every pin on a
  device that skipped a rotation, stays open until its roster read. A handover is taken only from a sender whose pin is fixed
  under the key the receiver holds, so a device that paired again never takes one from a device revoked before. DESIGN.md
  "Pins are one state machine" lists every event. A device that recovers on the same install keeps its
  device key.
- A device holding a key refuses an account file that does not list that key in `retired`, and refuses a handover
  whose sender another handover to it revokes. On Tiamat Drive a missing or unreadable account file fails the call
  rather than falling back to the held key.
- `keyStatus()` can be `rotated`: another device replaced the key without handing it to this one. Pair again.
- `sync.retiredKeys()` returns the retired account and vault keys and the locked files they may open.
  `readLockedCard` and `unlockLockedSpace` take them as `retired` and open an older space with `retired: true`;
  `rekeyLockedSpace`, or `sealLockedSpace(space, content, keys)`, re-keys it. A space under a retired key that was not in
  the folder at the rotation is `unreadable`, and `sealLockedSpace` without the current keys throws for a space under a
  key this process has seen retired.
- `describeSyncError(error)` returns short user-facing text for every `SyncErrorCode`, and an offline message for a
  network failure.
- A pull no longer returns a document whose content is what this device last saw under a new revision, and a push
  over such a file is not a conflict, so a rotation's re-sealing makes no conflict copies.
- `locked` is now listed among the `SyncErrorCode` meanings.

- Watching: `sync.waitForChange({ signal })` resolves true when anything in the folder changes, false when the
  provider's wait ends quietly, and null where the provider cannot watch. Dropbox watches by long-poll through the new
  optional provider calls `changeCursor` and `waitForChange`, and Tiamat Drive over its watch socket
  (`GET /v1/store/watch`); `tiamat({ webSocket })` replaces the global `WebSocket`.
- Sessions: `setForeground(foreground)` pulls at once and then on each change while the app is in front, or every
  `foregroundPullEveryMs` (15 s) where the provider cannot watch. `host.pulled()` runs after each pull, and
  `session.sync()` returns the signed-in `Sync`.
- Handoff: `handoff(sync, { name, maxAgeMs, now, onError })` keeps each device's latest state for the others to offer
  (`publish`, `clear`, `states`) and sends items to one device (`send`, `inbox`, `done`), encrypted under a key from
  the account key on every provider. States and items expire after 7 days by default; `prune()` removes expired ones.
  SPEC.md "Handoff" is the format.
- `sync.deviceId()` returns this device's id.
- The package is published as `@jojos-creations/keepwell`, since the npm name `keepwell` belongs to an unrelated
  package. Import from `@jojos-creations/keepwell`.
- SPEC.md "Recovery copy": the passkey-locked copy is on by default at setup; apps also offer the platform's password
  manager and remind the user until a second device is paired or the code is saved.
- Recovery copy: `sync.recoveryCopy` (Tiamat Drive only) keeps the user's opt-in copy of their recovery code on the
  account server, locked on the device first with a synced passkey (`prfPasskeyLock`) or a host PIN vault
  (`SyncPinVault`, such as Juicebox): `status()`, `lockWithPasskey()`, `lockWithPin()`, `read()`, `open()`,
  `remove()`, `pinTokens()`. New error code `not-stored`. SPEC.md "Recovery copy" is the format and the server's API.
- Automerge documents: `automergeStorage(sync, { local, key, onError })` is an automerge-repo storage adapter. Each
  document is the stream `automerge:<documentId>`; chunks are kept in the device's own `local` adapter and in the
  folder, uploads that fail are retried, and `pull(documentId)` returns other devices' new chunks to apply. Repo
  bookkeeping keys never leave the device. keepwell gains no runtime dependency.
- `removeChunks(chunks)` deletes stream chunks, for a snapshot written by other means.
- `listStreams()` and `documents()` name every stream and document the folder holds, from every device, so an app
  can find every copy, such as to remove the readable ones when it starts encrypting.
- Google Drive no longer settles two files of one name by edit time, which each device's clock sets, and no longer
  deletes the losers on read. The file created first is the name's file everywhere; a device whose create came second
  deletes its own file and gets a `conflict`, so the engine settles it like any other. `remove` deletes every file of
  the name. Before, two devices setting up the account key at once on Drive could have one key file deleted by a read.
- `newRecoveryCode` rejects with `conflict` when another device replaced the recovery file at the same moment,
  instead of overwriting it: the other device had already shown its code, which then opened nothing.

- Tiamat Drive: `tiamat({ clientId, folder, origin })` keeps the account on the Tiamat account server. Providers
  can declare `sealed`, and `createSync` then seals every file under keys from the account key: a deterministic
  sealed name hiding the path and app folder, and a body bound to its path and edit time. The account and pairing
  files stay clear. A sealed sync needs a `keyStore` and rejects with `not-paired` until this device holds the key.
  New error code `quota` for a full store. SPEC.md "Tiamat Drive" is the server's API.
- Device roster: `devices()` lists the account's devices, oldest pairing first, each with `signed` and `thisDevice`,
  and `removeDevice(id)` drops an entry (it revokes nothing). Roster entries now carry a `mac` under the account key,
  so a reader can tell an entry a paired device wrote from one planted in the folder; an entry under another
  device's path is dropped.
- OneDrive and SharePoint: `onedrive({ clientId })` keeps the account folder in the user's OneDrive app folder, and
  `onedrive({ clientId, library: { driveId, path } })` in a shared SharePoint library (permission `Sites.Selected`).
  Revisions are eTags checked by `If-Match`, chunks are created only if new, in `$batch`es of 20, and the first write
  checks that the tenant allows `%` in names and that the folder's path leaves room.
- File names are safe on OneDrive and SharePoint: `.`, `_` and `*` are now percent-encoded, and so is the first
  letter of `con`, `prn`, `aux`, `nul`, `com0`-`com9`, `lpt0`-`lpt9` and `forms`. Files an earlier build wrote are
  read and replaced by the old-client duplicate rule. `SYNC_MAX_FILE_NAME` drops from 255 to 235 and stream names
  are capped at `SYNC_MAX_STREAM_NAME` (128), so a full path fits OneDrive's 400 characters under an account folder
  of up to `SYNC_MAX_ACCOUNT_PATH` (100). Device ids never hold `_vti_`.
- `members` and `forms` are reserved app folder names, as are the Windows device names. `members/` is kept for later
  shared spaces; a v1 client leaves it alone.
- With an app folder, `createSync`'s default `prefix` is `sync:<provider id>:<folder>:`, so two app folders over one
  `kv` keep their own sign-in, revisions and device id. Providers report their `folder`.
- Security review fixes, all format changes before version 1. A pairing request id is now the first 8 bytes of
  SHA-256 over the new device's public key, and the approver refuses a key that does not hash to it, so someone who
  saw the code cannot swap in their own key; codes grow to 39 characters. Pairing MACs take length-prefixed fields.
  `keys/account.json` carries a `mac` under the account key over every field, a paired device refuses an edited
  file, and `keyStatus` reports the new `changed` instead of `unset` when the file it relied on is missing or
  foreign; setup is then refused. A locked space's name is sealed with every other header field as associated data,
  so any edit fails at the name; a key id altered on a file this key opens reads as `unreadable`, not `not-paired`.
  Locked bodies are padded to 4 KiB blocks. SPEC.md says the folder includes the provider's history and trash.
  Vectors regenerated.
- Biometric unlock: `enableBiometricUnlock`, `unlockVaultWithBiometric` and `disableBiometricUnlock` keep the vault key
  sealed on the device by a host-supplied `SyncBiometricKey`, and `vaultStatus` reports `biometric`.
  `prfBiometricKey` makes one from a WebAuthn passkey's PRF output. SPEC.md lists each platform's hardware key and
  biometric-only setting. A PIN change now keeps the account file's `retired` list.
- Pairing hands over the vault key: the grant seals it beside the account key, so a newly paired device starts with
  its vault unlocked and never needs the PIN. `approvePairing` needs the vault unlocked. The vault's fields move from
  `keys/vault.json` into `keys/account.json`, so setting up an account and its vault is one write.
- The vault key: one per account, made at setup, opening every locked space's content. `vaultStatus`, `unlockVault`,
  `setVaultPin`, `lockVault` and `vaultKey`. One PIN per account wraps it, through a host-supplied Argon2id
  (`SYNC_PIN_PARAMS`), and the recovery file now seals it beside the account key, so the recovery code brings locked
  content back. Locked spaces take `vaultKey` instead of a PIN, `changeLockedPin` and `SYNC_LOCKED_PARAMS` are gone,
  and `rewrapLockedSpace` takes both keys of each account. `newRecoveryCode` needs the vault unlocked. Vectors in
  `test/vectors/vault.json`; the recovery and locked vectors are regenerated.
- Locked spaces: `createLockedSpace`, `sealLockedSpace`, `readLockedCard`, `unlockLockedSpace`, `changeLockedPin` and
  `rewrapLockedSpace` make one encrypted document per space. The name opens on any paired device; the content needs
  the PIN, through a host-supplied Argon2id. Names are padded to 32-byte blocks, and a PIN change makes a new content
  key. `SYNC_LOCKED_PARAMS` holds the default work factors. Vectors in
  `test/vectors/locked.json`.
- A second `requestPairing` on one device deletes the first request's file.
- The account key: `setUpAccountKey`, `keyStatus`, `requestPairing`, `checkPairing`, `approvePairing`,
  `recoverAccountKey`, `newRecoveryCode` and `accountKey`, with a host-supplied `keyStore` (`memoryKeyStore` for
  tests). Pairing goes through the folder, and a one-time secret in the pairing code authenticates both the request
  and the grant. New `SyncErrorCode`s `not-paired`, `already-set-up`, `wrong-code` and `expired`. Vectors in
  `test/vectors/account.json`.
- `SyncProvider` gains an optional `account`, the same registration at the account folder; `dropbox` and
  `googleDrive` with a `folder` set it.
- Streams: `appendChunks`, `listChunks`, `readChunks` and `writeSnapshot` keep an append-only log, such as a browser
  history or an Automerge document, under `streams/<stream>/<device>/`, each device writing only its own chunks,
  named by their SHA-256. A snapshot deletes only the chunks it was given. With `{ key }` a stream is encrypted with
  AES-256-GCM and its chunks are named by an HMAC. A chunk that does not match its name is refused as `unreadable`,
  a new `SyncErrorCode`. Vectors in `test/vectors/streams.json`.
- `SyncProvider` gains an optional `writeNew(token, files)`; `dropbox` implements it with one
  `upload_session/finish_batch_v2` commit per 1000 files, so a stream append is not refused as too many writes.
- `createSyncSession` runs one app's sync over the engine: debounced pushes, pulls on an interval and on demand, a
  startup pull that waits at most a few seconds, changes held until reload when `applyLive` is off, a join that keeps
  both sides, a per-device list of excluded names, and state for a settings screen. Local changes are kept on the
  device until pushed, and every pull pushes them first, so no pull records an account copy that a waiting change
  would then overwrite.
- `push({ ..., unseen: true })` settles the account's copy against the edit as a conflict instead of overwriting it,
  for a host that never took the copy this device last pulled.

- A push that meets another device's edit no longer drops the losing one. It is saved as a new document,
  `<name> (conflicted copy YYYY-MM-DD HH.MM.SS <hash>)`, from the losing edit's time and content, which every
  device's next pull returns. `conflictCopies: false` turns this off.
- `merge(mine, theirs)` in `createSync` options combines two edits instead; the merged content is uploaded and
  returned from `push` for the host to apply.
- `onConflict` is called with every conflict a push settles, the ones this device wins included.
- A file or delete time more than 5 minutes ahead of this device's clock counts as now, so a device with a clock set
  ahead cannot win every conflict or block every later edit.
- `sync.remove(name)` deletes a document on every device. Each device appends its deletes to its own
  `tombstones/<deviceId>.jsonl`, and other devices' `pull` returns the document with `deleted: true`. An edit newer
  than the delete wins and brings the document back; a `push` of an older edit returns the delete instead, and a file
  holding an older edit is deleted on the next pull of any device. A pull that fails saves nothing, so its deletes are
  reported by the next one. Deletes are kept 90 days.
- App folder names `tombstones`, `keys`, `pairing`, `devices` and `streams` are reserved and refused.
- Dropbox listings match the app folder and subfolders without case, since Dropbox keeps the case of only a path's
  last part.
- Providers list subfolders, naming their files by path. A file whose name holds `/` is never a document. An app with
  no `folder` now sees other apps' files as such paths and ignores them.
- `dropbox` and `googleDrive` take `folder`, the app's own folder inside an account shared by several apps: real
  folders on Dropbox and a `<folder>/` name prefix in Drive's flat appDataFolder. An app with no folder ignores other
  apps' files.
- SPEC.md describes the folder format for ports, with name vectors in `test/vectors/names.json`.
- Providers retry a request the service turned away as busy (HTTP 429, a 5xx, or Drive's 403 rate-limit reasons) up to
  `retries` times (default 3), waiting as `Retry-After` asks or 0.5 s doubling, at most 30 s. Every request times out
  after `timeoutMs` (default 60 s, 0 for none).
- `push` makes no request when the content matches what this device last pushed or pulled for that name.
- `pull` reads up to four changed files at once and returns them in folder order.
- `pull` returns one document per name. Where an older build left a file under a name with capitals beside the new
  file, the newer one is returned and the older one deleted.
- Reads refused together for an expired token share one refresh.
- `push` rejects a name holding a lone UTF-16 surrogate as `invalid-name` instead of throwing a `URIError`.
- `SyncProvider` gains `remove(token, name)`; `dropbox`, `googleDrive` and `memorySyncProvider` implement it. A custom
  provider must add it.
- `push` takes `bytes` in place of `text` for a binary document, and every `SyncDoc` carries `bytes` beside `text`.
- Capital letters in a document name are percent-encoded in its file name, because Dropbox folds case: `Work` and
  `work` were one file there. A file an earlier build wrote under a name with capitals is still pulled, but pushes go to
  the new file name. Breaking for a folder with such names.
- `push` rejects an empty name, or one longer than `SYNC_MAX_FILE_NAME` (255) characters once encoded, with the new
  `invalid-name` error code, before any upload.
- Calls on one `Sync` run one at a time. A pull made beside a push wrote back the revisions it had read and dropped the
  one the push recorded, so the next pull handed the device its own push back as another device's change.
- Google Drive: when two devices create the same name at once, every call uses the newest file and `read` and `write`
  delete the others, where before `list` returned both and `read` picked either.

## 0.1.0

- `createSync` keeps an app's named text documents in the user's own Dropbox App Folder (`dropbox`) or Google Drive
  appDataFolder (`googleDrive`), one plain file per document. Sign-in is OAuth with PKCE and no server. A `readme` text
  is written once beside the files as `SYNC_README_FILE`. `pull` returns what other devices changed; `push` uploads
  one document, and when another device saved a newer edit first it returns that edit instead. `memorySyncProvider`
  models an account for tests. Moved here from `phonux/sync`.
