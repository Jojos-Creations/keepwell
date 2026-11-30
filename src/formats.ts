/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * Which versions of each keepwell format this build reads, and the statement a device or home computer makes of it,
 * so two sides on different releases can tell "the other is newer" from "this is damaged". Table: SPEC.md "Versions".
 */
import { SyncError } from './types.js';

/**
 * The package version this build states. A test holds it equal to `package.json`.
 * @public
 */
export const SYNC_KEEPWELL_VERSION = '0.15.0';

const READS = {
  'account-file': [1, 1],
  'recovery-file': [1, 1],
  'device-file': [1, 1],
  pairing: [2, 3],
  handover: [2, 2],
  'retired-keys': [1, 1],
  'locked-space': [1, 1],
  'stream-chunk': [1, 2],
  'sealed-name': [1, 2],
  'sealed-body': [1, 3],
  file: [1, 1],
  'file-head': [1, 1],
  share: [1, 2],
  'share-card': [1, 1],
  'share-pins': [1, 1],
  'collection-pins': [1, 1],
  'file-history': [1, 1],
  'files-key': [1, 1],
  'files-list': [1, 2],
  'trusted-accounts': [1, 1],
  handoff: [1, 2],
  'handoff-handled': [1, 1],
  'pool-settings': [1, 1],
  'recovery-copy': [1, 1],
  'store-lock': [1, 1],
  'moved-note': [1, 1],
  member: [1, 1],
  person: [1, 1],
  area: [1, 1],
  policy: [1, 1],
  'home-channel': [2, 3],
  'home-invite': [1, 1],
  'home-lan': [1, 1],
  'lan-files': [1, 1],
  'home-parts': [1, 1],
  'home-rekey': [1, 1],
  'home-lock': [1, 1],
  'home-order': [1, 1],
  collection: [1, 1],
  'collection-entry': [1, 1],
  'collection-grant': [1, 1],
  'account-events': [1, 1],
  'web-allow': [1, 1],
} as const satisfies Record<string, readonly [number, number]>;

/**
 * The name of a keepwell format, as SPEC.md "Versions" lists them.
 * @public
 */
export type SyncFormat = keyof typeof READS;

// Exported as it is, so an app that wrote to it would change what this build takes for "newer".
for (const range of Object.values(READS)) Object.freeze(range);
Object.freeze(READS);

/**
 * The lowest and highest version of each format this build reads.
 * @public
 */
export const SYNC_FORMATS: Readonly<Record<SyncFormat, readonly [number, number]>> = READS;

/**
 * What one side says it runs: its keepwell version and, per format name, the lowest and highest version it reads.
 * A name this build does not know is kept as stated, so a newer side's statement survives being passed on.
 * @public
 */
export interface SyncSpeaks {
  /** The keepwell package version, such as `0.8.0`. For showing and for logs; decide by `formats`. */
  readonly keepwell: string;
  /** Lowest and highest version read, by format name. A format that is absent is not read at all. */
  readonly formats: Readonly<Record<string, readonly [number, number]>>;
}

/**
 * This build's statement.
 * @public
 */
export const syncSpeaks = (): SyncSpeaks => ({ keepwell: SYNC_KEEPWELL_VERSION, formats: SYNC_FORMATS });

/** The statement as the one JSON text every writer of this build produces, so a MAC over the text is stable. */
export const speaksText = (speaks: SyncSpeaks = syncSpeaks()): string => JSON.stringify({ keepwell: speaks.keepwell, formats: speaks.formats });

const MAX_FORMATS = 128;
const MAX_VERSION = 0xffff;
const NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,31}$/;
const isVersion = (n: unknown): n is number => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= MAX_VERSION;

/** A statement another side made, or null when it is not one; a `formats` entry that is malformed makes the whole statement null. */
export function readSpeaks(value: unknown): SyncSpeaks | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const { keepwell, formats } = value as { keepwell?: unknown; formats?: unknown };
  if (typeof keepwell !== 'string' || !VERSION.test(keepwell) || formats === null || typeof formats !== 'object' || Array.isArray(formats)) return null;
  const entries = Object.entries(formats);
  if (entries.length > MAX_FORMATS) return null;
  // Read with Object.hasOwn: a format may be named like an Object method. `__proto__` cannot pass NAME.
  const out: Record<string, readonly [number, number]> = {};
  for (const [name, range] of entries) {
    if (!NAME.test(name) || !Array.isArray(range) || range.length !== 2 || !isVersion(range[0]) || !isVersion(range[1]) || range[0] > range[1]) return null;
    out[name] = [range[0], range[1]];
  }
  return { keepwell, formats: out };
}

/** `readSpeaks` of JSON text; null when the text is not JSON. */
export function parseSpeaks(text: string): SyncSpeaks | null {
  try {
    return readSpeaks(JSON.parse(text));
  } catch {
    return null;
  }
}

/**
 * True when `speaks` says its side reads `version` of `format`. A side that made no statement (`null`, a release
 * before statements) reads nothing introduced since, so pass the version it is known to read as `assumed`.
 * @public
 */
export function syncReads(speaks: SyncSpeaks | null, format: SyncFormat, version: number, assumed?: number): boolean {
  if (!speaks) return assumed !== undefined && version <= assumed;
  const range = Object.hasOwn(speaks.formats, format) ? speaks.formats[format] : undefined;
  return range !== undefined && version >= range[0] && version <= range[1];
}

/** True when `found` is a version of `format` above every one this build reads: written by a newer keepwell, not damaged. */
export const isNewer = (format: SyncFormat, found: unknown): found is number => isVersion(found) && found > READS[format][1];

/** The error for a `format` version newer than this build reads. */
export const updateNeeded = (format: SyncFormat, found: number, what: string): SyncError =>
  new SyncError('update-needed', `${what} is ${format} version ${found}, and this keepwell (${SYNC_KEEPWELL_VERSION}) reads up to ${READS[format][1]}: update this app`);

/** The error for a side on the other end that is too old for this build. */
export const otherOutdated = (message: string): SyncError => new SyncError('update-needed', message, undefined, undefined, 'other-device');

/**
 * The error that holds a write back until every other device of the account reads `version` of `format`, or null when
 * each one does. A device that stated nothing, or whose entry does not check, is held the same, since it cannot be
 * told apart from one on a release before the format.
 */
export function readersBehind(devices: readonly { readonly name: string; readonly deviceId: string; readonly thisDevice: boolean; readonly speaks: SyncSpeaks | null }[], format: SyncFormat, version: number, what: string): SyncError | null {
  const behind = devices.filter((d) => !d.thisDevice && !syncReads(d.speaks, format, version));
  if (behind.length === 0) return null;
  const names = behind.map((d) => d.name || d.deviceId).join(', ');
  return otherOutdated(`${what} waits until every device reads ${format} version ${version}; ${names} ${behind.length === 1 ? 'does' : 'do'} not yet: update ${behind.length === 1 ? 'it' : 'them'} or remove ${behind.length === 1 ? 'it' : 'them'} from this account's devices`);
}
