/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * The parts for a phone. keepwell runs in the app's web view, which has the encryption but cannot listen for other
 * phones, announce itself on the Wi-Fi, or keep a key in the phone's secure storage. The app's own code does those
 * and answers a {@link PhoneBridge}; everything here turns that bridge into the pieces the rest of keepwell takes.
 * Imported from `@jojos-creations/keepwell/phone`. The calls an app answers are in SPEC.md "Phone bridge".
 * @packageDocumentation
 */
import type { SyncKeyStore } from './account.js';
import { b64, fromB64url, fromUtf8, hex, sha256, utf8 } from './bytes.js';
import { contentRev, type HomeFiles, type HomeHost } from './homeHost.js';
import { answerHome } from './homeListener.js';
import { advertiseOn, findOn, type HomeAdvertisement, type HomeFinder, type LanRecord, type LanSighting, type LanTransport, SERVICE_TYPE } from './lan.js';
import { SyncError, type SyncKv, type SyncRemoteEntry, type SyncRemoteFile } from './types.js';

export { homeTag } from './lan.js';
export type { HomeAdvertisement, HomeFinder, LanRecord, LanSighting, LanTransport, PairingHome } from './lan.js';

/**
 * The app's own code, as the web view reaches it. Arguments, results and event data are JSON, with bytes as base64.
 * An app answers every call named in SPEC.md "Phone bridge" and may refuse one by rejecting.
 * @public
 */
export interface PhoneBridge {
  /** Asks the app for `name` with `args`. Resolves its result; rejects when the app cannot do it. */
  call(name: string, args: Readonly<Record<string, unknown>>): Promise<unknown>;
  /** Calls `listener` with the data of every `event` the app sends, until the returned function is called. */
  on(event: string, listener: (data: unknown) => void): () => void;
}

const record = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
// The app's own base64 may be padded and in either alphabet.
const bytesIn = (v: unknown): Uint8Array<ArrayBuffer> | null => {
  if (typeof v !== 'string') return null;
  try {
    return fromB64url(v.replace(/=+$/, ''));
  } catch {
    return null;
  }
};

/**
 * {@link SyncKv} in the app's own settings.
 * @public
 */
export function phoneKv(bridge: PhoneBridge): SyncKv {
  return {
    async get(key) {
      const value = await bridge.call('kv.get', { key });
      return typeof value === 'string' && value !== '' ? value : undefined;
    },
    set: async (key, value) => void (await bridge.call('kv.set', { key, value })),
  };
}

/**
 * {@link SyncKeyStore} in the phone's secure storage (the Keychain, the Android Keystore), so keys are not in the
 * app's files or its backups.
 * @public
 */
export function phoneKeyStore(bridge: PhoneBridge): SyncKeyStore {
  return {
    async get(keyId) {
      return bytesIn(await bridge.call('keys.get', { id: keyId })) ?? undefined;
    },
    set: async (keyId, key) => void (await bridge.call('keys.set', { id: keyId, key: b64(key) })),
    delete: async (keyId) => void (await bridge.call('keys.delete', { id: keyId })),
  };
}

interface Meta {
  name: string;
  rev: string;
  modifiedAt: number;
}
const META = '.meta';
const DATA = '.bin';
const metaIn = (bytes: Uint8Array | null): Meta | null => {
  try {
    const m = record(JSON.parse(fromUtf8(bytes ?? new Uint8Array())));
    return typeof m.name === 'string' && m.name !== '' && typeof m.rev === 'string' && typeof m.modifiedAt === 'number' ? { name: m.name, rev: m.rev, modifiedAt: m.modifiedAt } : null;
  } catch {
    return null;
  }
};

/**
 * {@link HomeFiles} in the app's own files folder, for a phone that holds the account's files as a home computer
 * does. Each file is kept under the SHA-256 of its name, with a small record of its name, revision and time beside
 * it. What is there is read once and remembered, so one web view at a time may use a folder.
 * @public
 */
