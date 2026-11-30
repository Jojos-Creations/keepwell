/** A memory stand-in for where a sync keeps the sharing keys it pinned. */
import type { PinFile } from '../../src/sharePins.js';
import { SyncError } from '../../src/types.js';

/** A pin file in memory with the store's revision check, standing in for the account folder of a sync not made by `createSync`. */
export function memoryPinFile(): PinFile & { file: { bytes: Uint8Array; rev: string } | null; counter: number } {
  let n = 0;
  const m = {
    file: null as { bytes: Uint8Array; rev: string } | null,
    counter: 0,
    read: async () => m.file,
    write: async (bytes: Uint8Array, ifRev: string | null) => {
      if ((m.file?.rev ?? null) !== ifRev) throw new SyncError('conflict', 'changed');
      m.file = { bytes, rev: String(++n) };
    },
    seen: async () => m.counter,
    note: async (c: number) => void (m.counter = c),
  };
  return m;
}
