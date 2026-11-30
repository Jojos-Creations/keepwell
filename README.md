# keepwell

Keep an app's documents, text or bytes, in the user's own Dropbox, Google Drive or OneDrive, in a
shared SharePoint library, or in Tiamat Drive, sealed so the server cannot read them. On a drive each document is
one plain file, so the folder is also a backup the user can read, and a new device gets everything back by signing
in. On a drive there is no server of ours: sign-in is OAuth with PKCE, straight from the app.

Install it with `npm install @jojos-creations/keepwell`. The plain npm name `keepwell` belongs to an unrelated package.

```ts
import { createSync, dropbox } from '@jojos-creations/keepwell';

const sync = createSync({ provider: dropbox({ clientId: DROPBOX_APP_KEY }), kv, redirectUri, readme: 'Do not delete.' });
location.assign(await sync.signInUrl());          // later, on the redirect: await sync.finishSignIn(location.href)
await sync.push({ name: 'workspace.json', text }); // a newer edit from another device comes back instead; the loser is kept as a copy
for (const doc of await sync.pull()) apply(doc);         // doc.deleted when another device removed it
await sync.remove('old.json');                     // gone on every device
```

- `kv` is any string store on the device, such as IndexedDB. keepwell keeps its tokens and last-seen revisions there,
  and also document names, the founder's record with its device name, pinned keys and counters, and with a session the
  unsent and held documents themselves, unsealed. Store it where you would store the user's documents.
- `dropbox({ clientId })` uses the app's Dropbox App Folder, which the user sees under Apps. Register the Dropbox app
  with App Folder access, the `files.content.read`, `files.content.write` and `files.metadata.read` permissions, and
  your redirect URIs. Name it so the folder says not to delete it.
- `googleDrive({ clientId, clientSecret })` uses Drive's appDataFolder, hidden from the user. Register an OAuth web
  client with the `drive.appdata` scope. Google requires its client secret even from public clients; it is not
  confidential.
- `onedrive({ clientId })` uses the user's OneDrive app folder (`Apps/<app name>`), personal or work. Register an
  Entra app as a single-page app with your redirect URIs and the delegated `Files.ReadWrite.AppFolder` and
  `offline_access` permissions.