export function phoneFiles(bridge: PhoneBridge): HomeFiles {
  const key = async (name: string) => {
    if (name === '') throw new SyncError('http', 'a file needs a name');
    return hex(await sha256(utf8(name)));
  };
  const get = async (k: string, range?: { start: number; end: number }) => bytesIn(await bridge.call('files.read', { key: k, ...range }));
  // Listing would otherwise cost a call to the app for every file on every pass.
  let known: Promise<Map<string, Meta>> | null = null;
  const metas = () => {
    known ??= (async () => {
      const listed = await bridge.call('files.list', {});
      const out = new Map<string, Meta>();
      for (const k of Array.isArray(listed) ? listed : []) {
        if (typeof k !== 'string' || !k.endsWith(META)) continue;
        const m = metaIn(await get(k));
        // A record whose name is not the one its key was made from is not this folder's.
        if (m && `${await key(m.name)}${META}` === k) out.set(m.name, m);
      }
      return out;
    })();
    known.catch(() => {
      known = null;
    });
    return known;
  };
  // Two writes to one name must not both pass the revision check before either lands.
  let queue: Promise<unknown> = Promise.resolve();
  const oneAtATime = <T>(work: () => Promise<T>): Promise<T> => {
    const done = queue.then(work);
    queue = done.catch(() => {});
    return done;
  };
  return {
    async list() {
      return [...(await metas()).values()].map((m): SyncRemoteEntry => ({ name: m.name, rev: m.rev, modifiedAt: m.modifiedAt }));
    },
    async read(name) {
      const once = async (): Promise<SyncRemoteFile | 'torn' | null> => {
        const m = (await metas()).get(name);
        const bytes = m ? await get((await key(name)) + DATA) : null;
        if (!m || !bytes) return null;
        return (await contentRev(bytes, m.modifiedAt)) === m.rev ? { name, rev: m.rev, modifiedAt: m.modifiedAt, bytes } : 'torn';
      };
      // Bytes that are not the record's revision are a write still between its two files, or one the app refused
      // halfway. Behind the writes in the queue only the second is left.
      const first = await once();
      const file = first === 'torn' ? await oneAtATime(once) : first;
      if (file === 'torn') throw new SyncError('http', `${name} was not written whole; write it again`);
      return file;
    },
    async readRange(name, start, end) {
      if (!(await metas()).has(name)) return null;
      const part = await get((await key(name)) + DATA, { start, end });
      return part && part.length > Math.max(0, end - start) ? part.slice(0, Math.max(0, end - start)) : part;
    },
    write: (name, bytes, ifRev, modifiedAt) => oneAtATime(async () => {
      const all = await metas();
      if ((all.get(name)?.rev ?? null) !== ifRev) throw new SyncError('conflict', `${name} changed on another device`);
      const rev = await contentRev(bytes, modifiedAt);
      const k = await key(name);
      const meta: Meta = { name, rev, modifiedAt };
      // Data before the record: a crash between them leaves the old revision pointing at new bytes only until the next write.
      await bridge.call('files.write', { key: k + DATA, bytes: b64(bytes) });
      await bridge.call('files.write', { key: k + META, bytes: b64(utf8(JSON.stringify(meta))) });
      all.set(name, meta);
      return rev;
    }),
    remove: (name) => oneAtATime(async () => {
      const all = await metas();
      const k = await key(name);
      await bridge.call('files.remove', { key: k + META });
      all.delete(name);
      await bridge.call('files.remove', { key: k + DATA });
    }),
  };
}

/**
 * A `fetch` that goes out through the app, for {@link HomeOptions.fetch}: a web view may refuse plain HTTP to another
 * phone's address, and the app's own networking does not. It carries what keepwell sends a home computer, a method,
 * headers and a body of bytes, and resolves the status and the body; like `fetch` it rejects with a `TypeError` when
 * nothing answered and with the signal's reason when aborted.
 * @public
 */
