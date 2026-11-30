/**
 * How a fuzz target reads structure out of the bytes the fuzzer hands it, and how a seed is written so it reads back
 * the same way. Reading past the end yields zeros and empty parts, never a throw, so every input is a valid input.
 */
import { SyncError } from '../../src/types.js';

export class Input {
  private at = 0;
  constructor(private readonly data: Uint8Array) {}

  get left(): number {
    return this.data.length - this.at;
  }

  byte(): number {
    return this.at < this.data.length ? (this.data[this.at++] as number) : 0;
  }

  u16(): number {
    return (this.byte() << 8) | this.byte();
  }

  /** A part: a two-byte length, then that many bytes, cut short at the end of the input. */
  part(): Uint8Array<ArrayBuffer> {
    const n = this.u16();
    const out = new Uint8Array(this.data.subarray(this.at, this.at + n));
    this.at += out.length;
    return out;
  }

  text(): string {
    return new TextDecoder().decode(this.part());
  }

  rest(): Uint8Array<ArrayBuffer> {
    const out = new Uint8Array(this.data.subarray(this.at));
    this.at = this.data.length;
    return out;
  }

  restText(): string {
    return new TextDecoder().decode(this.rest());
  }
}

/** Writes a seed in the shape `Input` reads. */
export class Seed {
  private readonly out: number[] = [];

  byte(n: number): this {
    this.out.push(n & 0xff);
    return this;
  }

  u16(n: number): this {
    return this.byte(n >> 8).byte(n);
  }

  part(bytes: Uint8Array | string): this {
    const b = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
    this.u16(b.length);
    for (const x of b.subarray(0, 0xffff)) this.out.push(x);
    return this;
  }

  rest(bytes: Uint8Array | string): Uint8Array {
    const b = typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes;
    return Uint8Array.from([...this.out, ...b]);
  }

  done(): Uint8Array {
    return Uint8Array.from(this.out);
  }
}

/** A finding: something the code under test did that its contract does not allow. */
export class Finding extends Error {
  override name = 'Finding';
}

export function expect(condition: unknown, what: string): asserts condition {
  if (!condition) throw new Finding(what);
}

/** Runs `fn`, letting through a `SyncError`, the one way keepwell refuses input. Anything else thrown is a finding. */
export async function refusesOnlyWithSyncError<T>(fn: () => Promise<T> | T): Promise<T | SyncError> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof SyncError) return error;
    throw error;
  }
}

export const hexOf = (h: string): Uint8Array => Uint8Array.from(h.match(/../g) ?? [], (x) => Number.parseInt(x, 16));

/** A test vector file, read relative to the repository root, where every fuzz run starts. */
export async function vectors<T>(name: string): Promise<T> {
  const { readFile } = await import('node:fs/promises');
  return JSON.parse(await readFile(`test/vectors/${name}.json`, 'utf8')) as T;
}
