/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * Finding a home computer on the home network: what it announces and how a paired device matches it. The sending and
 * receiving is a {@link LanTransport} the host supplies, so this part runs anywhere, a phone's web view included.
 */
import { concat, fromB64url, hex, randomBytes, sha256Sync, utf8 } from './bytes.js';
import type { HomeHost } from './homeHost.js';

/** The mDNS service type every keepwell home computer announces under. */
export const SERVICE_TYPE = 'keepwell-home';
const VERSION = '1';
const TAG_LABEL = 'keepwell home lan v1';
const NAME_MAX = 63;

/**
 * What a home computer announces: an instance name, the port of its listener on the home network, and text records.
 * @public
 */
export interface LanRecord {
  /** The mDNS instance name. */
  readonly instance: string;
  /**
   * The host name the announcement's address records are published under. It must never be the operating system's
   * host name, which is usually the owner's name for the machine.
   */
  readonly host: string;
  /** The port {@link serveHomeOnLan} listens on. */
  readonly port: number;
  /** Text records, such as `id`; `name` and `pairing` appear only while the computer is in pairing mode. */
  readonly txt: Readonly<Record<string, string>>;
}

/**
 * An announcement a device saw on the home network.
 * @public
 */
export interface LanSighting {
  /** The announcing instance's name. */
  readonly instance: string;
  /** The IP addresses it announced, as text. */
  readonly addresses: readonly string[];
  /** The port of its listener. */
  readonly port: number;
  /** Its text records. */
  readonly txt: Readonly<Record<string, string>>;
}

/**
 * Sends and receives the announcements. A real one answers for the machine's own addresses under `record.host`. {@link bonjourTransport} is the real one; a test passes its own, so nothing
 * needs a network.
 * @public
 */
export interface LanTransport {
  /** Starts announcing `record`; `update` replaces it and `stop` withdraws it. */
  publish(record: LanRecord): { update(record: LanRecord): void; stop(): void };
  /** Reports every announcement of a keepwell home computer: `up` for a new or changed one, `down` when one is withdrawn. */
  browse(listener: { up(sighting: LanSighting): void; down(instance: string): void }): { stop(): void };
}

/**
 * The value a home computer announces in place of any name: the first 16 bytes, as hex, of SHA-256 over a fixed label
 * and the computer's public key. A device paired with the computer holds the key and recognises it; anyone without the
 * key cannot tell whose computer it is.
 * @public
 */
export function homeTag(homePublicKey: string): string {
  // Any text gives a tag, as a key that is no key simply matches nothing: what is not base64 is passed over.
  const clean = homePublicKey.replace(/=[\s\S]*$/, '').replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/]/g, '');
  return hex(sha256Sync(concat(utf8(`${TAG_LABEL}\n`), fromB64url(clean.length % 4 === 1 ? clean.slice(0, -1) : clean)))).slice(0, 32);
}

const urlOf = (address: string, port: number) => `http://${address.includes(':') ? `[${address}]` : address}:${port}`;
// A link-local IPv6 address names no route without a zone, which a URL cannot carry.
const usable = (address: string) => !/^fe80:/i.test(address);

/**
 * Cleans a display name for announcing: control characters dropped, whitespace collapsed, at most 63 characters.
 * Empty when nothing is left.
 */
function cleanName(name: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: the point is to drop them
  return [...name.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()].slice(0, NAME_MAX).join('');
}

/**
 * Options for {@link advertiseHome}.
 * @public
 */
export interface HomeAdvertiseOptions {
  /** The port {@link serveHomeOnLan} listens on, such as the port in its `urls`. */
  readonly port: number;
  /** How to announce. Default {@link bonjourTransport}. */
  readonly transport?: LanTransport;
}

/**
 * A running announcement of a home computer.
 * @public
 */