- `onedrive({ clientId, library: { driveId, path } })` uses a folder in a SharePoint document library that several
  people share, such as a store's, with the delegated `Sites.Selected` permission: a tenant admin then grants the app
  write access to that one site (Graph's `POST /sites/{site-id}/permissions`), and each person's own access to the site
  still applies. Before its first write it checks that the tenant allows `%` in file names and that the folder's path
  is short enough, and says what to change if not. A shared library needs no account key: Microsoft 365 access is the
  boundary.
- `tiamat({ clientId, folder })` keeps the account in Tiamat Drive, signed in with the user's Tiamat account.
  Every name and body is sealed with the account key on the device, so the server cannot read them. It still sees
  how many files there are, their sizes, when they change, and which app wrote each one; DESIGN.md "What the servers
  can see" lists the rest. Pass a
  `keyStore`; nothing syncs until the device has set up, recovered or paired the account key, and a full store
  rejects with `quota`. A store that hands back an older copy of a file than this device has already seen rejects
  with `rolled-back`, and nothing from it reaches the app; tell the user it is the server's doing. Files (the Files
  list, a file's head and history, the Files key) are held to the same on every store: a listing leaves an older
  entry out and counts it in `rolledBack`, which the app shows as a notice above the list, such as "1 item is not shown
  because the server sent an older copy of it.", with a Try again that lists again.
  Call `signOut()` (or the session's `signOut()`) only when the user chooses to sign out of this device, never to
  answer a `signed-out` error. It deletes the account key and this device's own keys from the `keyStore`, so the next
  sign-in on this device pairs again or recovers with the recovery code; say so before the user confirms. An app can
  instead pass `signOut({ keepKeys: true })`, which keeps those keys so signing back in to the same account on this
  device needs no code and no pairing, and the device returns as the same listed device with its role (it keeps its
  id, what it pinned and retired, and its biometric unlock; the vault is locked again). Offer it only for a personal
  device, since anyone who can use the device's key store can then sign back in; a shared computer should use the
  default. A later `signOut()` with no options, also while signed out (a session remembers where the kept keys are),
  deletes them, so an app can offer "forget this device" at any time. Kept keys belong to one account: signed in to a
  different account of the same provider, the device reads `unset` or `unpaired` as a new device would, and setting
  up, pairing or recovering there, or moving an account onto that provider, first forgets the kept keys, so warn the
  user before that step; until then removing a document there rejects with `not-paired`. The default deletes
  an unfinished setup's keys (a keep leaves them, and `setUpAccountKey` finishes the setup), and either way it forgets
  the membership the device remembered and everything it remembers in order to refuse an older copy: the
  counters behind `rolled-back`, the Files floors, the counters of the pinned sharing keys and shared collection pins
  (the pins stay in the account's folder, but the device no longer notices a store that drops or rolls them back), and
  the entries it took in the shared collections the account owns. The server decides when a refresh is refused, so an
  app that signs out on `signed-out` lets it wipe that memory and then serve older copies as new. Answer `signed-out`
  by signing in again (`signInUrl` and `finishSignIn`), which keeps it.
  It also keeps files of any size (`uploadFileVersion`), which `fileShares` shares with another account or by link.
  With no Tiamat account, `linkedDevices(sync).start()` makes one with no email and signs this device in, and
  `code()` gives a ten-minute code another device passes to `join(code)` (Linked devices). The account key is then
  paired as on any Tiamat account.
- `tiamatEvents({ token, onChange })` tells the app the moment the Tiamat account's entitlements, purchases, sign-ins
  or credits change, and polls for the same while it cannot hold a connection, so the app keeps no timer of its own.
- `home({ folder, deviceName })` keeps the account on the user's own always-on computer, such as a desktop that holds
  their music. That computer runs `createHomeHost` over a folder (`folderFiles` from `@jojos-creations/keepwell/node`),
  listens on the home network with `serveHomeOnLan`, and, for devices away from home, keeps `connectHomeRelay` open to
  the Tiamat relay with the computer's Tiamat sign-in. A device pairs with a one-time invite from that computer
  through `sync.signInWithCode(invite)`, not OAuth; show the invite as a QR code. Every request and answer is sealed
  end to end, so neither the home network nor the relay can read them, and the relay admits only devices holding a
  ticket the home computer signed. `readRange` reads part of a file, for
  streaming a track. The listener reads only the first bytes of a request before checking that it names a paired
  device, and caps connections, held bytes and time; `limits` changes them, and `limits.acceptFrom` refuses
  addresses, such as anything outside the home network, before a byte is read.
  Away from home a device can also reach the computer directly over WebRTC (`home({ direct, mailbox })`), the offer
  carried by a mailbox in the user's own drive (`syncMailbox`) or the relay; the computer takes them with
  `host.acceptDirect(homeDirectAcceptor({ RTCPeerConnection, handle }))` and serves the mailbox with
  `serveHomeMailbox`. Addresses are found with Cloudflare's STUN server; a pairing made with `invite({ private: true })`
  asks `allowRelay` before it uses the relay.
  A second always-on computer can hold the same files, so either one can be off: it opens a partner invite
  (`host.invite({ urls, partner: true })`) with `host.joinPartner(invite)` and keeps `host.mirror()` running, and a
  device paired with either reaches both.
- `pool({ drives, copies })` spreads one account over several drives as one space, such as a free Google Drive,
  Dropbox and Tiamat Drive together. Each drive brings its own sign-in (`token: () => driveSync.accessToken()`) and a
  `limitBytes` the pool may use; the first drive is the home drive, where small files go first. Each new file goes to
  the drive with the most room left, with `copies` copies on different drives (or by size: `copies: { smallCopies: 3,
  largeCopies: 1, largeFromBytes: 100_000_000 }`), and every file is sealed as on the
  Tiamat Drive, so the sync needs a `keyStore`; sign the pool's own sync in with `signInWithCode('')`. `status()`
  gives one bar per drive and for the whole pool with no network call, and `balance({ device })` moves files off a
  drive that is over its limit or marked `removing`, adds or trims copies, and with `spread: true` evens the drives
  out. Moving an existing account into a pool is `moveAccount(from, poolSync)`. Drives report their own free space
  through `provider.space`, where the sign-in allows (Dropbox needs `account_info.read`).
  `pool.saveSettings(await sync.accountKey(), settings)` keeps the pool's drives, limits and copies sealed on every
  drive, so another device signed in to any one of them reads them with `readPoolSettings` and builds the same pool
  with `poolFromSettings`; a drive it has not signed in to yet shows as offline. `autoBalance(pool, { device,
  everyMs })` balances on a timer. After a move, `removeOldCopy(from, to)` empties the old storage, keeping the move's
  notes so devices still there learn where the account went.
- `memorySyncProvider()` models an account in memory for tests.

### The box: save and open

For files a person thinks of by name, `box` is two calls over any of the above:

```ts
import { box } from '@jojos-creations/keepwell';

const files = box(sync);                           // `sync` is signed in and holds the account key
await files.save('trip.jpg', photo);               // a Blob, a Uint8Array or a string
const bytes = await files.open('trip.jpg');        // Uint8Array
const text = await files.open('notes.txt', { as: 'text' });   // or 'blob' or 'stream'

await files.save('passport.pdf', pdf, { important: true });   // more copies, where there is more than one storage
await files.save('photos/2026/trip.jpg', photo);              // a "/" makes folders
for (const f of await files.list()) show(f.name, f.size, f.important, f.copies);
await files.remove('old.txt');                     // the 30 day bin; { forever: true } removes the bytes too
```

- A box file is a File in the Files list, sealed under its own key like any other, so Drive and every app that lists
  Files show it. Saving stores the bytes before it lists the name.
- A name is the path to it. Two devices saving one new name at once keep both: the newer edit has the name and the
  other is renamed `name (other device xxxx)`.
- `important` keeps `importantCopies` copies (3 unless `pool({ importantCopies })` says otherwise) when the account lives
  in a pool; pass the pool, `box(sync, { pool })`, and `list` shows `copies: { have, wanted }` and `status()` counts
  the important files still short of copies, which means the user should add a storage. With one storage the flag
  adds nothing and the box says so. Saving never removes a copy; `pool.balance` trims what is no longer wanted.
- Errors are the usual `SyncError` codes: `not-stored` for a name that is not there, `invalid-name`, `quota`,
  `unreadable` for a chunk the store damaged, `update-needed`.

### The recovery PIN screen

```ts
import { pinScreen } from '@jojos-creations/keepwell/pin-screen';

const screen = pinScreen(document.getElementById('app')!, {
  onDone: ({ pin }) => lockTheCopy(pin),
  onSkip: () => showTheRecoveryCode(),
  account: 'ada@example.org', // the account the PIN belongs to, so a password manager can tie them together
});
```

The user types the PIN twice: the outer ring closes on the first, the inner ring on the repeat. Six digits by default
(`length` takes 4 to 12). A PIN that is easy to guess (000000, 123456, a run of digits, a block typed twice) is refused
with a line saying so, and "Start over" in the repeat goes back to the first PIN. The PIN is typed in a real password
field (numeric keyboard, `autocomplete="new-password"`) inside a form, and the pad writes into the same field, so a
password manager can fill and save it, and paste and dictation work; the platform's keyboard and autofill can then see
the PIN. Anything but digits is left out, with a line saying so. There is no "save in password manager" switch: the
manager makes its own offer when the repeat is submitted, and `account` gives it the account to save the PIN under.
`labels` and `lang` translate the screen. `pinEntry()` is the same entry with no screen. SPEC.md "The PIN screen" has the rules.

`box(sync).setup()` then sets the account up in one call:

```ts
const { recoveryCode, recoveryCopy, recoveryCopyError } = await box(sync).setup({ deviceName: 'Mac', pin, vault });
```

It makes the account key and the recovery code, and locks the recovery copy kept by the account server with the PIN.
Without `pin` it only sets the account up. If the vault cannot be reached the account is still set up and
`recoveryCopyError` says why, so show the code either way. Only the Tiamat account server keeps a recovery copy: on any
other storage `sync.recoveryCopy` is undefined, the PIN is not used, and `recoveryCopyError` is a `not-stored` error
that says so. Check `sync.recoveryCopy !== undefined` before showing the PIN screen, so the user is not asked for a PIN
that would do nothing.

The `vault` is a `SyncPinVault`: a PIN vault that keeps the copy's key behind the PIN and stops answering after a few
wrong tries. keepwell does not ship one. The app supplies a client for a PIN vault service (the interface follows
Juicebox's, over several independently run realms) and feeds it the realm tokens from
`sync.recoveryCopy.pinTokens()`. While the account server has no realms configured, `pinTokens()` rejects with `http`
503 and the PIN lock cannot be used yet. Only a Tiamat Drive account has a recovery copy, so show the PIN screen only
when `sync.recoveryCopy !== undefined`. The recovery PIN is not the vault PIN of locked spaces (`setVaultPin`): it
opens the recovery copy, not a space.

### A session

Most apps want the timing around those calls too. `createSyncSession` holds it, without touching the DOM:

```ts
const session = createSyncSession({
  kv,
  providers: { dropbox: () => dropbox({ clientId, folder: 'player' }) },
  sync: { redirectUri, readme: 'Do not delete.' },
  host: { localDocs: async () => myDocs(), apply: async (doc) => applyOrDelete(doc) },
});
await session.start();                              // before the app reads its documents
location.assign(await session.signInUrl('dropbox')); // later: await session.finishSignIn(location.href)
session.changed({ name: 'workspace.json', text });  // pushed after a quiet 1.5 s
addEventListener('visibilitychange', () => session.setForeground(document.visibilityState === 'visible'));
```

- A change is saved on the device at once and pushed after a quiet moment. It stays in `get().unsent` until a push
  succeeds, so a restart, `stop()` or an outage loses nothing; `await session.changed(...)` resolves once it is saved.
  Every pull pushes waiting changes first. A change the provider refuses (too large, say) stays waiting and is
  reported in `error`, without holding up other changes or pulls. Pulls run every minute and whenever the app calls
  `pullNow`. If `apply` throws, the documents it did not take come back on the next pull.
- `start` waits up to 4 s for the first pull, so an offline device still opens.
- `setForeground(true)` pulls at once, then again whenever the folder changes, so another device's change shows within
  seconds. Dropbox signals changes by long-poll and Tiamat Drive over a WebSocket; Google Drive and OneDrive are
  polled every 15 s (`foregroundPullEveryMs`) instead. Behind, only the minute's pull runs. `host.pulled` runs after each pull, which
  is where an app re-reads its handoff states, and `session.sync()` is the `Sync` to make them with.
- `applyLive: false` holds changes pulled after startup in `get().incoming` until `applyIncoming()`, for an app whose
  running state would save over them. Held changes survive a restart and are applied by the next `start`.
- Joining an account keeps both sides: this device's `localDocs` are pushed first, so a document that differs from
  the account's is settled as a conflict, with the loser kept as a copy, and then everything is pulled.
- Moving to another storage: `moveUrl('google-drive')` opens that storage's sign-in like `signInUrl` (or
  `moveWithCode` for a home computer's invite), and `finishSignIn` then copies the whole account across (every app's
  documents, deletes and streams, and the account key) and syncs there, signed out of the old one. `get().moving` shows
  progress. The old storage keeps its copy and a note, so other devices still there report the `moved` error with
  `get().movedTo` naming the new storage; once they sign in there, anything they changed meanwhile goes too. Below the
  session, `moveAccount(from, to, { leave: true })` does the copy between two signed-in `Sync`s and signs `from` out
  without deleting the keys `to` shares; do not call `from.signOut()` after a move.
- `exclude(names)` keeps some documents on this device only; `removed` on such a name deletes nothing remotely. `get()` also reports `status`, `lastSyncedAt` and the
  last `error` code, and `subscribe` tells the app when any of it changes.

### Who signed in

keepwell signs a person in to their storage. With `identity: true` on `googleDrive`, `onedrive`, `dropbox` or
`tiamat` it also asks the provider who that person is, so the app's own server can know its user without a second
sign-in.

```ts
const sync = createSync({ provider: googleDrive({ clientId, clientSecret, identity: true }), kv, redirectUri });
location.assign(await sync.signInUrl({ nonce })); // a nonce from your server, or leave it out for a random one
// after finishSignIn:
const who = await sync.identity(); // { provider, idToken, subject, email, emailVerified, name, claims } or null
```

```ts
// On your server:
import { verifyIdToken } from '@jojos-creations/keepwell/node';
const who = await verifyIdToken(idToken, { provider: 'google', clientId, nonce });
```

- `identity: true` adds the `openid email profile` scopes, so register them with the OAuth client (Google), add the
  delegated `openid`, `email` and `profile` permissions (Entra), or tick the three under OpenID Scopes in the App
  Console (Dropbox). People already signed in are asked again only when they next sign in; until then `identity()`
  resolves null.
- On Dropbox a sign-in that names any scope gets only the ones it names, so with `identity` keepwell names the three
  file permissions too. Add `accountInfo: true` when the Dropbox app has `account_info.read`, or free space stops
  being read. Dropbox calls its OpenID support a developer preview and does not say whether it returns the nonce:
  the device keeps a Dropbox ID token that carries none, and a server that gives `verifyIdToken` a nonce refuses
  such a token, so check a Dropbox token without one if that is what Dropbox sends. Checked without a nonce, a token
  proves who signed in to your Dropbox app but not that it answers the sign-in your server started, so an older
  token of the same app passes until it expires. Dropbox states a first and last name, which `name` joins.
- On `tiamat` it adds `openid email`. `subject` is the Tiamat account's id, `email` is null for an account with no
  email, and there is no name. The account server must be set up to state identity; one that is not refuses the
  sign-in with `invalid_scope`, which reaches the app as `sign-in-failed`; through `linkedDevices` the same refusal
  is `http` with status 400. On your server pass
  `provider: 'tiamat'`, and `origin` as well if you gave `tiamat` one.
- `sync.identity()` (and `session.identity()`) resolves the latest ID token the provider gave and what it says. The
  device does not check the token's signature. Send `idToken` to your server and trust only what `verifyIdToken`
  resolves there: it checks the signature against the provider's published keys, that the token was issued to your
  `clientId`, its issuer, that it has not expired, and the nonce when you give one. It rejects with an `unauthorized`
  `SyncError` otherwise.
- An ID token lasts about an hour. keepwell keeps the newest one the provider returns when it refreshes the sign-in,
  and only the token from the sign-in itself carries the nonce. So check the first token with the nonce, then keep
  your own server session, or check later tokens without one.
- Key a user by `subject`. Google's, Dropbox's and Tiamat's are the same for a person in every app. Microsoft's differs from app to app;
  `claims.oid` with `claims.tid` is the same across apps. A Microsoft `email` is not checked by Microsoft, so
  `emailVerified` is always false for it. For Microsoft, `tenant` limits whose accounts the server accepts: a tenant
  id, `organizations`, `consumers`, or `common` (the default).

### Streams

For a log that every device adds to, such as history or an Automerge document's changes, a stream keeps each device's
changes in its own files, so nothing conflicts:

```ts
await sync.appendChunks('history', [bytes]);              // one commit, however many chunks
const chunks = await sync.listChunks('history');          // every device's, snapshots included
const contents = await sync.readChunks(chunks);
await sync.writeSnapshot('history', merged, chunks);      // then deletes exactly those chunks
```

`await sync.listStreams()` and `await sync.documents()` name everything the folder holds, from every device.

A reader merges every chunk and snapshot it finds and must accept the same change twice, since two devices can
snapshot at once. Pass `{ key }` (32 random bytes) to every call of a stream to encrypt it.

### Automerge documents

For app state that several devices edit at once, keep it in Automerge documents and give the `Repo` keepwell's
storage adapter. Each device writes only its own chunks and Automerge merges them, so concurrent edits all survive
and no clock decides anything:

```ts
import { Repo } from '@automerge/automerge-repo';
import { IndexedDBStorageAdapter } from '@automerge/automerge-repo-storage-indexeddb';
import * as Automerge from '@automerge/automerge';

const storage = automergeStorage(sync, { local: new IndexedDBStorageAdapter(), onError: showSyncError });
const repo = new Repo({ storage, network: [] });
// Every so often, and when the app comes back to the foreground:
for (const bytes of await storage.pull(handle.documentId)) handle.update((d) => Automerge.loadIncremental(d, bytes));
```

The device's own storage holds every chunk, so documents open offline; uploads that fail wait for the next save or
`pull`. After the account moves, or the device signs in to a storage it has not used, call `storage.resend()` once: it
uploads the chunks the new storage lacks. keepwell itself does not depend on Automerge.

Two things about Automerge itself that bite apps on this storage:

- **Writing the value already there changes nothing.** Setting a key to a boolean, number or `null` it already
  holds adds no change, so a re-add such as `saved = true` again loses to a delete made on another device in the
  meantime. Where an add must win, write a fresh value on every add, such as a random token, and treat the key's
  presence as the answer.
- **Create shared structure once.** If two devices each create the same nested object under one key, the document
  holds two objects there and after a merge one side's contents are gone. Make the nested object from one device
  (or in a document every device forks from), or keep flat keys on the root, such as `save:<id>`.

### Handoff

To pick up on one device where you left off on another, each device publishes its current state and reads the
others'. Everything is encrypted under a key from the account key, so only paired devices can read it:

```ts
const tabs = handoff(sync, { name: 'tabs' });            // states expire after 7 days unless maxAgeMs says otherwise
await tabs.publish(bytes);                               // replaces this device's state
const others = await tabs.states();                      // every other device's latest, newest first
await tabs.send(phoneDeviceId, tabBytes);                // one item to one device
const items = await tabs.inbox();                        // what other devices sent here, oldest first
await tabs.done(items);
await tabs.prune();                                      // now and then: drops expired states and items
```

`sync.deviceId()` is this device's id; `sync.devices()` names the others. Call `clear()` when the user stops sharing.
`done` remembers the items on this device until they expire, so one put back in the storage is not offered again; give
one `name` the same `maxAgeMs` everywhere in the app.

To bring a file along, such as the song now playing, store it with `attach` and pass the reference; a device that lacks
the file reads it from the account's storage. The file key travels inside the encrypted handoff:

```ts
const song = await tabs.attach(file, { name: 'song.mp3' });          // a Uint8Array, Blob or range reader
await tabs.publish(bytes, { attachments: [song] });                  // or tabs.send(id, bytes, { attachments })
const [state] = await tabs.states();
const audio = await state.attachments[0].read({ start: 0, end: 1_000_000 });   // whole file when no range; null if gone
```

keepwell never removes the file: when the handoff is over, `sync.removeFileVersion(song.fileId, song.version)`. A
device on an older keepwell leaves a state with attachments out and reports it as unreadable; one without
attachments reads everywhere.

### A home computer with no window

A home computer does not need an app open. Installing the package gives the command `keepwell-home`, which is the
whole computer: files and key in one folder (`~/.keepwell-home` unless `--dir` says otherwise), the listener for the
home network, the mirror with a partner computer, and the Tiamat relay once signed in.

```sh
keepwell-home run                  # the home computer; leave it running
keepwell-home signin               # in another terminal: sign in to Tiamat, so devices reach it away from home
keepwell-home invite               # an invite to paste into the app on a device
keepwell-home devices              # paired devices and partner computers
keepwell-home remove <id>          # removes one; removing a partner changes the key it held
keepwell-home join <invite>        # makes this computer a partner of the one that made the invite
keepwell-home service              # prints a launchd, systemd or Task Scheduler definition that starts it at login
```

The computer has to stay awake to be reached: turn off sleep when plugged in (macOS: System Settings, Energy,
"Prevent automatic sleeping"; Linux: `systemctl mask sleep.target`; Windows: Power, "Sleep: never"). The screen may
sleep. From your own Node process the same thing is one call:

```ts
import { startHomeComputer } from '@jojos-creations/keepwell/node';

const computer = await startHomeComputer({ dir: '/var/lib/my-app/home' });
console.log(await computer.invite());
```

Files bigger than 4 MiB travel in parts on every route, so the relay's 8 MB a message does not limit a file; the
computer takes files up to 512 MiB unless `maxFileBytes` says otherwise, holding a file in memory while it arrives.

### Finding the home computer on the home network

When the home computer's address changes, devices that paired by address cannot find it until the drive or relay
tells them. On Node, the computer can announce itself with mDNS and a device can listen, so no drive or relay is
needed. This is `@jojos-creations/keepwell/node` only, since a browser cannot send multicast, and needs the optional
package `bonjour-service` (`npm i bonjour-service`):

```ts
import { findHomes, serveHomeOnLan } from '@jojos-creations/keepwell/node';

// On the home computer: opt in when serving.
const { advertisement } = await serveHomeOnLan(host, { advertise: true });
advertisement?.setPairing('Den PC');     // only while the user is pairing a device; the name is then public
advertisement?.setPairing(null);         // leave pairing mode

// On a device that can use Node (Electron, a desktop app): feed what it finds to the home provider.
const finder = await findHomes();
const provider = home({ discovered: finder.urlsFor });
finder.pairing();                        // computers in pairing mode, for a screen that lists them
```

The announcement holds a value derived from the computer's key and its port, nothing else: a device that is paired
recognises its computer, and anyone else learns no name or account detail. A name is announced only between
`setPairing(name)` and `setPairing(null)`. Pass your own `LanTransport` to `advertise` or `findHomes` to use another
mDNS library or to test without a network. The announcement follows the computer's key when it changes.


### On a phone

In a phone app keepwell runs in a web view, and the app's own code does what a web view cannot: files in the app's
folder, keys in the Keychain or the Android Keystore, a listener other phones reach, and Bonjour or NSD. The app
answers one bridge of named calls (SPEC.md "Phone bridge"); `@jojos-creations/keepwell/phone` is the other side and
pulls in nothing from Node:

```ts
import { createHomeHost, createSync, home } from '@jojos-creations/keepwell';
import { advertiseHome, findHomes, phoneFetch, phoneFiles, phoneKeyStore, phoneKv, phoneLan, servePhone } from '@jojos-creations/keepwell/phone';

// A phone that holds the account's files, while its app is open.
const host = createHomeHost({ files: phoneFiles(bridge), kv: phoneKv(bridge) });
const listener = await servePhone(bridge, host);
await advertiseHome(host, { port: listener.port, transport: phoneLan(bridge) });
const invite = await host.invite({ urls: listener.urls });

// Another phone on the same Wi-Fi.
const finder = findHomes({ transport: phoneLan(bridge) });
const sync = createSync({ provider: home({ fetch: phoneFetch(bridge), discovered: finder.urlsFor }), kv: phoneKv(bridge), keyStore: phoneKeyStore(bridge), redirectUri });
await sync.signInWithCode(invite);
```

When every phone should hold the files, each runs a holder and they copy with each other on the Wi-Fi, with no
computer in the middle. A second phone joins the first with a partner invite; each phone's own app then pairs with
its own holder and reads its files with no network:

```ts
import { HOME_LOCAL_URL, localHome } from '@jojos-creations/keepwell';

// On the second phone, once: join the first phone's group. Then on every phone, each time the app opens:
await host.joinPartner(partnerInvite, { fetch: phoneFetch(bridge) });
const lan = phoneLan(bridge);
await advertiseHome(host, { port: listener.port, transport: lan });
const mesh = await host.mesh({ fetch: phoneFetch(bridge), finder: findHomes({ transport: lan }) });

// The phone's own app, paired once with its own holder.
const sync = createSync({ provider: home({ fetch: localHome(host, phoneFetch(bridge)) }), kv: phoneKv(bridge), keyStore: phoneKeyStore(bridge), redirectUri });
await sync.signInWithCode(await host.invite({ urls: [HOME_LOCAL_URL] }));
```

### The account key

One random key per account, shared by every app on it, for the app's own encryption (locked spaces). Pass a
`keyStore` from the platform's secure store (SPEC.md has the table), never the `kv`:

```ts
const recovery = await sync.setUpAccountKey('Mac');       // first device: show the recovery code once
const { code } = await sync.requestPairing('iPad');       // new device: show as text and QR
await sync.approvePairing(typedOrScannedCode);            // a paired device
await sync.checkPairing();                                // new device, every few seconds: 'waiting' | 'paired'
```

A device's name goes to the store in the clear, and a computer's name is often its owner's. Pass
`requestPairing(name, { sealName: true })` to seal it under the pairing code; an approving keepwell older than 0.15
then shows `Device`.

On a Tiamat account a new device that is not signed in can join with one code instead, which the signed-in device
shows and grants on its own:

```ts
const { code } = await linkedDevices(sync).invite();      // signed-in device: show as text and QR
await sync.checkInvite();                                 // signed-in device, every few seconds: 'waiting' | { deviceName }
await linkedDevices(newSync).joinInvite(code, 'Phone');   // new device, then checkPairing() every few seconds
```

`await sync.devices()` lists the account's devices for a devices screen; show an entry with `signed: false` as
unconfirmed. `removeDevice(id)` takes one off the list but revokes nothing.

To remove a lost or sold device, revoke it. That replaces the account key and the vault key, hands the new ones to
every other device this one already knew, and gives a new recovery code:

```ts
const result = await sync.revokeDevices([lostId], { pin: { pin, argon2id } }); // vault unlocked; pin: null drops the PIN
showRecoveryCodeOnce(result.recoveryCode);                                    // the old code opens nothing current
// result.unreached: devices this one could not hand the key to safely, which pair again
```

Revoking the device's sign-in is part of removing it. On Tiamat Drive, revoke its sign-in at the account server
in the same flow (`POST /api/devices/revoke`, which ends its OAuth refresh chain), so the server refuses everything it
sends from then on. On Dropbox, Google Drive or OneDrive the documents themselves are plain files, so tell the user to
sign that device out of the drive too.

Word it truthfully: the removed device keeps what it already has, but cannot read anything new and its changes are
ignored by every device that took the new key. Without the sign-in revoked, that has limits a folder alone cannot
close:

- A device that was offline throughout still trusts the removed one until it takes the new key, and can be handed a
  key the removed device made if that device writes a rotation of its own first: by deleting the real handover, or,
  for a device that missed two rotations, with nothing deleted at all, since the later rotation's cleanup already
  removed the handover that revoked it.
- Whoever can write the folder can delete it or put back an older account file. Devices refuse a rolled-back or missing
  account file rather than use their old key, but cannot bring the data back.
- A write under the old key while the rotation runs, between staging's copy of that file and the commit, is not carried
  over, since it may be the removed device's.
- A device entry the removed device planted, and this device already read, is reached. Show the list first so the
  user removes every device they do not recognize at once.
- A device left unreached can be impersonated, by a device that holds the new key and is stolen later, until it pairs
  again: flag `unreached` devices in the list until they do. A device that pairs again or recovers after being left
  unreached, or that missed a whole rotation, trusts what it first sees under the new key, as a newly paired device
  does. A device that missed a whole rotation also takes the new key with its vault locked: the PIN opens it, or
  without a PIN the new recovery code or pairing again, and its biometric unlock must be turned on again.
- Revoke a lost device before pairing its replacement. While the lost one is still paired it can sign another key
  into the replacement's entry; the approving device holds back for ten minutes, but other devices do not.

A key is only handed to a device whose key this device pinned before the revocation began; any other, and any
entry whose key changed, is in `unreached`. A device that was removed reads `keyStatus()` as `rotated`. Other devices
take the new key on their next call, with no code to type.

`describeSyncError(error)` gives one short sentence for any rejection, so apps word failures alike.

When data was written by a newer keepwell than the app has, calls reject with `update-needed` in place of
`unreadable`, and `error.outdated` says whether this app or the other device is the one to update. Each device on
`sync.devices()` carries `speaks`, the keepwell version it last said it runs, so an app can show which device is
behind.

On Tiamat Drive, apps keep a copy of the user's recovery code on the server by default, locked first on the device
with the user's PIN in a PIN vault, so the server cannot open it without the PIN, which the vault lets anyone try only
a few times. That holds while the vault's realms are run by others than the account server's owner. SPEC.md "Recovery
copy" has the rules:

```ts
await sync.recoveryCopy?.lockWithPin(recovery, pin, vault);
const copy = await sync.recoveryCopy?.read();                // new device, code lost
const code = await sync.recoveryCopy?.open(copy, { pin, vault });
```

`lockWithPasskey` and `prfPasskeyLock` are deprecated: do not lock new copies with a passkey, because whoever owns the
passkey's domain could serve a page that unlocks them. `open` still opens a copy that was locked that way.

### Locked spaces

A space whose content needs the vault key, while its name shows on every paired device. Setup and recovery leave the
vault unlocked, and so does pairing; a device whose vault locked again unlocks it with the account's PIN. Pass Argon2id from a library such as `hash-wasm`:

```ts
const argon2id: SyncArgon2id = ({ password, salt, memoryKiB, iterations, parallelism }) =>
  hashWasm.argon2id({ password, salt, memorySize: memoryKiB, iterations, parallelism, hashLength: 32, outputType: 'binary' });
await sync.setVaultPin({ pin, argon2id });                           // with the vault unlocked
await sync.unlockVault(pin, { argon2id });                           // after a restart
await sync.enableBiometricUnlock(hardwareKey);                      // once, with the vault unlocked
await sync.unlockVaultWithBiometric(hardwareKey);                   // after a restart, no PIN
const keys = { accountKey: await sync.accountKey(), vaultKey: await sync.vaultKey() };
let space = await createLockedSpace({ ...keys, spaceId });
const sealed = await sealLockedSpace(space, { name, card: { panels: 3 }, body });
await sync.push({ name: `locked-${spaceId}`, bytes: sealed.bytes });
const card = await readLockedCard(doc.bytes, keys.accountKey);       // name and numbers, vault locked or not
const open = await unlockLockedSpace(doc.bytes, { ...keys, retired: await sync.retiredKeys() });
space = (await sealLockedSpace(open.space, { name, card: card.card, body }, keys)).space; // re-keyed if it was under a retired key
```

After a device is revoked, a space saved before then opens under a retired key with `retired: true`. Passing the
current `keys` to `sealLockedSpace` re-keys it, which also gives it a new `streamKey`: write its streams under the new
one from then on. Saving without them throws for a space under a retired key, including a handle made before the
rotation.

Write the space's history and sessions to a stream with `{ key: card.streamKey }`, or keep them on the device.

Several apps can share one registration and account: pass each its own `folder`, such as `dropbox({ clientId, folder:
'player' })`. See DESIGN.md for the conflict rules and SPEC.md for the folder format.

## Native ports

Native iPhone and Android apps read and write the same account through ports of the folder format, held to this
package by the vectors in `test/vectors/`:

- `swift/`, the `Keepwell` library of the Swift package at the repository root (iOS 17, macOS 14), on swift-crypto.
- `kotlin/`, a JVM library for Android (Java 17 bytecode), on Bouncy Castle.

Both cover document and stream names, encrypted stream chunks, Tiamat Drive's sealed names and bodies, and the account
key from the side of a device that joins: checking `keys/account.json`, making a pairing request, opening its grant,
and writing and reading roster entries. A phone signs in to Tiamat Drive with `TiamatAuth` (an invite from a
signed-in device, or a one-time code), keeps its tokens fresh with `TiamatSession`, and syncs streams with
`StreamStore`. Other providers and the document sync engine are not ported yet. Run them with `swift test`
at the root and `gradle test` in `kotlin/`.

## Developing

`npm test`, `npm run typecheck`, `npm run lint`, `npm run build`. An app can pin a commit over git; `prepare` builds
`dist/` on install.

## Audits

The package carries the report of the audit of each release since 0.14, in `docs/audits/` (the latest is
`docs/audits/0.15.md`), which says what was read, what was found and what is still open. These reports were written by an AI model, not by an independent third party. The package also
carries `CHANGELOG.md`, what changed in each release and what an app must do about it.

Who keepwell defends against, and who it does not, is in `docs/threat-model.md`, also in the package.

## Reporting a security problem

Write to support@trytiamat.com with "Security" in the subject, or follow
https://trytiamat.com/.well-known/security.txt. Please do not open a public issue for it.

## License

keepwell is licensed under the [Mozilla Public License 2.0](https://www.mozilla.org/MPL/2.0/). Anyone may use it,
including commercially. If you change a file of keepwell and distribute the result, you share your changes to that file
under the same license; your own files that use keepwell stay yours. The full text is in LICENSE. The Tiamat Drive
servers and the relay are separate and are not part of this package.

Every source file of this package carries the notice from Exhibit A of the license:

```
This Source Code Form is subject to the terms of the Mozilla Public
License, v. 2.0. If a copy of the MPL was not distributed with this
file, You can obtain one at https://mozilla.org/MPL/2.0/.
```

Versions 0.1.0 through 0.13.0 were published under the keepwell Public License 1.0.0 (0.1.0 through 0.5.0 carry the
same terms under the title "phonux Public License 1.0.0") and stay under it. Releases after 0.13.0 are under the
Mozilla Public License 2.0.