export function phoneFetch(bridge: PhoneBridge): typeof fetch {
  return async (input, init = {}) => {
    const signal = init.signal ?? null;
    signal?.throwIfAborted();
    const body = init.body == null ? undefined : init.body instanceof Uint8Array ? init.body : typeof init.body === 'string' ? utf8(init.body) : init.body instanceof ArrayBuffer ? new Uint8Array(init.body) : null;
    if (body === null) throw new TypeError('a request through the app carries bytes or text');
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const call = bridge.call('http.fetch', { url, method: init.method ?? 'GET', headers: Object.fromEntries(new Headers(init.headers).entries()), ...(body ? { body: b64(body) } : {}) }).then(
      (answer) => {
        const a = record(answer);
        const bytes = a.body === undefined ? new Uint8Array() : bytesIn(a.body);
        if (typeof a.status !== 'number' || !Number.isInteger(a.status) || a.status < 200 || a.status > 599 || !bytes) throw new TypeError('fetch failed');
        // A response of these statuses may carry no body, and constructing one with a body throws.
        return new Response([204, 205, 304].includes(a.status) ? null : bytes, { status: a.status });
      },
      () => {
        throw new TypeError('fetch failed');
      },
    );
    if (!signal) return call;
    return new Promise<Response>((resolve, reject) => {
      const aborted = () => reject(signal.reason);
      signal.addEventListener('abort', aborted, { once: true });
      call.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
    });
  };
}

/**
 * A phone's running listener, from {@link servePhone}.
 * @public
 */
export interface PhoneListener {
  /** The port the app listens on. */
  readonly port: number;
  /** Where other phones on the Wi-Fi reach this one, for {@link HomeHost.invite} and {@link HomeHost.setAddresses}. */
  readonly urls: readonly string[];
  /** Stops listening. A request that arrives afterwards gets no answer; one already being answered still gets its own. */
  stop(): Promise<void>;
}

/**
 * Has the app listen on the Wi-Fi and answers what arrives with `host`, as `serveHomeOnLan` does on a computer: only
 * sealed requests for this host get an answer. `port` 0, the default, lets the phone choose. The app listens only
 * while it runs; on an iPhone that is while it is open.
 * @public
 */
export async function servePhone(bridge: PhoneBridge, host: HomeHost, { port = 0 }: { readonly port?: number } = {}): Promise<PhoneListener> {
  let stopped = false;
  const off = bridge.on('listen.request', (data) => {
    const r = record(data);
    const id = r.id;
    if (stopped || (typeof id !== 'string' && typeof id !== 'number')) return;
    const body = r.body === undefined ? new Uint8Array() : bytesIn(r.body);
    const answered = body && typeof r.method === 'string' && typeof r.path === 'string' ? answerHome(host, r.method, r.path, body) : Promise.resolve({ status: 400, headers: {} as Record<string, string>, body: undefined });
    void answered.then((a) => bridge.call('listen.answer', { id, status: a.status, headers: a.headers, ...(a.body ? { body: b64(a.body) } : {}) })).catch(() => {});
  });
  let started: Record<string, unknown>;
  try {
    started = record(await bridge.call('listen.start', { port }));
  } catch (error) {
    off();
    throw error;
  }
  const actual = started.port;
  const addresses = Array.isArray(started.addresses) ? started.addresses.filter((a): a is string => typeof a === 'string' && a !== '') : [];
  if (typeof actual !== 'number' || !Number.isInteger(actual) || actual < 1 || actual > 65535) {
    off();
    await bridge.call('listen.stop', {}).catch(() => {});
    throw new SyncError('http', 'the app did not say which port it listens on');
  }
  return {
    port: actual,
    // IPv4 first, and no link-local IPv6: that names no route without a zone, which a URL cannot carry.
    urls: addresses
      .filter((a) => !/^fe80:/i.test(a))
      .map((a) => `http://${a.includes(':') ? `[${a}]` : a}:${actual}`)
      .sort((a, b) => Number(a.includes('[')) - Number(b.includes('['))),
    async stop() {
      if (stopped) return;
      stopped = true;
      off();
      await bridge.call('listen.stop', {});
    },
  };
}