export interface HomeAdvertisement {
  /**
   * Enters pairing mode with `name`, which is then announced to everyone on the network so a person can pick this
   * computer on a pairing screen, or leaves it with `null`, which withdraws the name. Outside pairing mode nothing but
   * the {@link homeTag} and the port is announced. An empty `name` enters pairing mode without a name.
   */
  setPairing(name: string | null): void;
  /** Withdraws the announcement. */
  stop(): void;
}

/** Announces `host` over `net`: its tag and port, and a name only in pairing mode. */
export async function advertiseOn(net: LanTransport, host: HomeHost, port: number): Promise<HomeAdvertisement> {
  let tag = homeTag(await host.publicKey());
  let pairing: string | null = null;
  // Holders of one group share the key and so the tag: a name from the tag alone would be the same for each of them
  // on one network. The rest is random, so it says nothing of which holder this is.
  const suffix = hex(randomBytes(3));
  const record = (): LanRecord => ({
    instance: `keepwell-${tag.slice(0, 12)}-${suffix}`,
    host: `keepwell-${tag.slice(0, 12)}-${suffix}.local`,
    port,
    txt: { v: VERSION, id: tag, ...(pairing === null ? {} : { pairing: '1', ...(pairing === '' ? {} : { name: pairing }) }) },
  });
  let published = net.publish(record());
  let stopped = false;
  // The tag is made from the key, and the instance name from the tag, so a new key is a new announcement.
  const unlisten = host.onKeyChange(() => {
    void host.publicKey().then((key) => {
      if (stopped || homeTag(key) === tag) return;
      tag = homeTag(key);
      published.stop();
      published = net.publish(record());
    });
  });
  return {
    setPairing(name) {
      if (stopped) return;
      pairing = name === null ? null : cleanName(name);
      published.update(record());
    },
    stop() {
      if (stopped) return;
      stopped = true;
      unlisten();
      published.stop();
    },
  };
}

/**
 * A computer on the network that is in pairing mode.
 * @public
 */
export interface PairingHome {
  /** The name the computer announced. */
  readonly name: string;
  /** Where it answers, such as `http://192.168.1.20:47100`. */
  readonly urls: readonly string[];
}

/**
 * Home computers found on the network.
 * @public
 */
export interface HomeFinder {
  /**
   * The addresses at which the home computer with this public key (the invite's `home`, base64) announced itself, IPv4
   * first; empty when it has not been seen. Pass it as {@link HomeOptions.discovered}.
   */
  urlsFor(homePublicKey: string): string[];
  /** Computers in pairing mode, which announced a name, for a screen that lists them. */
  pairing(): PairingHome[];
  /** Calls `listener` whenever an announcement appears, changes or goes; returns a function that stops it. */
  onChange(listener: () => void): () => void;
  /** Stops listening. */
  stop(): void;
}

/** Listens over `net` for home computers. */
export function findOn(net: LanTransport): HomeFinder {
  const seen = new Map<string, LanSighting>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const l of [...listeners]) l();
  };
  const urls = (s: LanSighting) =>
    s.addresses
      .filter(usable)
      .map((a) => urlOf(a, s.port))
      .sort((a, b) => Number(a.includes('[')) - Number(b.includes('[')));
  const browsing = net.browse({
    up(s) {
      if (s.txt.v !== VERSION || typeof s.txt.id !== 'string') return;
      seen.set(s.instance, s);
      notify();
    },
    down(instance) {
      if (seen.delete(instance)) notify();
    },
  });
  return {
    urlsFor(homePublicKey) {
      const tag = homeTag(homePublicKey);
      return [...new Set([...seen.values()].filter((s) => s.txt.id === tag).flatMap(urls))];
    },
    pairing() {
      return [...seen.values()].filter((s) => s.txt.pairing === '1' && s.txt.name).map((s) => ({ name: s.txt.name as string, urls: urls(s) }));
    },
    onChange(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    stop() {
      browsing.stop();
      seen.clear();
      listeners.clear();
    },
  };
}
