/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * Files too big for one message between a device and a home computer: read and written a part at a time, so a file of
 * any size the computer takes passes the relay's 8 MB a message. Operations: SPEC.md "Big files".
 */
import { b64, b64url, fromB64url, randomBytes } from './bytes.js';
import { SyncError } from './types.js';

/** Bytes of a file one message carries: as base64 in JSON and sealed, a part stays well under the relay's 8 MB. */
export const PART_BYTES = 4 * 1024 * 1024;
/** The largest file a home computer takes in parts unless its app says otherwise; parts wait in memory until the last. */
export const MAX_UPLOAD_BYTES = 512 * 1024 * 1024;
// A file that changes under a read, or an upload the computer lost, is started again this many times before the sync
// gives up until its next pass.
const ATTEMPTS = 3;
// An upload with no new part for this long is dropped, so a device that went away does not hold memory.
const UPLOAD_IDLE_MS = 10 * 60_000;
// An upload this recently fed is still arriving; it is not dropped to make room for another.
const UPLOAD_BUSY_MS = 60_000;

type Call = (op: Record<string, unknown>) => Promise<Record<string, unknown>>;


/** True for the refusal of a home computer that does not know parts, which names the operation either way it says so. */
const predatesParts = (e: unknown): boolean =>
  e instanceof SyncError && ((e.code === 'http' && e.message.includes('unknown request writePart')) || (e.code === 'update-needed' && e.message.includes('writePart')));

/**
 * A whole file from the home computer, in as many messages as its size needs. A file that changed between two parts is
 * read again from the start, so the bytes returned are always one revision's. A computer that states a size over
 * `maxBytes` is refused with an `http` {@link SyncError} before any memory is set aside for it.
 */
export async function readWhole(call: Call, name: string, maxBytes = MAX_UPLOAD_BYTES): Promise<{ rev: string; modifiedAt: number; bytes: Uint8Array<ArrayBuffer> } | null> {
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const first = await call({ op: 'read', name, max: PART_BYTES });
    if (first.missing) return null;
    const head = fromB64url(String(first.body));
    const rev = String(first.rev);
    const modifiedAt = Number(first.modifiedAt) || 0;
    const size = first.size;
    // No size: the whole file came, from a computer before parts or because it fits one message.
    if (typeof size !== 'number' || !Number.isSafeInteger(size) || size <= head.length) return { rev, modifiedAt, bytes: head };
    if (size > maxBytes) throw new SyncError('http', `the home computer says ${name} is ${size} bytes, over the ${maxBytes} this app reads`);
    const bytes = new Uint8Array(size);
    bytes.set(head);
    let at = head.length;
    while (at < size) {
      const part = await call({ op: 'readPart', name, rev, start: at, end: Math.min(size, at + PART_BYTES) });
      if (part.changed || part.missing) break;
      const got = fromB64url(String(part.body ?? ''));
      if (got.length === 0 || at + got.length > size) throw new SyncError('http', `the home computer sent a part of ${name} that does not fit the file`);
      bytes.set(got, at);
      at += got.length;
    }
    if (at === size) return { rev, modifiedAt, bytes };
  }
  throw new SyncError('http', `${name} kept changing on the home computer while it was read; it is read again on the next sync`);
}

/** Writes a whole file to the home computer, in parts when it is bigger than one; resolves the new revision. */
export async function writeWhole(call: Call, name: string, bytes: Uint8Array, ifRev: string | null, modifiedAt: number, readsParts: () => boolean | undefined = () => undefined): Promise<string> {
  const whole = async () => String((await call({ op: 'write', name, body: b64(bytes), ifRev, modifiedAt })).rev);
  // A computer that has said it knows no parts is not asked; one that has said nothing yet is, and its refusal read.
  if (bytes.length <= PART_BYTES || readsParts() === false) return whole();
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const upload = b64url(randomBytes(12));
    let again = false;
    for (let at = 0; at < bytes.length && !again; at += PART_BYTES) {
      try {
        again = (await call({ op: 'writePart', upload, at, body: b64(bytes.subarray(at, at + PART_BYTES)) })).again === true;
      } catch (e) {
        // A computer before parts takes the file in one message where the route allows one, as it always did.
        if (at === 0 && predatesParts(e)) return whole();
        throw e;
      }
    }
    if (again) continue;
    const done = await call({ op: 'write', name, upload, size: bytes.length, ifRev, modifiedAt });
    if (done.again !== true) return String(done.rev);
  }
  throw new SyncError('http', `the home computer lost the parts of ${name} more than once; it is sent again on the next sync`);
}