/**
 * A {@link LanTransport} over the phone's own service discovery (Bonjour, Android's NSD). The app publishes and
 * browses; a call the app refuses, such as when the person has not allowed the local network, goes to `onError` and
 * the phone is then simply not found, or finds no one.
 * @public
 */
export function phoneLan(bridge: PhoneBridge, { onError = () => {} }: { readonly onError?: (error: unknown) => void } = {}): LanTransport {
  // One after another, so an update never reaches the app before the announcement it changes.
  let last: Promise<unknown> = Promise.resolve();
  const send = (name: string, args: Record<string, unknown>) => {
    last = last.then(() => bridge.call(name, args)).catch(onError);
  };
  const browsers = new Set<{ up(sighting: LanSighting): void; down(instance: string): void }>();
  let offUp: (() => void) | null = null;
  let offDown: (() => void) | null = null;
  return {
    publish(first) {
      const announce = (r: LanRecord) => send('lan.publish', { type: SERVICE_TYPE, instance: r.instance, host: r.host, port: r.port, txt: { ...r.txt } });
      announce(first);
      let stopped = false;
      return {
        update(next) {
          if (!stopped) announce(next);
        },
        stop() {
          if (stopped) return;
          stopped = true;
          send('lan.unpublish', { type: SERVICE_TYPE, instance: first.instance });
        },
      };
    },
    browse(listener) {
      // Its own entry, so the same listener given twice is two browsers and each stops once.
      // One browser's listener throwing must not keep a sighting from the others.
      const guarded = (tell: () => void) => {
        try {
          tell();
        } catch (error) {
          onError(error);
        }
      };
      const entry = { up: (s: LanSighting) => guarded(() => listener.up(s)), down: (i: string) => guarded(() => listener.down(i)) };
      browsers.add(entry);
      if (browsers.size === 1) {
        offUp = bridge.on('lan.up', (data) => {
          const s = record(data);
          if (typeof s.instance !== 'string' || typeof s.port !== 'number' || !Number.isInteger(s.port) || s.port < 1 || s.port > 65535 || !Array.isArray(s.addresses)) return;
          const txt = Object.fromEntries(Object.entries(record(s.txt)).filter((e): e is [string, string] => typeof e[1] === 'string'));
          const sighting: LanSighting = { instance: s.instance, addresses: s.addresses.filter((a): a is string => typeof a === 'string'), port: s.port, txt };
          for (const b of [...browsers]) b.up(sighting);
        });
        offDown = bridge.on('lan.down', (data) => {
          const instance = record(data).instance;
          if (typeof instance === 'string') for (const b of [...browsers]) b.down(instance);
        });
        send('lan.browse', { type: SERVICE_TYPE });
      }
      return {
        stop() {
          if (!browsers.delete(entry) || browsers.size > 0) return;
          offUp?.();
          offDown?.();
          send('lan.stopBrowse', { type: SERVICE_TYPE });
        },
      };
    },
  };
}

/**
 * Announces this phone on the Wi-Fi, so the phones paired with it find it whatever its address becomes. The
 * announcement holds the {@link homeTag} and the port, with no name or account detail, except for the name while
 * {@link HomeAdvertisement.setPairing} has it in pairing mode.
 * @public
 */
export function advertiseHome(host: HomeHost, { port, transport }: { readonly port: number; readonly transport: LanTransport }): Promise<HomeAdvertisement> {
  return advertiseOn(transport, host, port);
}

/**
 * Listens for phones and home computers on the Wi-Fi. A device recognises one it is paired with by {@link homeTag};
 * a stranger's announces nothing the device can match. Pass {@link HomeFinder.urlsFor} as
 * {@link HomeOptions.discovered}.
 * @public
 */
export function findHomes({ transport }: { readonly transport: LanTransport }): HomeFinder {
  return findOn(transport);
}
