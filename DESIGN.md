# keepwell: design notes

keepwell is the one place an app talks to storage: the user's own drive, or Tiamat Drive, which holds the account
without being able to read it. Its only runtime dependencies are six small libraries (`@hpke/core`, `@noble/ciphers`, `@noble/hashes`,
`@scure/base`, `oauth4webapi` and `write-file-atomic`), and it has no UI, so any app can sync its own shapes through it.

- **Documents, not schemas.** The app names text documents and pushes them whole. keepwell never parses them, so
  validation stays with the app.
- **Plain files.** A document is stored as its text (or bytes) unchanged, in a file named after it, so the user's folder is also a backup they can read. No encryption: the folder
  is already private to the user's account. Dropbox shows the App Folder under Apps, so the host's `readme` text is
  written there once as `SYNC_README_FILE` to say what the folder is and not to delete it. Drive's appDataFolder is
  hidden from the user.
- **One account, an app folder each.** Several apps share one Dropbox app or Google client and one account folder, each
  in its own lowercase app folder, so one sign-in, one pairing and one recovery code serve all of them. SPEC.md is the
  format a port must follow.
- **File names.** A name is percent-encoded, capitals included, because Dropbox folds case and would make `Work` and
  `work` one file. `.`, `_` and `*` are encoded too, and so is the first letter of a Windows device name or `forms`,
  so no name can be one OneDrive or SharePoint refuses. A document name is at most 235 characters encoded and a stream
  name 128, so a full path stays within OneDrive's 400 under an account folder of up to 100. The same rule applies on
  every provider so the folder format is one spec.
- **OneDrive and SharePoint.** Graph enforces revisions itself (`If-Match` on the eTag, create-only by
  `conflictBehavior=fail`), and an upload session carries the edit time with the content. Listing walks the folders,
  since Graph's delta works only at a work drive's root and a provider keeps no state between calls. A shared
  library is many people's folder with no account key; who wrote what is left to the app's own signed records, so
  the format carries no member identity.
- **Three provider calls.** A `SyncProvider` lists, reads and writes whole files in one app folder, with an opaque
  revision and the edit time stamped on each file. Dropbox enforces the revision on upload; Drive cannot, so its
  `write` checks just before writing. Drive also allows two files of one name; the one created first keeps it, as a create-only write would, and the later creator deletes its own, so no clock picks a file and no device deletes another's.
- **Busy services.** Rate limits are normal on both providers, so a busy answer is retried with the wait the provider
  asks for, and an unchanged document is never uploaded again (the engine keeps a hash of the last content per file).
- **One call at a time.** A `Sync` queues its calls, because a pull writes back the whole revision map it read and
  would otherwise drop a revision a concurrent push recorded.
- **Tiamat Drive is one more provider, sealed by the engine.** The server holds every Tiamat user's files, so it
  must see nothing a drive provider's owner would not mind it seeing. The engine seals names and bodies, not the
  provider, because only the engine reaches the held key, and a later drive mirror can be the same wrapper over a
  drive. Names are sealed deterministically so a read finds a file without a listing; folders go inside the sealed
  path, so the store is flat and no name says which app wrote it (the server still sees the app on each sign-in; see
  "What the servers can see"). The path and edit time are bound
  to the body, because conflicts trust the edit time. A device without the key can reach only the account and
  pairing files, which were built to be safe in the open. The account key is what every device holds anyway, so the
  store adds no new secret and recovery works as before.
- **Account events name what changed and carry nothing.** The account server pushes a topic and a counter, and the
  app reads the thing again over the route it always used, so the channel needs no schema per topic, leaks nothing
  a listener could not ask for anyway, and a lost event costs one late read. Counters, not a stream: a client that
  was away compares numbers and knows which topics moved, without the server keeping a log. Polling the counters is
  the same report by another road, so an app has one code path and no timer of its own.
- **The recovery copy is locked before it leaves the device.** A server that held the code beside the store would
  open the user's data, the one thing the store is built not to do. So the copy is sealed under a key in a PIN vault
  spread across independent operators that limit guesses. The host supplies the vault from the Juicebox SDK, so
  keepwell takes on no SDK.
- **The recovery copy is PIN-locked only.** A passkey's PRF output goes to any page on its RP ID's origins, and the
  salt sits in the clear beside the copy, so whoever owns that domain, Tiamat included, could be compelled to serve a
  page that opens copies. The PIN vault's key is split across realms Tiamat does not run. The passkey lock stays in
  the code, deprecated, so an old copy still opens.
- **No server of ours on the drive path.** OAuth 2 with PKCE: the host opens `signInUrl()` and hands the redirect's URL to `finishSignIn`, so a
  page redirect, a popup, an Electron window or a Capacitor deep link all work. Google requires its public client
  secret at the token endpoint, so `googleDrive` takes one.
