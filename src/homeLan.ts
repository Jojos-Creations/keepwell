/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * Finding a home computer on the home network with mDNS, so a paired device reaches it after its address changed with
 * no drive or relay. Node only: a browser cannot send multicast, so this is part of `@jojos-creations/keepwell/node`.
 */
import type { HomeHost } from './homeHost.js';
import { advertiseOn, findOn, type HomeAdvertiseOptions, type HomeAdvertisement, type HomeFinder, type LanRecord, type LanTransport, SERVICE_TYPE } from './lan.js';
import { SyncError } from './types.js';

export { homeTag } from './lan.js';
export type { HomeAdvertiseOptions, HomeAdvertisement, HomeFinder, LanRecord, LanSighting, LanTransport, PairingHome } from './lan.js';

// The part of bonjour-service used here, typed locally so the package stays optional for consumers.
interface BonjourService {
  stop?: (callback?: () => void) => void;
}
interface BonjourFound {
  name: string;
  addresses?: string[];
  port: number;
  txt?: unknown;
}
interface BonjourBrowser {
  on(event: 'up' | 'txt-update' | 'srv-update' | 'down', listener: (service: BonjourFound) => void): unknown;
  stop(): void;
}
type BonjourClass = new () => {
  publish(config: { name: string; type: string; port: number; host: string; txt: Record<string, string>; probe: boolean }): BonjourService;
  find(config: { type: string }): BonjourBrowser;
  destroy(): void;
};

/**
 * The real {@link LanTransport}, over the optional package `bonjour-service` (MIT), which the app installs. Rejects with
 * `http` when it is not installed. It opens its sockets with the first announcement or browser and closes them when the last one stops ({@link HomeAdvertisement.stop}, {@link HomeFinder.stop}), so nothing keeps the process alive afterwards.
 * @public
 */
export async function bonjourTransport(): Promise<LanTransport> {
  let mod: { Bonjour?: BonjourClass; default?: BonjourClass };
  try {
    mod = (await import('bonjour-service')) as unknown as typeof mod;
  } catch {
    throw new SyncError('http', 'finding home computers by name needs the package bonjour-service; install it');
  }
  const Bonjour = mod.Bonjour ?? mod.default;
  if (!Bonjour) throw new SyncError('http', 'the installed bonjour-service has no Bonjour class');
  // One instance serves every announcement and browser of this transport and is destroyed with the last of them,
  // since it holds the UDP sockets that would otherwise keep a process alive after everything was stopped.
  let bonjour: InstanceType<BonjourClass> | null = null;
  let active = 0;
  const acquire = () => {
    active++;
    bonjour ??= new Bonjour();
    return bonjour;
  };
  const release = () => {
    if (--active > 0 || !bonjour) return;
    const done = bonjour;
    bonjour = null;
    done.destroy();
  };
  const records = (txt: unknown): Record<string, string> => Object.fromEntries(Object.entries((txt ?? {}) as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
  const config = (r: LanRecord) => ({ name: r.instance, type: SERVICE_TYPE, port: r.port, host: r.host, txt: { ...r.txt }, probe: false });
  return {
    publish(record) {
      const instance = acquire();
      let service = instance.publish(config(record));
      let done = false;
      return {
        update(next) {
          if (done) return;
          // A record set is replaced by publishing it again, since a service's text cannot change in place.
          service.stop?.();
          service = instance.publish(config(next));
        },
        stop() {
          if (done) return;
          done = true;
          // The sockets close only once the goodbye packets are sent, or browsers keep the address for its whole TTL.
          if (service.stop) service.stop(release);
          else release();
        },
      };
    },
    browse(listener) {
      const sight = (s: BonjourFound) => listener.up({ instance: s.name, addresses: s.addresses ?? [], port: s.port, txt: records(s.txt) });
      const browser = acquire().find({ type: SERVICE_TYPE });
      browser.on('up', sight);
      browser.on('txt-update', sight);
      browser.on('srv-update', sight);
      browser.on('down', (s) => listener.down(s.name));
      let done = false;
      return {
        stop() {
          if (done) return;
          done = true;
          browser.stop();
          release();
        },
      };
    },
  };
}
/**
 * Announces a home computer on the home network, so its paired devices find it again whatever its address becomes. The
 * announcement holds the {@link homeTag} and the port, with no name or account detail, except for the name while
 * {@link HomeAdvertisement.setPairing} has it in pairing mode. When the computer's key changes
 * ({@link HomeHost.onKeyChange}) the announcement changes with it.
 * @public
 */
export async function advertiseHome(host: HomeHost, { port, transport }: HomeAdvertiseOptions): Promise<HomeAdvertisement> {
  return advertiseOn(transport ?? (await bonjourTransport()), host, port);
}

/**
 * Listens for home computers on the home network. A device recognises its own computer by {@link homeTag}; a stranger's
 * computer announces nothing the device can match, and shows in {@link HomeFinder.pairing} only while it is in pairing mode.
 * @public
 */
export async function findHomes({ transport }: { readonly transport?: LanTransport } = {}): Promise<HomeFinder> {
  return findOn(transport ?? (await bonjourTransport()));
}
