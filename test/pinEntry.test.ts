import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PIN_LENGTH, pinEntry } from '../src/pinEntry.js';

const type = (e: ReturnType<typeof pinEntry>, digits: string): void => {
  for (const d of digits) e.press(d);
};

test('the outer ring fills on the first PIN, then the entry asks again', () => {
  const e = pinEntry();
  type(e, '482');
  assert.deepEqual([e.state().stage, e.state().outer, e.state().inner, e.state().digits], ['first', 0.5, 0, 3]);
  assert.equal(e.state().say, `Choose a PIN. 3 of ${PIN_LENGTH} digits.`);
  type(e, '915');
  const s = e.state();
  assert.deepEqual([s.stage, s.outer, s.inner, s.digits], ['repeat', 1, 0, 0]);
  assert.equal(s.say, 'Type it again. 0 of 6 digits.');
});

test('a matching repeat closes both rings and the PIN is taken once', () => {
  const e = pinEntry();
  type(e, '482915');
  type(e, '48291');
  assert.equal(e.state().inner, 5 / 6);
  assert.equal(e.take(), null, 'not before it matched');
  e.press('5');
  const s = e.state();
  assert.deepEqual([s.stage, s.outer, s.inner, s.say], ['done', 1, 1, 'Both PINs match.']);
  assert.equal(e.take(), '482915');
  assert.equal(e.take(), null);
  e.press('9');
  assert.equal(e.state().stage, 'done', 'a finished entry ignores keys');
});

test('a mismatch clears only the repeat and says so until the next key', () => {
  const e = pinEntry();
  type(e, '482915');
  type(e, '482916');
  let s = e.state();
  assert.deepEqual([s.stage, s.mismatch, s.inner, s.outer], ['repeat', true, 0, 1]);
  assert.equal(s.say, 'Those did not match. Type it again, or start over.');
  e.press('4');
  s = e.state();
  assert.deepEqual([s.mismatch, s.digits], [false, 1]);
  type(e, '82915');
  assert.equal(e.take(), '482915', 'the first PIN survived the mismatch');
});

test('erase and clear work on the part the user is in, and back starts over', () => {
  const e = pinEntry();
  type(e, '48');
  e.erase();
  assert.equal(e.state().digits, 1);
  e.clear();
  assert.equal(e.state().digits, 0);
  e.erase();
  assert.equal(e.state().digits, 0, 'erase on nothing is harmless');
  type(e, '482915');
  type(e, '48');
  e.clear();
  assert.deepEqual([e.state().stage, e.state().outer], ['repeat', 1], 'clear leaves the first PIN');
  e.back();
  assert.deepEqual([e.state().stage, e.state().outer, e.state().inner, e.state().digits], ['first', 0, 0, 0]);
});

test('anything but one digit is ignored, and a longer PIN can be asked for', () => {
  const e = pinEntry({ length: 8 });
  for (const junk of ['a', '', '12', ' ', '-', '٣']) e.press(junk);
  assert.equal(e.state().digits, 0);
  type(e, '48291573');
  assert.deepEqual([e.state().stage, e.state().length], ['repeat', 8]);
  assert.throws(() => pinEntry({ length: 3 }), RangeError);
  assert.throws(() => pinEntry({ length: 13 }), RangeError);
  assert.throws(() => pinEntry({ length: 6.5 }), RangeError);
});

test('listeners hear every change until they stop, and a state never holds the PIN', () => {
  const e = pinEntry();
  const seen: string[] = [];
  const stop = e.subscribe((s) => seen.push(s.say));
  type(e, '48');
  stop();
  type(e, '2');
  assert.deepEqual(seen, ['Choose a PIN. 1 of 6 digits.', 'Choose a PIN. 2 of 6 digits.']);
  assert.ok(!JSON.stringify(e.state()).includes('482'));
});

test('reset starts over from the first PIN, also after the entry matched', () => {
  const e = pinEntry();
  type(e, '482915');
  type(e, '482915');
  assert.equal(e.state().stage, 'done');
  e.reset();
  assert.deepEqual([e.state().stage, e.state().outer, e.state().inner, e.state().digits], ['first', 0, 0, 0]);
  type(e, '735190');
  type(e, '735190');
  assert.equal(e.take(), '735190');
});

test('a first PIN that is easy to guess is refused, the entry starts over, and any other PIN goes through', () => {
  const easy = ['000000', '111111', '123456', '654321', '234567', '876543', '901234', '121212', '123123', '112233', '159753', '520520'];
  for (const pin of easy) {
    const e = pinEntry();
    type(e, pin);
    const s = e.state();
    assert.deepEqual([pin, s.stage, s.weak, s.digits, s.outer], [pin, 'first', true, 0, 0], `${pin} is refused`);
    assert.equal(s.say, 'That PIN is too easy to guess. Choose a different one.');
  }
  for (const pin of ['482915', '135792', '123457', '100001', '246810']) {
    const e = pinEntry();
    type(e, pin);
    assert.deepEqual([pin, e.state().stage, e.state().weak], [pin, 'repeat', false], `${pin} is taken`);
  }
});

test('the PINs people choose with four, eight and twelve digits are refused too', () => {
  for (const [length, pin] of [[4, '0000'], [4, '1234'], [4, '1212'], [4, '2000'], [8, '12345678'], [8, '12341234'], [12, '111111111111'], [12, '123456789012']] as const) {
    const e = pinEntry({ length });
    type(e, pin);
    assert.equal(e.state().weak, true, `${pin} is refused`);
  }
  const e = pinEntry({ length: 4 });
  type(e, '4827');
  assert.equal(e.state().stage, 'repeat');
});

test('the refusal lasts until the next key, and the PIN typed next is a new first PIN', () => {
  const e = pinEntry();
  type(e, '000000');
  assert.equal(e.state().weak, true);
  e.press('4');
  assert.deepEqual([e.state().weak, e.state().digits, e.state().stage], [false, 1, 'first']);
  type(e, '82915');
  type(e, '482915');
  assert.equal(e.take(), '482915');
  const f = pinEntry();
  type(f, '000000');
  f.erase();
  assert.equal(f.state().weak, false);
});