- **The OAuth protocol is `oauth4webapi`, the answer is read by hand.** `oauth4webapi` (MIT, no dependencies,
  OpenID certified) makes the state, the PKCE verifier and its S256 challenge, and the nonce, checks the callback's
  state, and builds and sends both token requests. It is given no discovery document: the server is the two
  endpoints the provider names, because none of them publishes metadata keepwell reads. keepwell still builds the
  authorize URL, which the library has no helper for, and reads the token endpoint's answer itself. The library's
  reading requires `token_type`, which keepwell does not require of a provider, and checks any ID token's `iss`
  against one issuer, which keepwell does not have (a Microsoft account's depends on its tenant). For the same
  reason a callback's `iss` parameter is dropped rather than compared. So the ID token a device keeps is checked
  only for this sign-in's nonce, as before; a server that needs more checks it with `verifyIdToken`.
- **Newest edit wins, per document.** A push carries the revision this device last saw. On a conflict the remote
  copy is read; when its edit time is newer (by whole seconds, Dropbox's precision), it is returned to the host and
  nothing is uploaded, else the push overwrites it. Device clocks decide, which is enough for one person's devices,
  but a time more than 5 minutes ahead of this device's clock counts as now, so a clock set wrong cannot win every
  conflict. The losing edit is kept as a conflict copy named from its own time, not dropped, and every conflict is
  reported to the host through `onConflict`. A host that can combine edits, such as a list of panels, passes `merge`
  and gets no copies. A copy is named from the edit's time, not the device, because nothing in either provider's
  file metadata says which device wrote a file; time plus a content hash is the same on every device that settles
  it, and differs between two losers in one second.
  A delete is a line in the deleting device's own log, so it never races another device's write; it wins over
  edits older than it, by the same whole-second rule. Each device keeps every delete it has read, and every pull
  deletes files not newer than one, so an old edit uploaded late by a device that had not read the logs yet cannot
  come back. A pull saves what it learned only once all its reads succeed.
- **A session is separate from the engine.** `createSync` makes one call when asked; `createSyncSession` decides
  when, which is what every app had written for itself. It takes timers and the host's two callbacks instead of a DOM,
  so the same session runs in a page, Electron's main process or a test. Joining keeps both sides rather than taking
  the account's copy, because the second device may hold the only copy of an edit; pushing local documents before
  the first pull is what lets the engine's conflict copies do that. The engine counts a document as seen once a pull
  returns it, so every pull pushes waiting changes first. When the app does not take a document because it is
  excluded, held while a local change replaced it, or changed again mid-pull, the session notes the name and later
  pushes it with `unseen`, so the change meets the account's copy as a conflict; when `apply` throws, the session
  keeps the documents not taken, deletes included, and hands them over again on the next pull, because the engine
  reports a delete only once. The session keeps no queue of
  its own: the engine already runs calls one at a time, and the session checks its in-memory outbox at each step.
- **Watching is a wait, not a subscription.** `waitForChange` is one call the app loops on, so it needs no timers or
  listeners in the engine and stops when the app stops calling. It takes the next cursor before it resolves, so a
  change made while the app re-reads still wakes the next wait. It runs outside the call queue, because a long-poll
  holds for minutes and would stall every push. Only Dropbox can watch from a client: Drive's change notices go to a
  webhook server and OneDrive's need one too, so the session polls those faster while the app is in front. The
  session watches only in front, since a wait that never ends costs a phone its battery.
- **Streams for logs that every device adds to.** History and Automerge changes are many small appends from several
  devices, where one document per log would conflict on every write. Each device writes only its own files, named by
  their content, so a write never races and a retry writes nothing twice; this is automerge-repo's storage layout,
  so Free Music's documents can use the folder as one more storage backend. A snapshot deletes only the chunks its
  writer loaded into it, which keeps two devices compacting at once safe, at the cost of readers seeing overlap.
  Dropbox takes one lock per commit and refuses many single uploads at once, so an append is one batch commit there.
  The encrypted variant exists for locked spaces: names are keyed hashes because a plain hash would let anyone
  holding the folder confirm a guessed history entry. Streams keep no state on the device but its id; the app tracks
  which chunks it has loaded.
- **Handoff is offered, never pushed.** A device's open tabs or what it is playing are state another device offers to
  continue, so each device keeps one snapshot of its own and replaces it, and readers take each device's newest. Sent
  items go to a stream named for the target, so the target finds its own without opening anyone else's. The key comes
  from the account key on every provider, not only the sealed store, because open tabs in a plain drive file would be
  readable by whoever signs in to the drive. One damaged file is reported and left out rather than failing the whole
  list, since the list is a convenience and the rest is still good. Expiry is checked on the sealed time for what is
  shown, and on the listing time for pruning, so pruning needs no reads.
- **A device remembers what it handled, rather than the sender marking it done.** Deleting a handled item is not
  enough, because whoever holds the folder can write the same sealed chunk back and the target would offer it
  again until it expires. A signed or MACed done marker would have to live in the folder, where the holder can
  delete it as easily as it can replay the item, and every reader would need a new file kind. The target's own
  storage is out of the holder's reach and needs no change to the folder, and the expiry bounds it: a note is kept
  only while the item could still show, keyed by the chunk's writer and hash, which the chunk's MAC already binds.
  The note keeps the `at` as written, not the clamped one shown, because a sender's clock far ahead keeps an item
  showing for as long as that `at` says. What it does not cover: a device that signed out, or more than 2048 items
  handled within one limit, can be offered an item again, still only as what was really sent by its real sender.
- **Automerge for state that devices edit at once.** A document file settled by edit time loses one of two
  concurrent edits, and on Drive, which has no conditional write, a replace can be lost with no conflict at all. An
  Automerge document in a stream rules both out: each device writes only new files of its own, and the merge orders
  changes by their own ids and dependencies, never by a clock. keepwell restates automerge-repo's storage interface
  rather than importing it, so it does not depend on it. The adapter keeps every chunk in the device's own
  storage as well, because the folder is unreachable whenever the network is. Folder chunks a compaction replaced go
  only once the new snapshot is uploaded, so an upload that fails never leaves the folder missing a change. A delete
  through the repo stays on the device, since another device may be building on the folder's chunks.
- **mDNS is Node only, through an optional package, announcing a key-derived tag.** A paired device finds a home
  computer whose address changed without the drive or relay only if the computer says where it is, and a browser
  cannot send multicast, so this sits in the Node entry beside the listener. The announcement is on a network anyone
  can join, so it carries no name or account detail: the value in it is a hash of the computer's public key, which
  its devices hold, so they recognise it and others cannot tell whose it is. A name appears only while the user has
  put the computer into pairing mode, because that is when strangers are meant to see it. The tag is constant, so
  an observer can follow one computer across networks; a rotating value would make every device try several
  windows and mDNS caches would serve stale ones, and the cost of being recognised is low for a computer whose
  presence on a home network is no secret. The library is `bonjour-service` (MIT, on `multicast-dns`, maintained, one package for both announcing and browsing, with no native code), an optional peer so
  an app that never uses this pays nothing; the transport interface lets another library or a test replace it.
  Found addresses reach the home provider through a callback, not stored in the pairing, so a stale address never
  outlives the network it was seen on.
- **Handoff files are references inside the sealed body, not a second channel.** A device that lacks the song now
  playing needs the bytes, which are too big for a handoff chunk and already have a home in Files, so the handoff
  carries the file id, version and file key and the receiver reads through Files. The key rides inside the
  encrypted chunk, so the folder never holds it in the clear and the account key already opens everything it
  protects. A body with attachments takes a new header version, so an older client skips the whole state as
  unreadable instead of offering "continue" for a song it cannot play; a body without them keeps `v` 1 and reads
  everywhere. The files outlive the handoff because a state is replaced often and the receiver may still be
  streaming the old one, so removing them is the app's call.
- **Automerge's equal-write and nested-object rules are the app's to plan for.** keepwell hands the app a merge it
  does not control, and two rules of that merge lose data without an error. A write of the value a key already
  shows (a boolean, number or `null`) appends no operation, so it cannot beat a delete made concurrently elsewhere;
  an add that must win writes a never-repeated value and reads presence from the key. And a nested object created
  independently on two devices is two unrelated objects that happen to share a key, of which a merge shows one,
  so structure every device needs is created once, or kept as flat keys on the root. A test pins the first rule
  against the Automerge in the dev dependencies, so a release that changes it shows up.
- **One account key, held only by devices.** Locked spaces need a key that the folder cannot open, and a PIN is too
  small to resist offline guessing, so the key is random and moves between devices by pairing, not by password. One
  key serves every app on the account. The pairing code carries a one-time secret that never touches the folder,
  because a key sealed to a public key read from the folder would let whoever holds the folder plant a key of their
  own. A code that can be typed as well as scanned covers two desktops with no camera, without SPAKE2. The pending
  request lives in memory, so nothing that could finish a pairing survives a restart. The key store is the host's,
  per platform, because no single store exists everywhere; SPEC.md says which and what the UI calls it.
- **Locked spaces are documents.** A locked space is one file pushed through the same engine, so conflicts, copies and
  deletes need no second set of rules, and a conflict copy is encrypted because it is the same bytes. Three tiers of
  key keep each secret to the devices that need it: the space secret under the account key (names and streams on any
  paired device), the content key under the vault key mixed with that secret (the content), and only chosen numbers
  in the clear. Wraps are separate from the body so an account merge rewrites a few bytes, not the body.
- **One vault key per account.** Content keys wrap under one vault key rather than a PIN per space, so the user keeps
  one PIN, a PIN change rewrites one small file, and the recovery code can seal the vault key and bring content back
  after every device is lost. The vault key stays in memory on a device, never in the key store, because on web and
  desktop the key store is readable by whoever copies the device's files. Argon2id is the host's because WebCrypto
  lacks it and a WebAssembly KDF does not belong in keepwell; the reader's limits on its factors are keepwell's, so a hostile
  file cannot set them.
- **Biometric unlock is the host's key, keepwell's entry.** No web standard reaches the Secure Enclave or the Android
  Keystore, so the host seals and opens with its own hardware key, and keepwell only stores the sealed bytes and
  checks what comes out. The entry stays in the device's `kv`, because the hardware key cannot follow it to another
  device anyway.
- **Removing a device rotates the key.** A device that holds the account key keeps it, so taking an entry off the
  roster cuts nothing off; only a new key does. What rotation can promise is narrow and said plainly: the removed
  device keeps what it has and what stays under a retired key, and cannot read or write anything new on a device
  that took the new key. A folder with no server ordering its writes cannot promise more than that: a device offline
  through the rotation still trusts the removed one, and anyone who can write the folder can delete or roll it back.
  So the server sign-in is part of removing a device, not an extra: on Tiamat Drive the app revokes the device's
  OAuth chain, and on a drive the user signs it out, since plain documents there were never under the key. The new key cannot travel under the old one, which the removed device holds, so every device has its own
  X25519 key pair and a rotation seals the new keys to each remaining device's public key, combined with the
  sender's own key so the receiver knows which device sent it. Public keys reach the folder signed under the account
  key, which the removed device can sign with too, so each device pins the first key it sees for a device id on
  every call, before any loss, and a rotation seals only to keys pinned before it began: a key first seen during the
  rotation may be the removed device's, so that entry is reported unreached rather than reached. Pins taken on first
  sight are the residual risk: an entry the removed device planted, and this device read, before the user removed it
  is trusted, which is why the app shows the roster and the user removes every device they do not recognize together.
  A pin also records the key it was last confirmed under. It moves only to a key this device approved within the
  pairing window, or when it is still open from a retired key: then the entry moving it is signed under a key the
  revoked device never had, which is no weaker than first sight of a new id, and it is what lets a device the
  rotation left unreached pair again and be reached by devices that did not approve it. Only the ids the rotation
  declared unreached stay open: each handover names them in its associated data, and its receiver fixes every other
  pin the moment it takes the key, before anything signed under that key can be read. Confirming pins later, as
  entries come by, would leave a device idle through the rotation open to a device stolen afterwards. A key just approved but not
  yet on the roster holds back every other first sight on the approving device, which narrows the gap in which a
  stolen device, still paired, could sign its own key into a replacement's entry; the other devices have nothing to
  hold back for, so the app revokes the lost device before pairing its replacement.
- **Pinning costs one listing per call.** Every account call lists `devices/` to pin before any loss; entries are
  read again only when their revision or edit time changed, so a steady roster costs the listing alone. The edit
  time is in the key because Google Drive restarts a recreated file's version.
- **The vault key rotates with it.** Every device was handed the vault key when it paired, and the revoked device
  can guess a PIN offline against an old account file with the old account key, so a vault key it may know cannot
  seal anything new. The PIN wrap needs the PIN, which no device keeps, so the user enters it to keep it; without it
  the PIN is removed rather than the rotation refused, because cutting the device off matters more than one way in.
  The new vault key reaches other devices sealed under the old vault key inside their handover, so a copy of a
  device's key store still needs the PIN for content, as it did before.
- **The recovery code always changes.** The old code opens a file holding the old keys, and the removed device may
  have seen it; no device keeps a code to reseal under. So the rotation returns a new code to show once.
- **Locked spaces are re-keyed by the app, not by the rotation.** Re-keying a space changes its stream key, and only
  the app knows its streams, so rotation leaves spaces under the retired keys, which every paired device opens from
  `keys/retired/`, and a space opened that way refuses to save until it is re-keyed. Tiamat Drive is the
  opposite: every file is the engine's own, so the rotation seals all of it again and the store holds nothing a
  removed device can read that is newer than its key.
- **Pins are one state machine.** Each device keeps, per roster id, at most one pin: a device key and the account
  key id it was last confirmed under. A pin is **fixed** while that id is the key the device holds, and **open** once
  the device holds a newer key. An open pin carries no more trust than first sight. Besides pins, a device keeps the
  keys it approved a pairing for in the last ten minutes (**approved**). The events, and the one rule for each:
  - *Account call* (any call that reads the roster under the held key K). For each signed entry whose key is not
    pinned to another id and not on two entries: no pin, or an open pin, becomes fixed at the entry's key under K; a
    fixed pin moves only to a key it approved. While an approved key is on no entry, no pin is made or moved except
    to an approved key (the hold-back).
  - *Approve* adds the request's key to approved.
  - *Rotate* (this device commits K to K'): the revoked ids lose their pins; every pin fixed under K but the ids
    staging found unreached is fixed under K'; open pins stay open. Staging seals only to pins as they were before
    the call began.
  - *Take a handover* (K to K'): taken only when the sender's pin is fixed under K, the key this device holds, and
    the other checks pass. Then the revoked ids lose their pins. When K is the key this rotation retired (the last id
    in `retired`), every pin fixed under K but the handover's unreached ids is fixed under K'; open pins stay open.
    When K is older, this device skipped a rotation whose unreached list it never saw, so every pin is left open.
    Either way the account call that took the key reads the roster under K' next.
  - *Enroll* and *upgrade*: the device's own pin is fixed at its own key under the key it signs its entry with.
  - *Pair* and *recover* (a key arrives with no unreached list): nothing beyond the account call the step itself
    makes under the new key. Pins kept from the old key are open there, so each is confirmed if its entry still
    carries it and moved otherwise, as first sight would. Recovering keeps the install's device key.
  - *Remove* and *revoke* drop the id's pin.

  Why each rule holds against a device that holds the key: a fixed pin is what lets a rotation be sealed to the right
  device, so only a key the user's own code vouched for moves one. An open pin belongs to a key nobody but the
  current holders could sign under, and any of them could add a new id instead, so moving it trusts nothing first
  sight does not. A handover's sender must be fixed under the held key, because an open pin may be a device that was
  unreached or revoked under a key this device moved past without hearing of it, as a device that paired again has.
  Fixing a pin at any step that cannot know who was unreached since it was last confirmed (pairing, recovery, a
  handover after a skipped rotation, or a pin already open) would fix a stale key for a device that has since paired
  again, and leaving it open is what lets it be confirmed. Only an unbroken chain of fixed pins and complete unreached
  lists carries a pin forward.
- **A device refuses what it can see is wrong.** A forged rotation is signed with the forger's own key, so the only
  checks a receiver has are ordering ones it can see: an account file must list the key the device holds in
  `retired`, which a rollback or a fork does not, and a handover is refused when another handover to the same device
  revokes its sender. Beyond that the folder cannot order two writers, which is why the sign-in goes too.
- **A device never goes back past what it has seen.** The store can hand back an older sealed file whole, since the
  old body still opens, and nothing but the device's memory can tell. So every sealed body carries a counter under
  its seal, each device keeps the highest counter it has read or written for each path, and a body below it, or an
  older body with no counter at all once one has been seen, is `rolled-back`. A counter, not the edit time: device
  clocks disagree, so an honest edit can carry an earlier time than the one it replaces. A write takes the larger of
  one past the highest seen and the writer's clock in ms, so a device that lost its memory, or never read the file,
  still writes above what others hold unless its clock is behind theirs. A rolled-back file fails the call as an
  unreadable one does, because handing the app the old copy is the harm. What it cannot catch is a device that never
  saw the newer copy, or a file the store withholds; only a server ordering writes can, and that server is the one
  being doubted. Stream chunks are named by their content, so they carry no counter. A real delete forgets the
  path's counter, so a document made again by a device with a slower clock is not mistaken for a rollback; a store
  that withheld a real delete log and shows it later can use that forgetting to hand back an older copy of the
  document made again. Delete logs keep 90 days, so a counter older than that is not enforced: a device away longer
  may have missed a delete whose log is gone, and refusing would stop its sync for good. The same memory covers the
  account file: a device refuses any account file naming a key it has seen retired, which is what the store would
  replay to a device it kept from a rotation's handover. That includes its own key when a file it cannot check, for
  want of the handover, retires it, so a forged rotation leaves the device asking to pair again even after the real
  file is back; pairing or recovering clears it. Going back to the held key would be the rollback, and a store can
  stop a device syncing anyway. The counters and retired ids live with the sign-in and go at sign-out, since
  another account's paths would collide.
- **Stream chunks name their writer.** An encrypted chunk binds its device folder as well as its stream and kind,
  so whoever holds the folder cannot move one device's handoff state or sent item into another device's folder and
  change who it appears to be from. Chunks written before this carry no device and still open, so existing logs stay
  readable; handoff ones expire within a week. Plain chunks have no key to bind with, and are for folders that are
  already private.
- **A space handle remembers nothing of a rotation.** A handle made before the rotation still carries the old key, so
  the library notes every key id it has seen retired under a checked account file, and saving a handle under one of
  them without the current keys throws rather than hand new content to the revoked device. The set is process-wide, shared by every
  `Sync` in it: a key id names one random key, so one account's retired id never matches another's, and a handle can
  outlive the `Sync` that made it.
- **One write commits.** Everything a rotation stages sits under paths named by the new key id, which no reader
  looks at, so it can be repeated after a crash, and two rotations never overwrite each other. The conditional write
  of the account file is the rotation; the loser of two cleans up and reports a conflict rather than merging two
  key changes. Nothing is copied from under the old key after staging read it: until the commit the removed device
  holds that key as fully as anyone, and its clock is its own, so no write there can be told apart from a real one.
  A write in that window is lost; the window is the length of one rotation. Files are read before any handover
  exists, so the first visible sign of a rotation comes too late to plant a locked space the retired key would then
  trust. On Tiamat Drive each call reads the account file first and fails closed when it cannot, so a device
  takes the new key before it writes and never falls back to the one it holds. Old document files become a one-byte marker rather than vanishing, so a device still
  on the old key, a revoked one or a 0.1 build, reads an error instead of an empty account.
- **A tamper is never mistaken for the user's mistake.** A folder holder who cannot read anything can still edit
  files, and the harm is an app that answers an edit with "wrong PIN" or "set up again" and leads the user to discard
  their own data. So the pairing request id is a hash of the device key (a glimpsed code cannot redirect a grant),
  the account file is signed under the account key (a deleted or edited file reads as `changed`, not `unset`), and
  the whole locked header is bound to the name, which every paired device opens first. Fields are length-prefixed
  in MACs so no future field order matters.
- **A home computer is a drive the user owns.** It holds plain files under the same layout, so everything above the
  provider, account key included, works unchanged. One sealed message format serves the home network and the relay,
  so the relay is a pipe that sees ciphertext, sizes, timing and device keys, never content, and holds nothing once a message is
  passed on. Plain HTTP on the home network is safe for the same reason; a certificate on a home address could not be
  checked anyway. Pairing uses a one-time invite instead of OAuth because there is no third party to sign in to, so
  `Sync.signInWithCode` exists for it. Replay is stopped by a request id cache bounded by the 5-minute clock window
  (an id is kept until both the time it arrived and the time it states are out of the window, and never more than an
  hour, since the stated time is the sender's to choose; a request dated more than 50 minutes ahead is refused, and
  could be served if sent again an hour or more later, once the clock reached it) rather than a counter, so a device needs no state beyond its key. The cache lives in memory, so across a restart the
  host keeps only one number per device, the time of its latest change, and refuses an older change; a replayed read is
  answered again, which is harmless. Nothing compares the device's clock to the host's start time: the two clocks may
  differ by up to the window, and a device must not be refused for the difference. The relay room is claimed with the computer's
  Tiamat sign-in, so a suspended account loses its relay with everything else. Devices join the room with a ticket the
  home computer signed with a secret gate it shows only the relay: the room name travels in every invite and sits on
  every device, so the name alone must not be enough to fill the room's slots or spend its daily bytes. The relay
  checks an HMAC rather than asking the home computer, so a join costs the computer nothing, and tickets expire so a
  removed device falls off the relay within a month without the relay keeping a list. Renewal rides on the engine's
  token refresh through `SyncProvider.refresh`, since a ticket is exactly a credential that runs out.
- **Standard constructions over hand-built ones.** Sealing to a public key is HPKE (RFC 9180, `@hpke/core`), and a
  Tiamat Drive name is AES-GCM-SIV (RFC 8452, `@noble/ciphers`). Earlier versions built the same things by hand from
  X25519, HKDF and AES-GCM; a published, reviewed construction leaves a port nothing to get subtly different and a
  reviewer nothing new to check. Both libraries are MIT, have no dependencies of their own beyond their authors'
  shared helpers, and run on WebCrypto or plain JavaScript in every runtime keepwell supports. Symmetric sealing under
  a key the account already holds (bodies, streams, locked spaces, recovery) stays WebCrypto AES-GCM with a random
  nonce, which is the standard use and needs no library.

## Signed-in identity

- **Opt-in, and the same sign-in.** An app whose server must know its user would otherwise run a second OAuth flow
  beside keepwell's. `identity: true` adds the OpenID scopes to the one sign-in, and keepwell keeps the ID token the
  token endpoint returns beside the access token. It is off by default because the consent page then also asks for
  the person's name and email address, which an app that only stores files has no reason to ask for.
- **The device reads, the server checks.** The device receives the ID token from the provider's token endpoint over
  TLS, which OpenID Connect accepts in place of a signature check, so `Sync.identity()` only decodes it. It does
  check the nonce at sign-in, so a token minted for another sign-in cannot be slipped into this one. A server
  receives the token from a device it does not trust, so `verifyIdToken` checks everything: RS256 only (the one
  algorithm every provider here uses, never the one the token names), the key by `kid` from the provider's published set,
  issuer, audience, expiry and nonce. It lives in the `/node` entry so a browser bundle never carries it.
- **Microsoft's shared key set.** One key set signs for every tenant, and each key states the issuers it may sign
  for, so the check ties the token's `iss` to its own `tid` and to the key's stated issuer. Without the second a key
  Microsoft issues for one tenant could vouch for a token that claims another.
- **Email is not an id.** A Microsoft tenant's admin sets the `email` claim to anything, so it is never reported as
  verified, and the docs point to `subject`. Google's `sub` is stable across OAuth clients; Microsoft's is per app,
  so `claims` carries `oid` and `tid` for an app that needs one id across apps.
- **Keys are kept for an hour, and an unknown key id reads them again at most once a minute.** Providers rotate keys
  without notice, so an unknown id must be able to fetch; forged ids must not turn each bad token into a request.
  Checks that arrive together share one read, and a failed read is not tried again for a minute, so a provider that
  is down is not asked once for every token. While it is down, keys read within the last day go on checking their
  tokens, so a short outage at Google or Microsoft does not sign every user out; past a day they are dropped, so a
  key the provider withdrew is not trusted for as long as the provider cannot be reached.
- **Stricter than the providers need today.** A Microsoft key that states no issuer is refused, a token for several
  audiences must name this app in `azp`, and a token is refused unless each part is the one canonical base64url of
  its bytes (no white space, no padding, no spare bits set), so one token has one spelling for a server that
  remembers the tokens it has seen.
- **Dropbox names its permissions when it states identity.** Dropbox grants only the scopes a sign-in names once it
  names any, and the OpenID scopes must be named. So `identity` there lists the three file permissions as well, and
  `accountInfo` adds the fourth for an app that has it: asking for a permission the Dropbox app lacks fails the
  sign-in, and keepwell cannot see which the app has.
- **A Dropbox ID token with no nonce is kept on the device, and refused by a server that asked for one.** Dropbox's
  OpenID support is a developer preview whose documentation does not mention the nonce. Failing every Dropbox
  sign-in if it turns out not to return one would take sync away over a missing courtesy: the device got the token
  from Dropbox's token endpoint for a code PKCE had already tied to this sign-in. A server has no such tie, so
  `verifyIdToken` is no more lenient for Dropbox than for anyone, and the docs say what an app loses by checking
  without a nonce. A token that does carry one must carry this sign-in's.
- **Tiamat's issuer is its origin.** The account server's address is configuration, so the check takes the origin
  the app gave `tiamat`, reads `<origin>/.well-known/jwks.json`, and requires `iss` to equal that origin as text. An
  origin that is not written as a URL's own origin (a path, a slash, a default port, upper case) is a mistake in the
  call. One that is well written but not the server's, such as `http` for `https` or a trailing dot, names another
  server as far as the check can tell, so it is read and the token refused for its issuer. The
  server signs with RS256 like the others, so the check keeps one algorithm.
- **One id per Tiamat account, in every app.** `sub` is the account's id, not one made up per app: the apps that
  sign in with Tiamat are one family, and a server that serves two of them should see one person.
- **A home computer states no identity.** `identity()` resolves null there.

## Signing out and keeping the keys

A sign-out has three shapes, because the device's state splits in two. What belongs to the sign-in (tokens, revisions,
rollback counters, floors, the membership it remembered, the owed reseal of pin files) is cleared by all of them. What
belongs to the device (its id, the keys under `device:` and `sign:`, what it pinned and retired, a rotation in
progress, an unfinished setup, its biometric unlock) is deleted by the default and left by `keepKeys` and by a move,
whose new sync gets a copy first. If the id went and the keys stayed, the device would come back unlisted, and a later
default sign-out would not find the private keys that a handover is sealed to; so a keep leaves the id with them. The
vault key in memory is dropped by all three, so the next sign-in starts locked.

Kept keys are held to three invariants, and each path that touches them is written against one rather than case by
case:

1. **One account per storage key.** Everything the device holds under one storage prefix belongs to the account whose
   file names the held key (or, with none held, the unfinished setup's key), lists it as retired, or ends a rotation
   the device has under way. A key comes in four ways: pairing, recovery and setup, which look at the account file
   before they take the key, and a move, which copies the moving sync's state over the target's storage key. For any
   other account the device first deletes every key and clears every entry that says who it was there, as a default
   sign-out does, and pairing, recovery and setup enroll with a new id. A move replaces whatever the target's
   storage key held, sparing the keys the moving sync names, since a move back to a storage the device used for the
   same account finds the same ones there. It writes its entries there before its last step, the note in the old
   storage, and keeps what they replaced until that note is written; then it deletes the replaced keys. A move that
   does not happen, refused or failed at any step up to the note, puts the replaced entries back and clears only the
   sign-in to the target, so that storage key is as it was, kept keys included, and a default sign-out finds them. Only
   a key store that refuses the deletion after the note can leave a replaced key behind. Otherwise the next
   account would overwrite the entry naming the first key, which would stay in the key store with nothing left to
   find it, and both accounts' device lists would carry one device id and one pair of public keys, which links them for anyone
   who reads both storages. Since the rule is checked where a key comes in, it holds whatever led there: a keep, a
   rollback, a forged account file the user then paired into.
2. **Kept means not yet confirmed.** A keep sets `<prefix>kept`. While it is set, a storage whose account file does not
   lead to the kept key reads as it would on a new device: `unset` with no file, `unpaired` with another account's;
   setup on an empty storage clears the kept keys first and makes a new account, and setup on another account's is
   refused with a message that points at pairing and recovery, deleting nothing. Signing in alone deletes nothing, so a
   user who picked the wrong account signs out with `keepKeys` again and loses nothing. The entry goes the first time
   the held key checks against an account file (`paired`, `rotated`, or any call that uses the key), and from then on a
   missing or foreign file reads `changed` and setup is refused, as on any signed-in device. Clearing it only ever
   makes the device more careful, so it is cleared eagerly. The cost is in the window before that: on the kept
   account's own storage a deleted account file reads `unset` too, and a setup there gives up the kept key. That is no
   worse than the default sign-out, which gives it up at once; the window is the price of letting a different account
   be set up without first erasing the keys by hand. In that window the kept id is also never written to a storage
   that is not the kept account's: a delete log and stream chunks are named by the device id, so removing a document
   or writing a stream there is refused with `not-paired` until the device has joined that account, which links the two
   accounts in neither storage. On a store that refuses devices until they prove membership the
   device proves with the kept identity in that window, so a store that serves two accounts can see one device in
   both until the second account is joined.
3. **Every key the device holds is named in its `kv`.** Forgetting an identity deletes the keys first and clears the
   entry naming the held key last, so a try that the device's storage cuts off part way still sees the other account
   on the next try and finishes. A key store cannot be listed, so a default sign-out deletes what
   the `kv` names: the held key, a rotation's staged keys, the two setup keys, and the `device:` and `sign:` keys of
   every id in `<prefix>deviceids`. A session lists each storage a keep left keys under with its storage key in full,
   so a default sign-out reaches them while signed out, also once the app no longer configures that provider: the
   deletion reads only the `kv` and the key store, so a stand-in provider that refuses every request is enough. A sync
   object on its own needs no list, since its `kv` still names the held key. A key the `kv` does not name cannot be
   found: keys made under a device id a 0.14.0 sign-out dropped are such keys, and removing that id from the device
   list is what makes them useless.

An unfinished setup stays through a keep because it belongs to the key it would finish: the vault key exists only in
the setup's entry until the recovery file is written, so dropping it would leave an account that can never get a recovery
code, a PIN or a second device. Invariant 1 removes it the moment another account comes in, so it is never given to
another account's setup; only the same account's file, naming that key, lets setup finish it. A move still drops it,
since its entries are named after the old storage key.

A session that is signed out signs in again under the storage key it kept keys under. A move between two storages of
one kind keeps the second one's state under `<base>moved:`, and a sign-in to the base key would come back with a new
device id. The session reports `signed-out` only after the kept keys are gone, so an app that signs in again
on that change does not have its new sign-in cleared under it.

## Moving between storages

- The move copies files, not documents: it works at the account folder through each side's own provider, sealing
  included, so it moves every app's data and keepwell's own files without knowing any app's data shape. The moving
  device's revisions and content hashes for what it copied are written for the new storage, so its first pull there
  hands the app nothing it already has.
- The account key moves with the files. Starting the new storage with a new key would make every device pair again
  and show a new recovery code, which is what switching by signing out and in again costs.
- The device's own account state (its id, device key, pins, retired keys and unlocks) goes with it; sign-in tokens,
  revisions and sealed counters belong to a storage and start fresh.
- The old storage is told only by a note, never emptied: deleting it would race devices still pushing there, and it is
  the user's backup until they remove it. Its last edits are not lost because the device that made them still holds
  them and pushes them on joining the new storage.
- A session keeps a sign-in beside the one in use when both would share storage keys on the device, as a move from one
  home computer to another does, so neither sign-in clears the other.

## Pooled storage

- A pool is a sealed store whose files sit on several drives. Sealing comes from the engine, as for the Tiamat Drive,
  so a file can move between drives without its name or content ever being readable on any of them.
- There is no map of where each file lives: each drive's own listing is the truth, and the pool lists them all. A map
  would be one more file that two devices race to write on every save and that can be lost with its drive; listings
  cannot disagree with what the drives hold. A drive that cannot be reached is listed as this pool last saw it, so
  the engine sees its files unchanged rather than deleted; one this pool has not listed yet adds nothing until it
  answers, which the engine also never reads as a delete, since deletes come only from the delete logs.
- A revision is the drive's own revision with the drive's id in front, so a conditional write goes to the copy the
  writer read and a stale write is a conflict there. Small files go to the home drive first, so the files devices
  create at the same moment, such as a settings document, meet on one drive and one of them gets the conflict.
  Larger files placed by two devices at once on different drives would both stay; the newer copy wins at the next
  balance.
- Placement takes the drive with the most room left under its limit, never more than the drive reports free. The key
  file keeps two copies wherever there are two drives, since the recovery code is the only other way back to it.
- A move copies, reads the copy back and compares it, checks the old copy has not changed meanwhile, and only then
  removes it. A copy is dropped only when enough other copies can be read at that moment and each is the same or a
  later edit, so a copy on an offline drive or one that fell behind never stands in for it. Balancing takes a two-minute
  lease file on the home drive, renewed as it goes, so two devices never move the same file.
- The settings are a sealed file on every drive rather than a synced document: a device must know the drives before
  it can build the pool that would hold such a document, and with a copy on every drive, signing in to any one of
  them is enough to learn the rest. The later `updatedAt` wins; settings change rarely and by one person.

## Partner home computers

- Partners share one key and one gate, not a key each. A device then pairs once, a request sealed for "the home
  computer" opens on any partner, and a ticket opens any partner's relay room, so a device needs only the extra
  addresses and rooms, which every answer brings. The cost is that a partner holds the key that answers as the home
  computer, so removing one means changing that key ("Changing the home computer's key").
- Each partner keeps its own relay room: the relay keeps one computer per room and drops the older one on a new join,
  so two computers in one room would push each other off. No server change was needed.
- Only the computer that joined runs the mirror, against the one it joined. One driver means one record of the last
  match and no two passes racing each other over the same file. A group of three is a star; the leaves meet through
  the middle.
- The mirror copies files, not documents: it never reads them, as a drive never does. Tombstone logs are files with
  one writer each, so the latest copy is always complete, and the engine on every device applies them as on a drive.
  When both partners changed one file apart, the later edit wins with no conflicted copy, since the mirror cannot
  know which files are documents; a device that made the losing edit still holds it and settles it as any conflict.
- A device renews its ticket daily rather than weekly so that it stores a new partner within a day of the partner
  joining; until then it knows of it only while the app keeps running.

## Changing the home computer's key

- A change of key has to be believed by devices that hold only the old key, and the removed computer holds that key
  too. So the old key cannot be what vouches for the new one. A separate signing key does, held only by the computer
  the group started on and never sent to a partner; a device learns its public half when it pairs. The removed
  computer can then announce nothing a device will follow.
- One computer signs, not any of them: a signing key every partner held would be the shared key again under another
  name. The cost is that the first computer must be running for a removal made elsewhere to finish, and that a group
  whose first computer is lost cannot change its key and is set up again. A removal on another partner still takes
  the computer off the device list at once; the key follows on the next mirror.
- A device that paired before this holds no signing key, and is not given one later: it pairs again after a removal.
  Taking the key from the first answer that offers one was the tempting choice and the wrong one. Every answer such
  a device can open is sealed under the old key, the removed computer holds that key and is still among the
  addresses the device tries, so it could hand over a signing key of its own and then move the device to a key only
  it holds, cutting the device off from the real group for good. Pairing is the one moment a device knows who it is
  talking to, so that is the only moment it takes the signing key.
- A removal is final for its id, whatever pairing time a record states. Partners write shared state, pairing times
  included, so a removal that a later pairing time undid could be undone by the partner being removed, for itself
  or for a device it paired. It costs nothing: a device gets a new id each time it pairs.
- Membership is checked again after a request has run, not only before. Requests are not serialized against a
  removal, and an answer built across that gap could carry a ticket or the key made by the very removal.
- Keys given up are kept for good and used for one thing, telling a paired device where the key went. The other
  choice, refusing the old key outright, would make every device pair again after a removal, which is the cost the
  shared key was chosen to avoid.
- The relay room keeps its name. A new room would be simpler for the relay, but an account without an email address
  is allowed two rooms, and each change would spend one. So the relay learned one small thing instead: a computer
  may show gates it gave up beside its gate, and tickets signed with those still open the room. The computer stops
  showing a gate once every device has a ticket under the new one, or after a ticket's life, so what the removed
  computer can still do with the old gate (take up the room's device slots, never read) has an end.
- The change counts up and a device follows only a higher count, so an old signed change replayed by the removed
  computer moves no one back.

## Big files to and from a home computer

- The relay passes 8 MB a message and its limits are not ours to raise cheaply: a Durable Object holds each message in
  memory. So the file is cut, not the limit raised. A part is 4 MiB because base64 in JSON and the seal grow it by a
  third and a little, which still leaves room under 8 MB.
- Parts are used on every route, the home network included, so there is one path to test and a file's size never
  depends on where the device happens to be.
- Reads carry the revision in every part and start over when it changed, so a device never joins halves of two
  revisions. Writes are held by the computer and written in one step at the end with the same revision check as any
  write, so a file is never seen half written and a lost race is a conflict as before.
- Parts wait in memory, not on disk: `HomeFiles` has no notion of a partial file, and adding one would put a new
  duty on every app's own store. The price is the memory limit, 512 MiB unless the app sets one. An app holding
  larger files gives the computer a larger limit; streaming to disk is the step after that if it is ever needed.
- An upload belongs to the computer that took its first part. A device that changes to a partner mid-file is told
  to start again, which is simpler than partners handing parts to each other and costs one resend in a rare case.

## A home computer with no window

- `startHomeComputer` is the calls an app already makes (files in a folder, the listener, the relay, the mirror) in
  the order they need, with the state in one JSON file. It is in the Node entry, not a package of its own, because
  it adds no dependency and an app's own background process wants the same call.
- The `keepwell-home` command talks to the running computer over a socket in its folder, readable by the user alone,
  so `invite` and `remove` act on the one process that holds the key; a second process opening the state file would
  race it.
- Signing in to Tiamat uses a loopback redirect the command listens on, and falls back to pasting the address the
  browser lands on, which works over SSH to a computer with no screen.
- The sign-in is unsealed: the computer wants a token to join the relay with and reads nothing from Tiamat Drive, so
  it is never given the account key.
- Staying awake is the operating system's business; the README says which setting, and the command does not change
  power settings behind the user's back.

## Membership

- A member is a device, not a person. The record names the device's signing key, so a shared phone can outlive
  whoever carries it, and a person with two devices is two members.
- Authority only runs downward, and never sideways: a member signs, changes and renews only roles below its own.
  Two admins can then never put each other out, so there is no conflict to settle and no vote to hold.
- A member can hold a record from each signer, each in its own file, and is what the highest role among them says.
  With one file per member, any member allowed to sign some role could write over the record of an equal or of the
  founder with a lesser one. Now such a record sits beside the real one and loses to it, and nothing a lower or
  equal member writes can take a role away. The cost is that lowering a member is not final against a member in
  between, which can still sign the roles it is allowed to; that is its role, and removing it ends it.
- A record is checked against its signer's present record, not against history. That keeps the check a walk from
  the founder down with no log to replay, and it makes a demotion bite at once: everything the demoted member signed
  stops checking. So whoever lowers or removes a member signs again, in its own name, what that member had signed:
  admissions outlive the admitter, and so do its removals. It always may, since it outranks everything the member
  could sign.
- A removal is a floor under a member's record versions, not a mark against a key. One kind of statement then
  covers removing a member and making a demotion stick, and admitting the device again needs nothing undone: a later
  record is simply numbered above the floor. The floor is kept per role so that a removal reaches only the roles
  under its signer; a sub-admin's statement naming an admin's device does nothing to the admin's record.
- A removal states its own reach (`under`) inside the signed bytes. Reach read from the signer's role alone would
  widen when a higher member signs the removal again for a member it is lowering: a sub-admin's statement about an
  admin's device, harmless as signed, would start to count under the founder's name.
- Taking over what a lowered member signed is an admission, not a copy: the acting member signs again only for a
  device and key it reads on the roster itself. Copying would put its name to whatever ids and keys the lowered
  member chose to write.
- A device remembers only the anchor, the floors and its own removal count. Remembering the highest version seen per
  member as well let any member that may sign for a device id raise that memory past its real record.
- A device remembers floors, not statements. What it has read then holds whatever happens to the file or to its
  signer afterwards, which is what "never withdrawn" has to mean in a folder anyone with the key can delete from.
- Removals are numbered per signer and written create-only, so each has one path forever and two calls cannot
  write over each other.
- Removing a member rotates the account key in the same call, after the removal is signed: a removal that left the
  key in place would leave the device reading everything. The checks the rotation would fail on run first. There
  is no second attempt inside `removeMember`: once the removal is signed the device is no member, and a retry that
  skipped the role check would revoke on the word of whoever holds a remembered floor.
- A signer's lapse is treated differently from its demotion: what it signed while current stands. Otherwise one
  admin away for three months would put out everyone it admitted. The price is that a lapsed signer can still date a
  record inside its own time; removal, not lapse, is what answers a member gone bad.
- Lapse is a date in the signed record rather than a removal someone must issue. Every device reads the same date,
  nobody has to be running when it passes, and a phone left in a drawer falls out by itself.
- Renewal is asked for by the member, in a file it signs, so that a device nobody has started in months is not kept
  alive by an admin's app that happens to run. The ask names the record's version and so works once.
- `version` is a clock reading pushed above the signer's own last and above the other records that check. A plain
  counter would let a device with no memory (a new admin, or one whose member file was deleted) sign a number others
  had already passed; the clock keeps it ahead without that memory, and the count keeps a slow clock from going
  backwards. Another signer's number is followed only within 366 days of the clock: an honest clock is never
  further out, and following any number would let one record numbered at the top spend every number for that device.
- Every number in a file is bounded when it is read, below the largest whole number, so "one more" always exists
  and compares exactly.
- The founder's record can be written again by the founder whenever the folder's is missing or does not check, since
  a device's trust is in the founder's key, not in that file.
- The founder code is a second signing key, not a copy of the founder's. The founder's key stays in its device's
  key store, where secure hardware can hold it; what the paper opens can only name a new founder, and every device
  can tell that from an ordinary record. The key is sealed inside the founder's signed record rather than derived
  from the code, because WebCrypto cannot make a P-256 key from chosen bytes without the public half beside it.
- Every device keeps the sealed code key in its anchor, and the founder's record it last checked, so a folder that
  lost that record loses neither the members nor the way to replace the founder. Without the kept record, whoever
  can delete one file could empty the membership exactly when the founder's device is gone and cannot write it back.
- The code key is not replaced when it is used. A device that missed one change of founder can then still follow
  the next, with no chain of keys to walk, and the paper the user already holds stays the one that works. The lost
  device never held the code, so there is nothing of it to shut out by changing it.
- A new founder takes over the earlier founder's records before it writes its own. Until that write none of them
  checks, so the change of founder is one file: members are never seen without their places.
- The founder's record lives at one fixed path, written create-only, so two devices founding at once cannot both
  succeed, and a device finding its anchor needs no search.
- The founder's record is bound to the account by an HMAC under the account key, beside the signature rather than
  inside it. Whoever can write a plain folder has no account key, so first sight takes only what a device of the
  account wrote. Outside the signature, so any device holding the key can bind a record an older version wrote, or
  bind it again under a new key after a rotation, without the founder's key; and older versions, which check only
  the signature, read the record as before. It binds the group, the founder and the code key, not the whole
  record: the signature covers the rest. An unbound
  record still stops a device founding when the account vouches for its founder's signing key, because until every
  device writes the binding one may be a real founding. The roster entry is that evidence because a founding device
  has signed its key into its own entry under the account key before it founds, and a rotation carries the key over:
  a folder writer can plant a record, but not an entry that vouches for it.
- A new device gets its founder under the pairing code's MAC, in the grant, instead of at first sight in the folder.
  The code already proves the two devices met; the grant is the one message the folder cannot write. That grant is
  a new format rather than an added member of the old one, because an added member is outside the old MAC and could
  be taken off. The cost is that a client knowing only the old format cannot pair into an account with a membership.
- The approving device's floors are taken only in the roles under its own, and only with its signature on them.
  Taken whole, a sub-admin could hand a new device floors that put out admins, which is more than any removal it
  can sign; unsigned, it could hand them over in the founder's name.
- A role named at pairing is signed later, at the approving device's next renewal. The request cannot carry a signing
  key without changing a format the phone ports read, and the new device's roster entry, which does carry it, exists
  only once pairing is done. So the new device says which id and signing key are its own, under a key
  sealed to it in the grant, and the approving device signs for exactly that. A key from the pairing secret would
  not do: whoever saw the code could then name any device for the role. The roster alone cannot tie the two together: an
  entry is anyone's to write who holds the account key, and the request's device key is public in the folder.
- Who may pair and revoke is checked in the client and nowhere else. It keeps honest apps to the roles today; keys
  per area are what will make the roles hold against a device running something else.
- Membership is not sealed to the account key's MAC as the roster is. A record's authority is the signature chain,
  which a rotation need not rewrite; the roster's MAC says only that a key holder wrote it.

## Areas

- keepwell keeps an area's rule and hands out its key; it does not seal the area's data. Documents, streams and
  files already take a key from the app, so an area key is one more key to pass them, and a device that holds an
  area's bytes without its key is just a device holding sealed bytes. That keeps where data sits apart from who
  reads it.
- The account key stays what it was, the key of what everyone reads. Areas are added beside it, so an account
  without them, an earlier client and the phone ports all go on as before.
- A key is sealed to a public key the member signs with its membership key, not to the device key on the roster.
  The roster is vouched for by the account key, which every paired device holds: a member of a low role could put
  its own key in a higher member's entry before a granting device first read it.
- A grant is not signed. What makes a key the area's is the signed record naming its id, so anyone may carry a key
  to a reader and nobody can pass off another. A basic member can then hand a key on to a late joiner, and readers
  do not wait for an admin to come by.
- A key record carries every earlier key under the new one, signed with it. A reader walks no chain of old records,
  whose signers may be long removed, and a member that joins later reads what was written before it came.
- Key signers are sub-admins and up that read the area: exactly the members able to remove one of its readers. A
  removal can then always be followed by a key change from the same device, with nobody else needed.
- A key record says which roles it was sealed to, and the key goes no lower than that whatever rule a device sees.
  The folder can hide a later rule from a device that was away; it cannot unsign the record.
- A key record names the devices its signer knew removed, with the removal's number. A device handing the key on
  may have been away for the removal and be shown the membership from before it; the record it must read to hand the
  key on at all then tells it who not to hand it to. The number, not the bare id, is named so that a member admitted
  again later is a reader again with nothing to undo.
- A lapsed member signs no key: it is given none, and a key it made for itself would be one. Its rules still count,
  since a rule alone opens nothing and an admin's absence should not close what it made.
- Rules and keys are numbered by the clock, like member records, and a number more than a year ahead is not
  followed. A signer gone bad can then not spend an area's numbers.
- `founder` is not a reading role. Every signer of rules is then a reader of every area it can sign for, so there
  is no area an admin could take over by signing a looser rule for it.
- A device between a removal and the key change that follows it seals nothing: the area is between keys, and falls
  back to no earlier one. An earlier key may be held by someone removed long before.

## Policy

- The policy is signed, not sealed under the account key as pool settings are. Every paired device holds the
  account key, so a sealed file says only that some device wrote it; a signature says an admin did.
- It is one file for the whole account, in `members/`, because it is the membership's: where data sits and how long
  a member lasts are the admin's word, and the admin is a member.
- Which roles read an area is not in it. That rule lives with the area's keys, where changing it changes a key in
  the same call; a second copy here could disagree with it.
- The policy's body is a string inside the file. A signature over fields would have to list every field a later
  version adds; a signature over the bytes covers them unread.
- A reader takes all of a policy or none. Half a policy, with the placements a reader happens to know, would put
  data where the admin did not say. So a key the reader does not know refuses the policy too: a later version that
  adds one must be followed whole or not at all, and a new `format` is how it reaches readers that can.
- A policy outlives its signer's role. The account's settings are the account's, not the admin's who last typed
  them; an admin removed for other reasons should not take the placements with it. Whoever removes an admin over
  its policy sets another.
- Of two policies with one number every device moves to the lower signer id, also one that read the other first.
  Keeping the first read would leave devices that cannot sign a policy apart until an admin noticed.

## People

- A person is linked to a device, and the role stays on the device. Membership is built on a key a device holds,
  and no drive can check who is holding the device. Giving a role to a person would mean some device deciding, from
  a sign-in it cannot verify offline, that a new device is that person, and signing it in. So the link is a label
  on a member that already has its role, and a person's role is read from their devices.
- It is a new file beside the member records, not a field in them. A member record's signature covers its fields,
  so a new one would stop earlier versions and the phone ports reading the record at all; a file they do not know
  they pass over.
- Who may sign follows admission: a member above the device. Whoever could admit the device, name it and remove it
  is who says whose it is, so the link adds no new kind of authority and no way for two equals to contradict each
  other about themselves.
- A device's own word is a claim, kept apart. Without it an admin would have to type a provider's id for the
  person, which nobody knows; with it the new device says "I am ada@example.com at Google" from its own sign-in and
  the admin confirms what they see. It is shown as unconfirmed because it is: any member can claim to be anyone.
- The founder's claim is its link, since nobody is above it to confirm one. The founder already holds every right
  the account has, so its word on who carries its own device costs nothing.
- The ID token is not put in the folder. It would let a member above the device check the claim, but it is a
  credential an app's server accepts for an hour, it carries an email address, and on a drive the folder is plain.
- The statement names the device's signing key. A device id that comes back under another key is another device,
  and what was said of the first should not carry over to it.
- Claims and links are numbered apart. Numbered together, a device could date a claim a year ahead and push every
  link for itself past the number readers take.
- A link falls with its signer and is not taken over, unlike an admission. Taking over would have a member put its
  name to a person it never looked at. The cost is that removing an admin drops the links it stated, which is
  written down as a limit.
- `label` is separate from `subject` and never compared, so two devices of one person can show different addresses
  and still be one person, and nothing a signer types as a label can merge two people.
- Nothing opens or locks on a link. Areas and the store go on checking device roles, so a wrong link shows a wrong
  name and does nothing else.

## Phones

- A phone runs the same TypeScript in a web view, where the encryption already is, and a real iPhone ran it fast
  enough (`test/phone/README.md`). A port in each platform's language would be a second and third copy of the sync
  rules to keep in step.
- A web view cannot listen, cannot send multicast, cannot reach the Keychain, and may refuse plain HTTP to an
  address on the Wi-Fi. So all of that is the app's, behind one bridge of named calls, and keepwell's side is
  written against the bridge alone. An iPhone app and an Android app answer the same calls, and a test answers them
  in memory.
- Requests to another phone go out through the app too, not the web view's `fetch`: the page's origin and the
  platform's rules on plain HTTP then do not decide whether sync works. Nothing is lost by it, since every request
  is sealed before it leaves the web view.
- The app stores bytes under keys and knows nothing of names, revisions or what a file is. What must hold for sync
  (the revision a write is checked against, data written before its record) stays in the one TypeScript copy.
- The folder is read once and remembered, because a pass lists every file and a call to the app for each would
  cost more than the pass. One web view owns a folder; two would each miss the other's writes.

## Phones copying to each other

- Every phone holds the files and no phone is the hub. That is the partner group, not a new thing: a phone joins
  another with a partner invite and from then on holds the group's key, so the pairing, the removal list and the
  replay floors partners already share carry over unchanged. What changes is who mirrors with whom.
- One of each pair copies, as with two partners, and for the same reason: one record of the last match, and no two
  passes crossing. With two drivers and two edits made at the same time each would take the other's, and they would
  swap for ever. The rule has to give the same answer on both sides from what both can see, so it uses only who
  joined whom and the two rooms. The one that joined copies because that is what a partner computer running the
  mirror already does, so a group of old and new never has two drivers for one pair.
- A holder says who it is in its answer. Every holder of a group shares one key and one tag, so neither the key nor
  the announcement tells them apart, and an address may have passed to another phone since it was last heard. The
  room is already the name partners know each other by.
- A holder that joined before another existed takes that other's word for being in the group, once the other proves
  its own device key. The group's key cannot say which holder answered: every holder has it, and a holder removed
  before the group changed its key does too, so it could answer as a holder still in the group. The proof is a
  shared secret of the two device keys, so it needs nothing signed and nothing new kept. After a removal the group
  takes a new key anyway, and the proof is what still holds while that change is on its way.
- Every request of a pass names the holder it is for. On a phone an address passes to another phone as people come
  and go, and the session a pass began with says nothing of which holder answers the next request.
- A phone that has met a holder only through a third still keeps its own record with it. Without one, a file
  removed on one would come back from the other the first time the two met alone. So when both show the same
  content revision the pair records the match without reading the file, which is also what keeps three phones from
  each sending every file to the other two.
- The network only. The relay and direct connections would let a phone at home copy with one elsewhere, but which
  holder answers in a relay room, and what it costs on a phone's data plan, are questions the Wi-Fi does not ask.
- The phone's own app is a device of its own holder, paired like any other, over an address that never leaves the
  process. The app then needs no second way to read files, and what a holder does for a paired device (replay
  floors, removal, watches) holds for it too.
- The announced name ends in random characters. Holders of one group share the tag, so a name made from the tag
  alone was the same for each of them, and only one would have been seen.

## Store lock

- The store checks the membership itself, from a copy, with the code a device uses. A second implementation on the
  server would drift from the first, and every difference between them is a member one side takes and the other
  does not. So the walk is one function, and the server runs it.
- The copy is clear and separate from the account folder. The folder's own membership files stay sealed on Tiamat
  Drive and nothing about them changes, so a device that does not know the lock reads the membership as before, and
  an account that is never locked tells the store nothing.
- Offering is open to any sign-in, and safe because the store keeps only what checks. A store that took files only
  from proved members could never be handed a lapsed founder's renewal or a new founder's record: the device
  holding it is, to the store, no member yet.
- Locking is the founder's call alone, though every member could offer the same files. A locked account refuses
  every device whose keepwell does not know the lock, and whether those are all updated is not a basic member's to
  decide.
- A proof is bound to the access token, not to a time. A time needs the device's clock to agree with the store's;
  the token is already what the store checks on every call, and a signature over its hash is no use with any other.
- A proof is asked once for each token, not once for each write. The store cannot tell one sealed name from
  another, so a signature on each write would let it check nothing more than that the writer is a member, which the
  proof has already told it.
- A newly paired device comes in on a pass, not on a record signed at approval. The approving device does not know
  the new device's signing key until it reads the roster, and the new device cannot write the roster unserved. The
  pass is keyed by a secret only those two hold, from the grant, so the grant's format is unchanged.
- The store does not tell roles apart. It cannot: a role's reach is over areas, and the store sees no area. Keeping
  a non-member out is the part only a store can do, and the part every other rule in "Membership" was waiting on.
- Releasing the lock is the founder's alone and forgets everything, so an account that turns the lock off is, to the
  store, one that never had it.

### The device's side

A device does nothing about the lock until the store refuses it. The proof is made inside the one place every call
gets its access token, so no caller in the library or the app knows the store is locked: a refused call is proved
for and made once more. A refusal the library raises itself carries no HTTP status, which is how the two are told
apart, and why a failed call against the copy is raised without one, since a 403 there would have it made twice.

The copy is brought level by comparing hashes rather than by remembering what was sent. A device only remembers that
something is owed, written before the folder write so a crash between the two leaves the debt, not a folder that is
ahead with nobody the wiser.

A device the store will not serve cannot read the folder, the roster or the policy, all sealed. So the two calls that
must still work for it, the founder renewing itself and the founder code, run the ordinary membership code over the
copy in place of the folder, and what they write is kept in the device's storage until it can go to the folder. The
device's own anchor and floors apply to the copy as they do to the folder. The copy is weaker than the folder in one
way: it is clear and nothing seals it to the account, so the store could serve a founder record of its own making. A
device therefore remembers nothing it reads from the copy until the store has taken what it signed and serves it. A
renewal runs only for a device that already holds its founder, against that founder. A device that holds none and
uses the founder code reads the founder record alone: the code opens the founder key of any record that copies the
real one's sealed key, so the record's own signer is no evidence, and whatever it signed (members, removals) is left
behind rather than signed again. What the device signs then rests only on the code.

### On a home computer

- A home proof is bound to the device's key, not to its credential. A home computer already knows which device sent
  a request from the sealed header, and the credential a device holds changes with every ticket, so binding to it
  would ask for a new proof each renewal and prove nothing more. The binding carries a label so it can never be
  mistaken for a Tiamat token's hash.
- The gate lets a device the lock does not serve do exactly what it could do on Tiamat Drive, read the key files and
  write its pairing files, so pairing into a locked account works the same on either store.
- Partners pass the lock as signed, counted changes, never as a flag. A flag with a time would let any partner
  unlock the group, and a recorded release could be put back later; a counter the founder signs can only go
  forward, and only the founder moves it.
- Partners compare the copy by hash on every mirror and move files only when they differ, since the copy is small
  next to the files and a pass runs every minute.
- A partner is served without a proof because it already holds every file and the computer's key: asking it to
  prove would keep out nothing it could not read anyway.
- A locked computer that comes back on waits to hear from a partner before it serves, so a removal made while it was
  off is not missed, but no longer than 30 seconds, so a partner that stays off does not keep the whole house out.
- An unlocked computer that hears of an unlock it cannot check still moves its count. It has no copy to check by, and
  leaving the count behind would let it take, later, a lock the founder has since undone. A partner could move the
  count without the founder; that only stops a lock taking until the founder locks again, and a partner already
  holds every file.
- Holders on one network do not carry the lock yet. They copy with many holders at once, and a lock there needs a
  holder to prove which one it is before it takes a change from it.
- The refusal is marked as the lock's own. A home computer answers `not-member` for other reasons too, and only the
  lock's refusal should have a device prove itself and ask again.

## The home network listener's limits

- Anyone who reaches the port can connect, and a sealed request proves who sent it only once all of it is in, so
  what a connection may cost is bounded before then: connections open in total and per address, bytes held per
  request and across all of them, and time for the headers, between body bytes and for the whole request.
- The listener reads a request's first bytes, its unencrypted header, and asks the host whether the device key there
  is paired. A paired key may send up to 64 MiB; any other key, which is what a pairing or a hello carries, 64 KiB;
  bytes that start no request this build opens are refused there. The key in the header can be copied by anyone who
  saw a request on the network, so it only chooses which cap applies; the total cap is what bounds a copier.
- A request whose length is declared has all of it reserved against the total once it is let in, so two half-read
  requests cannot each hold half the budget and starve each other. A refusal is a 413, 431 or 503 and a closed
  connection; a device then tries its other routes, as it does for any address that does not answer.
- Node's own `maxHeaderSize`, `headersTimeout`, `requestTimeout` and `maxConnections` do what they can; the per-address
  count, the gap between body bytes and the byte budget are the listener's, because Node has no setting for them and
  `server.timeout` would also cut a 25 s watch while the host answers it.
- A request in a channel version this build does not open is read past without being held, so the device gets the
  version notice in the 400 however long its request is.

## Direct connections to a home computer

- The offer and answer travel as an ordinary sealed request (`direct`), so only the paired device and its computer
  see each other's network addresses; the drive or relay that carries them sees sealed bytes. The data channel's own
  encryption is not relied on: every message on it is sealed as on the home network.
- The user's own drive is the introducer before the relay, so a private pairing can set up a direct connection without
  Tiamat. It is slow (a drive notices a new file in seconds, Google Drive and OneDrive in up to 15 s), which is why it
  only sets up the connection and otherwise is the last route before the relay.
- No TURN server: when two networks cannot reach each other directly, the relay is the fallback, and a private pairing
  asks first. STUN is Cloudflare's, which already serves the account server, so on a Tiamat account a direct connection adds no
  company; on a private pairing over the user's own drive it does, and Cloudflare sees both ends' addresses.
- The host never runs WebRTC itself: `homeDirectAcceptor` takes a `handle`, so an Electron app can run it in a window,
  where Chromium's WebRTC is, and pass each request to the host in the main process.

## Files

- A file is chunked rather than stored whole because every store caps one request (Tiamat Drive 25 MB, the home
  relay 8 MB, and the drives' simple uploads), and because a whole-file upload restarts from zero when the
  connection drops. A chunk is one ordinary create-only write, so files need no new provider call and work on every
  provider, a pool included, where each chunk is placed and balanced on its own.
- Each file has its own key, not the account key, so it can be shared by handing out that one key, and so the
  server can serve a shared file's folder without anything else of the account. Its paths are clear on a sealed store
  for the same reason; they hold only random ids.
- A chunk is bound to its position, the version and the key id, and the index lists every chunk's tag, so a store
  cannot reorder, swap, drop or mix in chunks from another version or file. Chunks are not content-addressed across
  versions: a new key (after a share is revoked) must reseal every byte anyway.
- Resume needs no state on the device but the version id. The tag in each chunk's name is keyed and covers the
  position and the plaintext, so a stored chunk is reused only when it holds exactly what would be sent, and the name
  reveals nothing about the content.
- A version is immutable once its index is written, so there is nothing for two devices to conflict over except
  which version is current, which sharing's `head` holds.

## The box

- The box is a thin layer over Files and the Files list. A name resolves through the list; the layer keeps no index of
  its own, because a second index is one more file two devices race to write and can lose.
- A path is the folders' names joined by `/`, so two folders of one name made at once are one path rather than two
  places a file can hide. Folders are made on the way down and reused by path, the lower id when there are two.
- Names are not unique in the list. The box gives a name to the newest edit, the lower id on a tie, and renames the
  others `name (other device xxxx)` with four characters of their own id, so two devices that both see the clash make the
  same rename and nothing is lost.
- Bytes first, name second: a save stores the version before it lists the name, so a listed name always has content,
  and a save cut off leaves unlisted bytes rather than a listed name with none.
- `important` is a flag on the list entry, sealed under the Files key like the name, and it is also the record's first
  byte, which is outside the seal: a marked entry is version 2 and every other is version 1, so older releases refuse a
  marked entry rather than drop the mark, and the store can tell which files are marked. Hiding that needs every record
  written as version 2, which a release that reads only version 1 (0.14.0) would then leave out of its list, so it waits
  until none is in use. The pool reads it only to decide how
  many copies to keep and learns nothing else: chunk paths already carry the file id in the clear.
- The pool holds the marked ids in memory and is told them on every box call, because the list is the one place that
  says what is marked and a second copy of that on the drives would be one more thing to disagree.
- `keep` adds copies without the balance lease because adding is create-only on a drive that has no copy. It never
  removes one: removing needs the lease, so a file whose mark was cleared keeps its extra copies until the next balance.
- A box asked for more copies than the pool can place says so (`copies`, `status().short`) and never reports success.

## Files list

- The list is the one place that says what a user's Files are: names, folders, each file's key, size and the bin. Apps
  keep their own data under their own keys and never in this list, so a Browser tab or a Player queue is not a File
  and nothing here needs to know about either. The Browser, the Player and the web view all read the same list.
- It has its own key, not the account key, because the server is going to gain a Files-only sign-in: the web view will
  hold the Files key and not the account key, and must be able to read the list and nothing else. Sealing it under the
  account key, or under a key derived from it, would make that impossible without handing over the account key, which
  opens documents, locked spaces and every other app's data. So the Files key is random, lives in
  `keys/files-key.json` under the account key for the devices that hold that, and the record names are clear on a
  sealed store as `files/` names are. A Files-only holder reads a record by id today; enumerating needs the server to
  list the `files-list/` prefix for that sign-in, which the library cannot do for it, since a sealed store's own listing
  needs the account key to tell its sealed names from foreign ones.
- One object per entry, not one list file. Two devices adding at once then never touch the same object, so nothing needs
  a clock to settle and nothing is lost; a list file would be rewritten whole on every change, hit the revision check
  on every concurrent edit, and grow past what a single request carries. The cost is a request per record on a first
  listing; later listings read only the records whose revision changed. Changes to one entry use the same
  read-decide-write-again loop as a file's history, which keeps two different changes to one entry (a rename and a
  trash) both.
- Folders are entries, and an entry names its folder by id, so renaming or moving a folder changes one record. Names are
  not unique: a rule that two siblings may not share a name cannot hold when two devices add at once, so showing both is
  the only outcome that loses nothing. A loop made by two devices moving folders into each other at once is shown at the
  top level, since refusing to read it would hide both folders and every file in them.
- The bin is a time on the entry, as for a file's history, and its 30 days run from `deletedAt` by the reading device's
  clock. Trashing an entry removes no version and no chunk: the list and the bytes are separate records of what the user
  wants and what is stored, and an app that wants the bytes gone calls `purgeFile` with what `purge` or `sweepBin`
  hands back, so a failure removing bytes never leaves a listed file with nothing behind it.
  The record is the only place a file's key is kept, so the box removes the bytes first and the record after: a file
  removed for good is purged before it is trashed, and `tidy` passes `sweepBin` a `before` that purges each expired
  file while its record is still there. A failure then leaves the record, and a later call finishes the job; one
  file's failure does not stop the others.
  Purging reads each record again just before the delete and keeps one restored meanwhile, but the stores offer no
  conditional delete, so a restore landing between that read and the delete is lost. It is left because closing it
  needs a store call that does not exist.
- Earlier Files keys stay in the key file only until the list is under the new key, then the rekeying device drops
  them. Keeping them would let whoever kept an old Files key, a removed device or a page the server served, go on
  writing entries that every account device opens, since nothing records when a write was made. With no global log to
  say whether a write came before or after a revoke, dropping the key is the cut-off. A marker of the lowest accepted
  generation was the other way; it would need every device to read it, and a release that ignores it rekeys it away.
  An older release reads a key file holding one key today, so dropping needs no format change.
- What dropping costs is a record added under the old key in the seconds a rekey runs. The adding device reads the key
  file again after a create-only write and seals its own record again under the new key when one has appeared; that
  closes the gap on a store whose listing shows finished writes, and SPEC.md states the gap that is left on Google
  Drive. A change to an existing record needs no such step: it is written under the revision check, so it either
  lands before the pass reads that record or makes the pass read it again.
- Each device remembers the highest counter it has seen of each record, head and history and the highest key file
  generation, in its `kv`, so the store cannot hand any of them back older (SPEC.md "Files list", "Rollback"). The
  sealed layer's own counters do not cover Files: those paths are clear, so a session holding only the Files key can
  read them, and on a plain drive there is no sealed layer at all. Unlike document counters the floors have no 90-day
  window, since file ids are never used again. A listing that leaves an older entry out lists the rest: failing the
  whole view would let one replayed entry blank someone's Drive. The floors are one value, saved once per listing; at
  10,000 files with a head and a history each it is about 1.5 MB, and one value per id is the step if a phone's
  storage cannot hold that.

### What calls the rekey, and what it does not do

- `Sync.revokeDevices` replaces the account key, and as part of finishing it makes a new Files key under the new account
  key and seals the list under it (`carryFilesKey`, called in the rotation's last step so a crash resumes it). The key
  file is left alone by the rotation's file moves, since it is a clear path.
- A release that predates the Files key rotates the account key and leaves the key file under the retired one, which
  the removed device can open. The next current build that asks for the Files key finds it under a retired key and
  replaces it (`obtainFilesKey`), so the window is the time until one runs, not forever.
- `Sync.rekeyFilesKey` is the same step without a rotation, for an app that wants a new Files key on its own account.

**Step 7, not built: every file's own key.** A rekey seals the list under a new Files key, but the list held each file's
key, so whoever read the list under the old Files key still knows every file key it listed and can open every chunk it can
fetch. Cutting that off means moving each file to a new key, which `SyncFileShares.moveToNewKey` already does for one
file, one chunk at a time, and then recording the new key in the list with `setFileKey`:
`moveToNewKey({ fileId, fileKey, onNewKey: (k) => list.setFileKey(fileId, k) })` for each file entry. What is missing is
the driver that does it for every entry after a revoke, resumes after a crash, and says which files are done; that
is a whole file's bytes uploaded again per file, so it needs its own progress and its own pacing, and it is the next
step. Until it runs, a revoked device that copied the list before the rotation can still open the bytes of any file it
can still fetch; whether it can fetch them depends on the store, since a file's chunks sit at clear paths that the
account key does not guard.

## Sharing files

- A share hands out the file key, never the account key, so whoever it is shared with can read that file and no
  other. The server keeps the key only inside envelopes, sealed on the owner's device, and decides only who may fetch
  the sealed bytes; it cannot read them.
- Revoking cannot take back what a friend already downloaded, or the file key they saw. So revoke has two halves: the
  server stops serving the share at once, and the owner's device moves the file to a new key, so nothing written
  afterwards opens with the old one. Every remaining share is re-sealed before the head switches, so the friends who
  keep access notice nothing.
- A link carries its own link key after `#`, which no browser sends, and the server stores the file key sealed under
  it. On a new file key only that small envelope changes, so a link already sent keeps working. The owner keeps the
  link key on the server under the account key, so any of the owner's devices can re-seal the link or show it again.
- The sharing key pair is derived from the account key rather than stored: every paired device has it with no new
  secret to sync, a rotation replaces it as it replaces everything else, and the retired keys open envelopes sealed
  before.
- A friend's public key comes from the server by email, so on the first share to an email the server could hand over
  a key of its own and read what is then shared; the account server already decides who signs in, so this adds no
  new party to trust. Every later share is held to the key the first one pinned (trust on first use), so a key the
  server swaps in for a person this account already shares with is refused, loudly, with nothing sealed to it. A
  key that really changed, because the friend reset their account, refuses the same way: the device cannot tell
  the two apart, so the user checks with the friend outside Tiamat and the app accepts the new key explicitly,
  passing back the exact key it was shown, so a server that swaps again between the refusal and the accept is not
  pinned. A safety code (below) makes that check a comparison rather than the person's word.
- The pins live in the account folder, one file sealed under the account key, so every paired device holds the
  same pins and the store can neither read nor forge one. A store can still drop the file or hand back an older
  one; each device remembers the highest counter it saw and refuses both, so only a device that never saw the pins
  can be made to treat a person as new again. A collection invite is held to the same pins, since it seals the
  collection's keys to a looked-up key the same way; later grants go to the key in the owner's signed record.
  A file still under a retired key is trusted only as the exact bytes a device last read: the counter alone would
  let a removed device, which still holds that key, rewrite the file at the same counter and have it sealed again
  under the new key. So the device keeps a digest of those bytes beside the counter, and the reseal that heals a
  rotation by a build that knew no pin files is owed in the device's own storage until a try ends without an error. A
  counter an earlier build kept has no digest, and that device goes by the counter until it next reads the file.
- **Safety codes.** Two people compare a code made from the two sharing keys their devices hold. It is Signal's
  safety number shape (https://signal.org/blog/safety-number-updates/): each person gets 30 digits from their own
  key alone, iterated SHA-512, and the code is the two halves sorted, so both devices show the same 60 digits in
  either order. Each half depends on one key only, because a code hashed from both keys at once would let a server
  that chooses both substituted keys look for any pair that collides, a birthday search at half the bits; with
  halves it has to hit the one half the real key makes, a second preimage.
  - Bits: 30 digits are 99.7 bits, and 5200 rounds of SHA-512 per try add about 12.3 more, so one target costs about
    2^112 hashes and a server grinding against all of 2^32 keys at once still about 2^80. Users who compare only
    some groups get less: Dechand et al. measure Signal's format nearer 96 bits against a near match with one group
    wrong (https://arxiv.org/abs/2306.04574), and 40 digits only 2^62, which is why the code is not shorter.
  - No account id or email is in a half, unlike Signal's phone number: a device knows the other person's account id
    from the pin but not its own without `identity`, and a code must come out the same on every device. The key is
    what a share is sealed to, so a server that keeps the real key under another account id reads nothing. The cost
    is the multi-target bound above rather than per-person, which the length covers.
  - 5200 rounds take about 20 ms per half in JavaScript on a laptop; a phone shows a code in well under a second.
  - The checked mark lives on the pin, inside its seal, so a store cannot set it, and names this account's own key
    at the time: after this account rotates, or the person's key is accepted as changed, the code is a different
    one and the mark no longer applies to it. `share-pins` stays at 1 for it, since no release had read or written
    that file before the mark was added; an older build of the same format ignores the field when reading and
    would drop it on its next write, which shows the person as not checked again, never the other way.
- Pinning is per email, the way the user names the person. A server that points an email at another account is
  a change of pin like a new key, since the account id is pinned with the key.
- A re-seal after a revoke goes only to the recipient key the owner's device sealed to when sharing, kept on the
  server under the owner's account key. The server's list of recipients is not trusted to choose who gets a new file
  key: otherwise a server that added a key of its own could take the new key of any file moved after a revoke,
  including one shared only by link. A friend who changed keys since is reported, and the owner shares again.
  The copy names its share and recipient, so the server cannot graft one approval onto another share. What stays
  with the server is which shares exist: one that brings back a revoked share's row whole could have it re-sealed,
  since the owner's devices keep no list of revoked shares.
- Moving to a new key reads the old version one chunk at a time and writes the new one in the same chunk size, so a
  revoke works on a file of any size without holding it in memory.
- Envelopes are HPKE base mode, not authenticated by the owner's key: the server already says who made a share,
  because it signed the owner in, and an owner key that changes on every rotation would make old shares fail.
- The head is sealed under the file key with its key id in the clear, so a reader knows from the first bytes whether
  the file moved to a new key, and carries a counter so a reader that remembers it can catch an older head.
- Share links are off on the server until the terms say how a link is taken down and what happens to an account
  that shares infringing files, since a link reaches people who never signed in.

## Shared collections, the client

- The account pins each collection's owner key and the generation it last took, not the record itself. Only the owner
  key signs records, so a record that checks against the pinned key and is at or above the floor follows the one
  before by construction; keeping the whole record would add storage for no check the owner key does not already make.
- The owner's own grant for a new record is stored before the record and named by it, because it is the only copy of
  the keys that record makes. The guests' grants follow the record; one that fails to upload leaves that guest without
  keys until the owner's next change.
- The pins live in one file in the account folder, sealed under the account key like the sharing key pins, so a
  second device or a restart holds to the key the first device took: the server gets one first sight per account,
  not one per device or per run. An app's own pin store is still read so pins made before carry over, and is no
  longer needed, so there is no in-memory default that would quietly forget.
- The owner pins its own owner key at create, before the store is asked anything, and takes an owner grant only for
  a collection it pinned. A grant is HPKE base mode, so anyone can seal one to the sharing key, and an owner grant
  carries its own owner key; without the pin, nothing would tie the owner's keys to the device that made them.
  The cost is that an owner collection made by a release that kept no pins, on a device whose app kept none either,
  no longer opens as owner.
- Nobody is taken off a collection on the account server's word. A declined or left status comes only from the
  server, and dropping on it would turn a lie into a signed record and new keys, which a later honest answer cannot
  undo. So such an account stays listed, and the app shows the status and offers to take it off. Someone who really
  left can still read what is written until then, through a server that serves them, which they could already do
  with the keys they held.
- An owner's device remembers the entries it took and adds them to `kept` at a write-key change, beside what the
  store lists then, so a store that holds an entry back during that listing does not make every reader refuse it for
  good. The list is per device, in its own storage: it is only a fallback for a listing, and sharing it would mean a
  write to the account folder on every read.
- A write-key change lists every entry it can read in `kept`. An entry an editor stores between that listing and the
  new record is taken by the store but is not in `kept`, so readers leave it out after the change and its editor is
  not told. Closing that needs the store to refuse writes while a key change is under way; it is left for later.

## Web allow

- **The code is the trust.** The page's public key and the MAC secret travel by camera, so a hostile account server
  can neither swap the key nor make a grant the page accepts: it can seal a key of its own to the public key but has
  no secret for the tag. Everything the server could choose, the request id aside, is under the MAC or bound into the
  seal.
- **The secret is not in HPKE.** HPKE's PSK mode wants 32 bytes and the code carries 16, as in pairing, so the secret
  keys a MAC and the seal is base mode.
- **The phone brings the account.** The page names no account, so nothing it sends can reach anyone's phone and there is
  nothing to enumerate. The account id is in the grant, under the MAC and bound into the seal, so the page believes it
  only from a phone that scanned the code: the server cannot make a tag, so it cannot name an account to the page.
  Either binding alone refuses a changed id, and the tests break each in turn. The page reports the account because
  anyone who scans first, a bystander with a phone, makes a valid grant for their own account.
- **Not-claimed is not a wrong scan.** The block counts scans a person might be misusing: a code that is no web allow
  code, or one for a request other than a valid pending id. A phone with no valid pending id has not been scanned
  wrongly; it has not claimed yet, or holds an id in a form this library never makes. Counting those would let the app's own state lock a phone out, so they are their own
  refusal.
- **One id form, exported.** The id is 32 lowercase hex digits and is checked, not normalised, because the same text
  is what the MAC and the seal bind; a lenient phone would bind a different string from the page's.
- **The read secret is not in the code.** The page keeps `r` and tells the server only its hash, so the one who may ask
  for a grant is the page, not whoever saw the screen; `r` is not `s`, so the hash helps nobody forge a tag. The
  library only makes `r`; the server compares it.
- **"Scanned" is the server's word.** It is a poll state and carries no key, so the page treats it as text; keepwell
  has no part in it.
- **A bad grant does not end the wait.** The same reason as pairing: the server can always post a forgery beside the
  real grant, and ending on the first would make that a way to stop every sign-in.
- **The page's clock closes the request.** A timer started with the request drops the key and secret even when a call
  to the server never returns, so the 2 minutes do not depend on the transport behaving.
- **Refusals are results, not errors.** A phone refusing a scan is an ordinary outcome the app shows in words, and
  the app needs the reason and the block's end, which `SyncError`'s codes do not carry.
- **Not in this module**: the transport (the caller passes `fetchGrant` and posts the grant itself), claiming the request
  at the server, push to the phone, and reporting a bad grant to the server so the phone counts it.

## What the servers can see

Tiamat Drive seals names and bodies, which is less than hiding everything: the server still sees the shape of the
account and when it moves. This is the whole list, checked against what keepwell sends. Nothing here is a plan to
hide more; a change that does belongs in its own note.

**On a user's own drive** (Dropbox, Google Drive, OneDrive) keepwell writes plain files, so the provider sees every
name and body, the app folder, the roster and the pairing files. The folder is the user's own; "Plain files" above is
the reason.

**Tiamat Drive's store** (`/v1/store`, and the watch socket):

- **Names.** Sealed, and the same path always gives the same name, so one document has one stable name for the life
  of the key. The server cannot read the path, but it sees every change to that name and how often. A name shows its
  path's length to within 32 bytes. The app folder is inside the sealed path, so no name says which app wrote it.
- **Which app wrote each object.** The server does. A sign-in is made for one app's client id, and the store keeps
  that id on each object it writes, so it can total what each app of an account stores, and shows those totals on the
  account page and to the operator. Sealing the path hides the app from the name, not from the token.
- **Shape.** Object count, each object's size (the body, plus 37 bytes for the counter, nonce and tag), the writer's
  edit time, the revision, and the account's total. A stream chunk is the one kind written through the batch call, so
  a batch tells the server that chunks were written. Reads, writes, deletes and listings arrive with their time and the
  caller's address, and an open watch socket says a device is online.
- **Files that stay in the clear.** The account file `keys/account.json` (key id, vault id, the PIN's work factors and
  salt, retired key ids and when it last changed), the recovery file's ciphertext, `keys/retired/<keyId>.json` and
  `keys/handover/<keyId>/<device>.json` (that a rotation happened, and to which device ids), the pairing request and
  grant, and the Files folders `files/<fileId>/` and `files-list/<id>` (file ids, how many chunks each has, their
  sizes and times, the id of the key a head names, and whether a file is marked important, which is the first byte of
  its `files-list/` record; each file's name and content stay sealed), and `keys/files-key.json`, which shows the
  account key id, the Files key id and its generation, the number of times the Files key was replaced.
- **Pairing.** A request in the clear holds the new device's public key, its creation time and, unless the app asks
  for it sealed (`requestPairing` with `sealName`), the device's name. A sealed name opens only with the pairing
  code, which never goes through the folder. In an account with a membership the grant also carries the founder's
  whole record in the clear: its device name, device id, signing key, role and times, the id of the device that
  approved, and the ids of the members it lists. `sealName` does not hide it, and the file stays until the new device
  takes the grant.
- **Device names elsewhere.** The roster entry `devices/<id>.json` is sealed, so the store reads no name there. A
  locked account is the exception: the store's copy of the membership is clear by design, so it shows the store each
  member's device id and name, role and signing key, who admitted whom and when, and every removal.

**The account server, apart from the store:**

- **Sign-in and device labels.** The email, sessions, each sign-in's address and a label made from the browser's
  identity, purchases and entitlements. A Linked devices account sends `deviceName` to `/v1/linked/new` and `/join` in
  the clear, and the server keeps it as the device's label, lists it with the account's devices and puts it in sign-in
  notices; with no name it makes one from the browser's identity.
- **Sharing.** For a share with a person: who shares with whom (by email), the file id, the times, the share's
  sealed envelope, when it was received and the recipient's public key. For a link: the share id, the sealed
  envelope, how many times it was opened and its end time; never the key after `#`. Looking a person up by email
  tells the server who asked about whom.
- **Trusted accounts and direct sends.** Which two accounts wrote to one exchange and when, the sender and
  destination entries as sealed parts with a hash of each token, and for a send, its sender, file id, end time, the
  recipient entry it was delivered through, and when it was taken or let go.
- **Shared collections.** The owner, the members and their emails and roles, the record history, sizes and times.
- **Recovery copy.** The kind of lock, the hint the app stored beside it, when it was stored and when it was
  downloaded; the box is sealed.
- **Reports.** A report of a share or send sends the reason and up to 500 characters the user typed, signed in as the
  recipient for an inbox share.
- **Relay.** A room's name, the account that owns it, when its computer and devices connect, and how many bytes
  pass. The messages are sealed to the home computer's key.
- **Web allow and events.** A request's id and timing; and which topics of an account change, as counters, with no
  content.

What the servers cannot see is the content of any document, stream chunk or file; any document's name or app folder
as text; the roster's names and device keys on a store that is not locked, except the founder's in a pairing grant; the account key, the vault key and the
PIN; and a link share's key. Each server can still withhold, delete or hand back an older copy, which a device that
has read the newer one refuses.

## Versions

- Each side says what it reads; nobody negotiates. A statement is a list of format names with the range read, so a
  writer can decide for itself whether the reader in front of it will understand, and a release that adds a format
  needs no round trip to find out who has it.
- Reading comes a release before writing. A build that only learns to read a format changes nothing for anyone, so it
  can ship at once; the writer that follows waits for the roster to say every device reads it.
- "Newer" is told apart from "damaged" by the version number alone, before any key is used. That number is not
  authenticated, so a store can make a device say "update this app" when the truth is "this is damaged". Both stop
  the device and neither is acted on, so the cost is a wrong sentence, against never telling a user who really is
  behind why nothing opens.
- A device's statement is under its own MAC, outside the ones the entry already had. Putting it under the entry's
  MAC would make every older reader, and the Swift and Kotlin ports, see every new entry as unconfirmed.
- Signed member, area and policy records in a later format are skipped, not fatal. They are added one at a time by
  one member, and a single record nobody else can read should not stop every older device in the account. A
  change everyone must follow raises the account file's format instead, which does stop them, on purpose.
- The home computer's version notice is unsealed because it has to be: a computer cannot seal to a channel version
  it does not know. So a device never acts on one beyond wording an error. It does not fall back to an earlier
  channel version, which would let anyone on the path strip forward secrecy, and it believes the notice only when
  no route and no partner gave a sealed answer.
- An unknown request is `update-needed` rather than a generic refusal, so a newer device paired with an older home
  computer can say which of the two to update.
- Releases before 0.8 cannot be taught any of this. The test that runs every published version against the tree
  holds their failures to a written table, so a change that breaks an old version in a new way fails the build
  instead of reaching a user; from 0.8 on the only failure that table may hold is `update-needed`.

## Checks against a real network

`npm test` runs against fakes of every drive and of the account server, so it cannot see a network that misbehaves
or a server that changed. Three scripts outside it cover that, each exiting 2 when it could not run so a schedule never
reads "did not run" as a pass: `check:home` (by hand, a home computer on a real network), `check:faults` and
`check:live`, the last two in the `Live checks` workflow, weekly and on demand.

- **Faults.** The fake account server answers on a real socket behind Toxiproxy. For each fault (an answer held up past
  the request's limit, a silent connection, a reset, an answer cut after 1000 bytes, a trickle) every call of the
  Tiamat provider must settle within its limit plus four seconds, and after the fault is lifted must work again. A
  fault that disturbs no call fails the run, since then the proxy did nothing. The watch socket is not covered: the
  fake speaks WebSocket only in memory.
- **Smoke.** One object, named `keepwell-smoke-<time>-<random>`, is written, read, listed, watched, updated and deleted
  in a test account on the real server. It never touches another object, and removes only its own earlier leftovers
  older than a day. It runs with a refresh token kept as a secret, never a password: the account server's OAuth
  provider keeps a refresh token's predecessor valid, so the same stored token works on every run, and the 90-day
  idle limit is renewed by the weekly run. `-- --sign-in` makes the token once. The checks are in a module the unit
  tests run against the fake server, with a store that loses a write as the negative control.

## Fuzzing

Every decoder that reads bytes a store, a peer or a person hands it has a coverage-guided fuzz target in
`test/fuzz/targets`, run with Jazzer.js by `npm run fuzz` and weekly by the `Fuzz` workflow. The rule each target
checks is the one every reader here keeps: an input is read, or refused with a `SyncError`; any other throw, a hang
past ten seconds, or a property the target names (a changed sealed body that opens, a direct-connection frame count
that drifts, a nearby object served without the link's access value) is a finding.

- **What is covered.** Sealed names and bodies, and the sealed store over a raw store the fuzzer fills; the home
  channel from both ends (raw bytes to the computer, answers to the device) and every request a paired device can
  seal; home invites, relay tickets, a partner's shared state and version statements; direct-connection frames; the
  nearby route from both ends; LAN announcements; handoff records; and the account files, pairing requests, grants
  and codes a device reads from its store.
- **Past the seal.** A fuzzer cannot forge a MAC, so random bytes stop at the first check. Targets that matter after
  it seal the fuzzer's bytes with real keys first (a paired device's request body, a name's padded plaintext), or
  change a real file a few bytes at a time or field by field, so the code behind the check is reached too.
- **Seeds.** Each target makes its own seeds from `test/vectors` and from messages it seals itself. Keys are random,
  so a seed that names a key or a request id uses one the fuzzing process shares: the runner keeps the home state in
  one file for every process, and other targets lay the fuzzer's fields over this process's real files.
- **Findings.** A finding's input, once fixed, goes in `test/fuzz/regressions/<target>`. `npm test` replays every seed
  and saved finding of every target through the same check, in a few seconds, so a fixed finding stays fixed without
  fuzzing on every pull request.
- **Not covered.** The relay's socket framing is a connection id in front of `handle`, which the home targets cover;
  bonjour-service's DNS parsing is the package's own, and only what keepwell makes of a sighting is fuzzed. The
  account server's parsers are fuzzed in that repository.

## Publishing a release

`.github/workflows/publish-release.yml` publishes in two jobs so that nothing which runs repository or dependency code
can mint the npm publish token.

- **Build** has `contents: read` and no other permission. It installs with `--ignore-scripts`, runs the gate and packs
  once. The tarball and its sha256 leave the job as an artifact and a job output.
- **Publish** has `id-token: write` and runs in the `npm-release` environment, where a person approves it. It checks out
  nothing and installs nothing from the lockfile: it downloads the tarball, compares its sha256 with the build job's
  output, reads the name and version from the tarball, and runs `npm publish <tarball>`. A tarball swapped between the
  jobs fails the hash check.
- No npm token is read anywhere. `setup-node` is given no `registry-url`, because the `_authToken` line it would write
  stops npm from trying OIDC. The trusted publisher entry on npm names the workflow file and the `npm-release`
  environment, not a job, so splitting the jobs did not change it.
- npm refuses provenance from a private repository (E422), so `--provenance` is passed only when the repository is
  public. In a rehearsal (`dry_run`), the publish job runs `npm publish --dry-run`: it exercises the download, the hash
  check and npm's own checks, but not the sign-in to npm.

## The PIN screen

The screen lives in keepwell, behind its own subpath, so Browser, Player, phonux-app and the web Drive show one
screen and the PIN rules (twice, six digits unless the app asks for 4 to 12, a mismatch keeps the first entry) are written once. The model
(`pinEntry`) holds no DOM, so it is tested in Node; the screen (`pinScreen`) touches `document` only when called, which
keeps the main entry importable where there is none. The first PIN stays as numbers until `take`, so a state
snapshot handed to a screen or a log never holds it.

The PIN field is the one place the screen holds the digits as text, because a password manager reads the field and nothing
else; it is kept in step with the entry, and `destroy` empties it. The field is read-only, not disabled, from the match
on: a manager skips a disabled field, and the form is submitted once, at the match, with the PIN still in it. The screen
only ever sets a new PIN, so the field is always `new-password`; the earlier "save in password manager" switch gave the
manager nothing to see and its boolean was never acted on by the package, so it went rather than stay a promise. No
keepwell caller knows the account on its own, so the hidden username field is drawn only when the app passes `account`.

The form's method is `dialog`. A form with no method submits by GET to the page's own address, so a script's
`form.submit()`, which raises no submit event for the screen to stop, would put the PIN and the account in the address
bar; `post` with some action would send it to a server or leave the page. Outside a `<dialog>` the `dialog` method
makes every submit a no-op by the HTML standard, with no request and no navigation, and a manager still sees the submit
event that `requestSubmit` raises (a browser without `requestSubmit` gets the event dispatched by hand). Safari before
15.4 and Firefox before 98 do not know the method and fall back to GET, so the screen also gives its form an own
`submit` that raises the same stoppable submit event; a script's `form.submit()` then goes nowhere there as well. What
stays open is a call through `HTMLFormElement.prototype.submit` itself, which page code written to bypass the screen
makes, and a browser extension's `form.submit()`: a content script runs in a world of its own that sees the page's
elements but not the `submit` the screen put on this one, so in those two older browsers it reaches the browser's own
submit, which sends the PIN and the account by GET. Where `dialog` forms are known, nothing is sent whoever calls. The field has no `pattern`: the form does not validate, so it would only mark the field invalid while a correct
PIN is typed; the screen counts digits itself.

`box.setup` locks the copy after the account key exists, so a lock that fails is returned beside the recovery code and
never thrown: throwing would lose the only copy of a code the user has not seen yet. The screen applies the same rule
to an app's `onDone`: a failure sends the user back to the first PIN rather than leaving a finished-looking screen.
