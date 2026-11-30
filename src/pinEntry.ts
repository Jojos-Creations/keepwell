/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** The recovery PIN typed twice: the state behind the two-rings screen, with no screen in it. */

/**
 * Which part of the entry the user is in.
 * @public
 */
export type PinEntryStage = 'first' | 'repeat' | 'done';

/**
 * What a screen shows for the PIN entry now.
 * @public
 */
export interface PinEntryState {
  readonly stage: PinEntryStage;
  /** The digits a PIN has. */
  readonly length: number;
  /** Digits typed in the part the user is in; 0 once `done`. */
  readonly digits: number;
  /** How full the outer ring is, 0 to 1: the first PIN. */
  readonly outer: number;
  /** How full the inner ring is, 0 to 1: the repeat. */
  readonly inner: number;
  /** True from a repeat that did not match until the next key; the screen shakes the rings. */
  readonly mismatch: boolean;
  /** True from a first PIN refused as too easy to guess until the next key; the entry starts the first PIN again. */
  readonly weak: boolean;
  /** The sentence for a screen reader and the line under the rings, with periods and commas only. */
  readonly say: string;
}

/**
 * The entry a recovery PIN screen drives. Digits go in with `press`; the outer ring closes on the first PIN, the
 * inner one on the repeat, and `done` means they matched. The PIN is read once with `take`. A first PIN that is all one
 * digit, a run of digits (234567, 876543), one block typed again (1212, 123123) or among the most common PINs is
 * refused: the digits clear, `weak` is true until the next key, and the entry stays on the first PIN.
 * @public
 */
export interface PinEntry {
  state(): PinEntryState;
  /** Adds a digit ('0' to '9') to the part the user is in; anything else, and a digit past the length, is ignored. */
  press(digit: string): void;
  /** Removes the last digit of the part the user is in. */
  erase(): void;
  /** Empties the part the user is in. */
  clear(): void;
  /** From the repeat, goes back to the first PIN and empties both. A screen offers it as "Start over". */
  back(): void;
  /** Empties both entries and starts over from the first PIN, also after `done`, for an app that could not use the PIN. */
  reset(): void;
  /** Calls `listener` after every change; returns the call that stops it. */
  subscribe(listener: (state: PinEntryState) => void): () => void;
  /** The PIN once both entries matched, and forgets it, so a second call gives null. Null before that. */
  take(): string | null;
}

/**
 * Digits in a PIN unless the app asks for more.
 * @public
 */
export const PIN_LENGTH = 6;

// The PINs people choose first, which a guess limit does not protect: the PINs that sit at the top of published
// lists of leaked PINs, plus the shapes (one digit, a run, a repeated block) that make most of the rest.
const COMMON = new Set([
  '1234', '1004', '2000', '2001', '1122', '6969', '4321', '1313', '7777', '8888',
  '123456', '654321', '112233', '123321', '159753', '520520', '789456', '147258', '258369', '123654', '111222', '456789', '987654',
  '12345678', '87654321', '11223344', '12344321',
]);

function easyToGuess(digits: readonly number[]): boolean {
  if (COMMON.has(digits.join(''))) return true;
  // Every digit one more than, one less than, or the same as the one before, counting 9 to 0: 000000, 234567, 876543.
  for (const by of [0, 1, 9]) if (digits.every((d, i) => i === 0 || d === ((digits[i - 1] ?? 0) + by) % 10)) return true;
  // One block typed again and again: 1212, 123123.
  for (let size = 2; size <= digits.length / 2; size++) {
    if (digits.length % size === 0 && digits.every((d, i) => d === digits[i % size])) return true;
  }
  return false;
}

/**
 * Starts a PIN entry for a PIN of `length` digits (default {@link PIN_LENGTH}, at most 12).
 * @public
 */
export function pinEntry(options: { readonly length?: number } = {}): PinEntry {
  const length = options.length ?? PIN_LENGTH;
  if (!Number.isInteger(length) || length < 4 || length > 12) throw new RangeError('A PIN has 4 to 12 digits.');

  // Digits are kept as numbers, and joined only in `take`, so a state snapshot cannot leak the PIN.
  let first: number[] = [];
  let repeat: number[] = [];
  let stage: PinEntryStage = 'first';
  let mismatch = false;
  let weak = false;
  let taken = false;
  const listeners = new Set<(state: PinEntryState) => void>();

  const snapshot = (): PinEntryState => {
    const typed = stage === 'first' ? first.length : stage === 'repeat' ? repeat.length : 0;
    const say =
      stage === 'done'
        ? 'Both PINs match.'
        : weak
          ? 'That PIN is too easy to guess. Choose a different one.'
          : mismatch
            ? 'Those did not match. Type it again, or start over.'
            : stage === 'first'
            ? `Choose a PIN. ${typed} of ${length} digits.`
            : `Type it again. ${typed} of ${length} digits.`;
    return {
      stage,
      length,
      digits: typed,
      outer: stage === 'first' ? first.length / length : 1,
      inner: stage === 'done' ? 1 : repeat.length / length,
      mismatch,
      weak,
      say,
    };
  };
  const changed = (): void => {
    const state = snapshot();
    for (const listener of [...listeners]) listener(state);
  };

  return {
    state: snapshot,
    press(digit) {
      if (stage === 'done' || !/^[0-9]$/.test(digit)) return;
      mismatch = false;
      weak = false;
      const value = Number(digit);
      if (stage === 'first') {
        if (first.length < length) first.push(value);
        if (first.length === length) {
          if (easyToGuess(first)) {
            first = [];
            weak = true;
          } else stage = 'repeat';
        }
      } else if (repeat.length < length) {
        repeat.push(value);
        if (repeat.length === length) {
          if (repeat.every((d, i) => d === first[i])) stage = 'done';
          else {
            repeat = [];
            mismatch = true;
          }
        }
      }
      changed();
    },
    erase() {
      if (stage === 'done') return;
      mismatch = false;
      weak = false;
      (stage === 'first' ? first : repeat).pop();
      changed();
    },
    clear() {
      if (stage === 'done') return;
      mismatch = false;
      weak = false;
      if (stage === 'first') first = [];
      else repeat = [];
      changed();
    },
    back() {
      if (stage !== 'repeat') return;
      first = [];
      repeat = [];
      stage = 'first';
      mismatch = false;
      weak = false;
      changed();
    },
    reset() {
      first = [];
      repeat = [];
      stage = 'first';
      mismatch = false;
      weak = false;
      taken = false;
      changed();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    take() {
      if (stage !== 'done' || taken) return null;
      taken = true;
      const pin = first.join('');
      first = [];
      repeat = [];
      return pin;
    },
  };
}