/** Bytes `start` up to `end` of a file, asked for a part at a time; shorter than asked when the file ends first. */
export async function readRangeInParts(call: Call, name: string, start: number, end: number): Promise<Uint8Array<ArrayBuffer> | null> {
  if (end - start <= PART_BYTES) {
    const reply = await call({ op: 'readRange', name, start, end });
    return reply.missing ? null : fromB64url(String(reply.body));
  }
  const parts: Uint8Array[] = [];
  let total = 0;
  for (let at = start; at < end; at += PART_BYTES) {
    const to = Math.min(end, at + PART_BYTES);
    const reply = await call({ op: 'readRange', name, start: at, end: to });
    if (reply.missing) return null;
    const got = fromB64url(String(reply.body));
    parts.push(got);
    total += got.length;
    if (got.length < to - at) break;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** New files grouped so that no one message carries more than a part's worth; a file bigger than that is a group alone. */
export function groupsForWriteNew<T extends { readonly bytes: Uint8Array }>(files: readonly T[]): T[][] {
  const groups: T[][] = [];
  let group: T[] = [];
  let size = 0;
  for (const f of files) {
    if (group.length > 0 && size + f.bytes.length > PART_BYTES) {
      groups.push(group);
      group = [];
      size = 0;
    }
    group.push(f);
    size += f.bytes.length;
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

interface Upload {
  parts: Uint8Array[];
  bytes: number;
  touched: number;
}

/** The parts of files on their way to a home computer, held in memory until each file's last part arrives. */
export class Uploads {
  private readonly held = new Map<string, Upload>();

  constructor(private readonly maxBytes: number) {}

  /**
   * Keeps the part that starts at byte `at` of upload `key`. False when it is not the next part of an upload held
   * here, as after a restart or when a partner computer took the earlier parts: the device then sends the file again.
   */
  add(key: string, at: number, part: Uint8Array, now: number): boolean {
    this.forget(now);
    if (at === 0) this.held.delete(key);
    const upload: Upload = at === 0 ? { parts: [], bytes: 0, touched: now } : (this.held.get(key) ?? { parts: [], bytes: -1, touched: now });
    if (upload.bytes !== at) return false;
    if (at + part.length > this.maxBytes) {
      this.held.delete(key);
      throw new SyncError('http', `this file is bigger than the ${Math.floor(this.maxBytes / (1024 * 1024))} MB the home computer takes`);
    }
    this.makeRoom(part.length, key, now);
    upload.parts.push(part);
    upload.bytes += part.length;
    upload.touched = now;
    this.held.set(key, upload);
    return true;
  }

  /** The whole file of upload `key`, which is then held no longer; null when it is not held or is not `size` bytes. */
  take(key: string, size: number): Uint8Array<ArrayBuffer> | null {
    const upload = this.held.get(key);
    this.held.delete(key);
    if (!upload || upload.bytes !== size) return null;
    const out = new Uint8Array(size);
    let at = 0;
    for (const p of upload.parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  }

  /** Drops every upload whose key starts with `prefix`, as when its device is removed. */
  drop(prefix: string): void {
    for (const key of [...this.held.keys()]) if (key.startsWith(prefix)) this.held.delete(key);
  }

  private forget(now: number): void {
    for (const [key, u] of this.held) if (now - u.touched > UPLOAD_IDLE_MS) this.held.delete(key);
  }

  private total(): number {
    let n = 0;
    for (const u of this.held.values()) n += u.bytes;
    return n;
  }

  /** Stalled uploads give way, oldest first; ones still arriving do not, and the newcomer is told to come back. */
  private makeRoom(adding: number, forKey: string, now: number): void {
    const others = [...this.held].filter(([key]) => key !== forKey).sort((a, b) => a[1].touched - b[1].touched);
    for (const [key, u] of others) {
      if (this.total() + adding <= this.maxBytes) return;
      if (now - u.touched > UPLOAD_BUSY_MS) this.held.delete(key);
    }
    if (this.total() + adding > this.maxBytes) throw new SyncError('http', 'the home computer is taking other large files just now; this one is sent again on the next sync');
  }
}
