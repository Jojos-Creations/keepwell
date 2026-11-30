/** The PIN screen in a DOM: rings, pad, keyboard, mismatch, and an app whose onDone fails. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { JSDOM } from 'jsdom';
import { pinScreen } from '../src/pinScreen.js';
import type { PinScreenResult } from '../src/pinScreen.js';

const AROUND = (r: number) => 2 * Math.PI * r;

function mount(options: Partial<Parameters<typeof pinScreen>[1]> = {}) {
  const dom = new JSDOM('<!doctype html><body><div id="m"></div></body>');
  const doc = dom.window.document;
  const done: PinScreenResult[] = [];
  const state = { skips: 0 };
  const screen = pinScreen(doc.getElementById('m') as unknown as HTMLElement, { onDone: (r) => void done.push(r), onSkip: () => void state.skips++, ...options });
  const press = (digits: string): void => {
    for (const d of digits) {
      const button = [...doc.querySelectorAll('.kw-pad button')].find((b) => b.textContent === d) as HTMLButtonElement;
      button.click();
    }
  };
  const offset = (cls: string): number => Number(doc.querySelector(`.${cls}`)?.getAttribute('stroke-dashoffset'));
  const say = (): string => doc.querySelector('.kw-say')?.textContent ?? '';
  const title = (): string => doc.querySelector('h1')?.textContent ?? '';
  const key = (k: string, target?: Element): void => {
    const event = new dom.window.KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
    (target ?? doc.body).dispatchEvent(event);
  };
  return { dom, doc, done, state, screen, press, offset, say, title, key };
}

const notNow = (m: ReturnType<typeof mount>) => [...m.doc.querySelectorAll('.kw-foot button')].find((b) => b.textContent === 'Not now') as HTMLButtonElement;
const tick = () => new Promise((r) => setTimeout(r, 0));

test('the pad fills the outer ring, then the repeat fills the inner one, and a match reports the PIN once', async () => {
  const m = mount();
  assert.equal(m.offset('kw-outer'), AROUND(88), 'empty before any digit');
  assert.equal(m.say(), 'Choose a PIN. 0 of 6 digits.');
  m.press('4829');
  assert.ok(Math.abs(m.offset('kw-outer') - AROUND(88) / 3) < 1e-6);
  assert.equal(m.doc.querySelectorAll('.kw-dots i.kw-on').length, 4);
  m.press('15');
  assert.equal(m.title(), 'Type it again.');
  m.press('482');
  assert.ok(Math.abs(m.offset('kw-inner') - AROUND(66) / 2) < 1e-6);
  assert.equal(m.done.length, 0);
  m.press('915');
  await tick();
  assert.deepEqual(m.done, [{ pin: '482915' }]);
  assert.equal(m.title(), 'Both rings closed.');
  assert.ok(m.doc.querySelector('.kw-ring')?.classList.contains('kw-done'));
  m.press('9');
  await tick();
  assert.equal(m.done.length, 1, 'a finished screen reports nothing more');
});

test('a mismatch shakes, says so, reports nothing, and keeps the first PIN', async () => {
  const m = mount();
  m.press('482915');
  m.press('482916');
  assert.equal(m.say(), 'Those did not match. Type it again, or start over.');
  assert.ok(m.doc.querySelector('.kw-ring')?.classList.contains('kw-shake'));
  assert.equal(m.offset('kw-inner'), AROUND(66));
  assert.equal(m.done.length, 0);
  m.press('482915');
  await tick();
  assert.equal(m.done[0]?.pin, '482915');
});

test('keyboard digits and Backspace work, other keys and the PIN field are left alone', async () => {
  const m = mount();
  const field = m.doc.querySelector('input[type=password]') as HTMLInputElement;
  m.key('4');
  m.key('8');
  m.key('Backspace');
  assert.equal(m.say(), 'Choose a PIN. 1 of 6 digits.');
  m.key('x');
  m.key('7', field);
  assert.equal(m.say(), 'Choose a PIN. 1 of 6 digits.', 'a letter and a key typed in the field change nothing');
  for (const k of '82915') m.key(k);
  for (const k of '482915') m.key(k);
  await tick();
  assert.deepEqual(m.done, [{ pin: '482915' }]);
});

test('"Not now" calls onSkip and nothing else', () => {
  const m = mount();
  notNow(m).click();
  assert.equal(m.state.skips, 1);
  assert.equal(m.done.length, 0);
});

test('an onDone that throws or rejects is caught, the user starts over, and onError hears it', async () => {
  for (const failure of [
    () => {
      throw new Error('vault down');
    },
    () => Promise.reject(new Error('vault down')),
  ]) {
    const errors: unknown[] = [];
    const m = mount({ onDone: failure, onError: (e) => void errors.push(e) });
    m.press('482915');
    m.press('482915');
    await tick();
    assert.equal(errors.length, 1);
    assert.equal(m.say(), 'That did not save. Type the PIN again.');
    assert.equal(m.title(), 'Close the vault.');
    assert.equal(m.offset('kw-outer'), AROUND(88));
    m.press('1');
    assert.equal(m.say(), 'Choose a PIN. 1 of 6 digits.', 'the screen still takes digits');
  }
});

test('destroy removes the screen and its key listener', () => {
  const m = mount();
  m.screen.destroy();
  assert.equal(m.doc.querySelector('.kw-pin'), null);
  m.key('1');
  assert.equal(m.doc.querySelector('.kw-say'), null);
});

const startOver = (m: ReturnType<typeof mount>) => [...m.doc.querySelectorAll('.kw-foot button')].find((b) => b.textContent === 'Start over') as HTMLButtonElement;

test('a typo in the first PIN can be undone: "Start over" shows only in the repeat and goes back to the first PIN', async () => {
  const m = mount();
  assert.equal(startOver(m).hidden, true, 'nothing to start over in the first PIN');
  m.press('482916');
  assert.equal(m.title(), 'Type it again.');
  assert.equal(startOver(m).hidden, false);
  m.press('482');
  startOver(m).click();
  assert.equal(m.title(), 'Close the vault.');
  assert.equal(m.say(), 'Choose a PIN. 0 of 6 digits.');
  assert.equal(m.offset('kw-outer'), AROUND(88));
  assert.equal(m.offset('kw-inner'), AROUND(66));
  assert.equal(startOver(m).hidden, true);
  m.press('482915');
  m.press('482915');
  await tick();
  assert.deepEqual(m.done, [{ pin: '482915' }]);
});

test('a mismatch tells the user they may start over', () => {
  const m = mount();
  m.press('482915');
  m.press('482916');
  assert.match(m.say(), /start over/);
  assert.equal(startOver(m).hidden, false);
});

test('a PIN that is easy to guess is refused on the first entry and the screen stays on the first PIN', () => {
  const m = mount();
  m.press('000000');
  assert.equal(m.title(), 'Close the vault.');
  assert.equal(m.say(), 'That PIN is too easy to guess. Choose a different one.');
  assert.ok(m.doc.querySelector('.kw-ring')?.classList.contains('kw-shake'));
  assert.equal(m.offset('kw-outer'), AROUND(88));
});

test('while onDone runs the screen says it is saving, holds every control still, and only then says the PIN is set', async () => {
  let finish: () => void = () => undefined;
  const m = mount({ onDone: () => new Promise<void>((resolve) => (finish = resolve)) });
  m.press('482915');
  m.press('482915');
  await tick();
  const lead = (): string => m.doc.querySelector('.kw-pin > p')?.textContent ?? '';
  assert.match(lead(), /Saving your PIN/);
  assert.doesNotMatch(lead(), /is set/);
  assert.equal(m.doc.querySelector('.kw-pin')?.getAttribute('aria-busy'), 'true');
  const controls = [...m.doc.querySelectorAll('button')] as HTMLButtonElement[];
  assert.ok(controls.length > 10 && controls.every((c) => c.disabled), 'every button is disabled');
  const field = m.doc.querySelector('input[type=password]') as HTMLInputElement;
  assert.equal(field.readOnly, true, 'the field cannot change, and stays readable to a password manager');
  assert.equal(field.disabled, false);
  assert.equal(field.value, '482915');
  notNow(m).click();
  assert.equal(m.state.skips, 0, '"Not now" does nothing while saving');
  finish();
  await tick();
  assert.match(lead(), /Your recovery PIN is set/);
  assert.equal(m.doc.querySelector('.kw-pin')?.getAttribute('aria-busy'), 'false');
  assert.ok(controls.every((c) => !c.disabled));
});

test('a failed save gives the controls back', async () => {
  const m = mount({ onDone: () => Promise.reject(new Error('vault down')), onError: () => undefined });
  m.press('482915');
  m.press('482915');
  await tick();
  assert.ok([...m.doc.querySelectorAll('button, input')].every((c) => !(c as HTMLButtonElement).disabled)
  );
  assert.equal((m.doc.querySelector('input[type=password]') as HTMLInputElement).value, '', 'the failed PIN is gone from the field');
  assert.equal(m.say(), 'That did not save. Type the PIN again.');
});

test('digits typed into a text area, a select or an editable element are left to that element', () => {
  const m = mount();
  const area = m.doc.createElement('textarea');
  const select = m.doc.createElement('select');
  const note = m.doc.createElement('div');
  note.setAttribute('contenteditable', 'true');
  const inner = m.doc.createElement('b');
  note.append(inner);
  m.doc.body.append(area, select, note);
  for (const target of [area, select, note, inner]) m.key('5', target);
  assert.equal(m.say(), 'Choose a PIN. 0 of 6 digits.');
  m.key('5');
  assert.equal(m.say(), 'Choose a PIN. 1 of 6 digits.', 'a digit on the page itself still counts (control)');
});

test('the screen no longer says the PIN is the only way back or that Tiamat cannot read it', () => {
  const m = mount();
  const text = m.doc.querySelector('.kw-pin')?.textContent ?? '';
  assert.doesNotMatch(text, /only way back/);
  assert.doesNotMatch(text, /Tiamat/);
  assert.match(text, /recovery code/);
});

test('labels replace every sentence, the rest stay English, and the root carries the language', async () => {
  const labels = {
    titleFirst: 'Tresor schließen.',
    leadFirst: 'Wähle eine PIN.',
    clear: 'PIN löschen',
    erase: 'Letzte Ziffer löschen',
    pinField: 'Wiederherstellungs-PIN',
    pinFieldRepeat: 'PIN wiederholen',
    digitsOnly: 'Nur Ziffern.',
    notNow: 'Jetzt nicht',
    startOver: 'Neu beginnen',
    choose: (typed: number, length: number) => `PIN wählen. ${typed} von ${length} Ziffern.`,
    mismatch: 'Nicht gleich. Noch einmal, oder neu beginnen.',
  };
  const m = mount({ labels, lang: 'de' });
  assert.equal(m.doc.querySelector('.kw-pin')?.getAttribute('lang'), 'de');
  assert.equal(m.title(), 'Tresor schließen.');
  assert.equal(m.say(), 'PIN wählen. 0 von 6 Ziffern.');
  const names = [...m.doc.querySelectorAll('button, label')].map((e) => e.getAttribute('aria-label') ?? e.textContent);
  for (const name of ['PIN löschen', 'Letzte Ziffer löschen', 'Jetzt nicht', 'Neu beginnen']) assert.ok(names.includes(name), name);
  assert.equal(m.doc.querySelector('label.kw-field')?.textContent, 'Wiederherstellungs-PIN');
  m.press('482915');
  assert.equal(m.doc.querySelector('label.kw-field')?.textContent, 'PIN wiederholen');
  m.press('482916');
  assert.equal(m.say(), 'Nicht gleich. Noch einmal, oder neu beginnen.');
  const n = mount({ labels, lang: 'de' });
  const f = n.doc.querySelector('input[type=password]') as HTMLInputElement;
  f.value = '48x';
  f.dispatchEvent(new n.dom.window.Event('input', { bubbles: true }));
  assert.equal(n.say(), 'Nur Ziffern.');
  assert.equal(m.title(), 'Type it again.', 'a sentence not given stays English');
});

test('without labels the root says its text is English', () => {
  assert.equal(mount().doc.querySelector('.kw-pin')?.getAttribute('lang'), 'en');
  assert.equal(mount({ labels: {} }).doc.querySelector('.kw-pin')?.getAttribute('lang'), null);
});

const fieldOf = (m: ReturnType<typeof mount>) => m.doc.querySelector('form input[type=password]') as HTMLInputElement;
const fill = (m: ReturnType<typeof mount>, value: string): void => {
  const field = fieldOf(m);
  field.value = value;
  field.dispatchEvent(new m.dom.window.Event('input', { bubbles: true }));
};

test('the PIN is a real password field in a form, with a label and a numeric keyboard', () => {
  const m = mount({ length: 8 });
  const field = fieldOf(m);
  assert.ok(field, 'a password input inside a form');
  assert.equal(field.getAttribute('autocomplete'), 'new-password');
  assert.equal(field.getAttribute('inputmode'), 'numeric');
  assert.equal(field.maxLength, 8);
  assert.equal(field.labels?.[0]?.textContent, 'Recovery PIN');
  assert.equal(m.doc.querySelectorAll('input').length, 1, 'no username field without an account, and no switch');
});

test('with an account the form carries a hidden username field, out of the tab order and the reading order', () => {
  const m = mount({ account: 'ada@example.org' });
  const user = m.doc.querySelector('form input[autocomplete=username]') as HTMLInputElement;
  assert.equal(user.value, 'ada@example.org');
  assert.equal(user.getAttribute('aria-hidden'), 'true');
  assert.equal(user.tabIndex, -1);
  assert.equal(user.readOnly, true);
  assert.ok(user.compareDocumentPosition(fieldOf(m)) & 4, 'the username comes before the PIN field');
});

test('pad presses and keys write into the field, the first PIN moves it on to the repeat, and the PIN stays in it when done', async () => {
  const m = mount();
  const field = fieldOf(m);
  m.press('48');
  assert.equal(field.value, '48');
  m.key('2');
  assert.equal(field.value, '482');
  m.press('1');
  [...m.doc.querySelectorAll('.kw-pad button')].find((b) => b.getAttribute('aria-label') === 'Delete the last digit')?.dispatchEvent(new m.dom.window.Event('click'));
  assert.equal(field.value, '482');
  m.press('915');
  assert.equal(field.value, '', 'the repeat starts with an empty field');
  assert.equal(m.doc.querySelector('label.kw-field')?.textContent, 'Repeat the recovery PIN');
  m.press('482915');
  await tick();
  assert.equal(field.value, '482915');
  assert.equal(field.readOnly, true);
});

test('typing, pasting or filling the field unlocks with the same result as the pad, and the form is submitted first', async () => {
  const log: string[] = [];
  const n = mount({ onDone: (r) => void log.push(`done:${r.pin}`) });
  n.doc.querySelector('form')?.addEventListener('submit', () => log.push(`submit:${fieldOf(n).value}`));
  fill(n, '482915');
  assert.equal(n.title(), 'Type it again.');
  assert.equal(n.say(), 'Type it again. 0 of 6 digits.');
  fill(n, '482916');
  assert.equal(n.say(), 'Those did not match. Type it again, or start over.');
  assert.equal(fieldOf(n).value, '');
  fill(n, '482915');
  await tick();
  assert.deepEqual(log, ['submit:482915', 'done:482915']);
  assert.equal(n.title(), 'Both rings closed.');
  const pad = mount();
  pad.press('482915');
  pad.press('482915');
  await tick();
  assert.deepEqual(pad.done, [{ pin: '482915' }]);
});

test('typing digit by digit into the field counts like the pad', () => {
  const m = mount();
  for (const value of ['4', '48', '482']) fill(m, value);
  assert.equal(m.say(), 'Choose a PIN. 3 of 6 digits.');
  fill(m, '48');
  assert.equal(m.say(), 'Choose a PIN. 2 of 6 digits.');
});

test('anything but digits is refused with a message, a weak PIN empties the field, and too many digits are cut', () => {
  const m = mount();
  fill(m, '48a 2-9');
  assert.equal(fieldOf(m).value, '4829');
  assert.equal(m.say(), 'A PIN has only the digits 0 to 9. Anything else was left out.');
  fill(m, 'abc');
  assert.equal(fieldOf(m).value, '');
  assert.equal(m.say(), 'A PIN has only the digits 0 to 9. Anything else was left out.');
  fill(m, '000000');
  assert.equal(fieldOf(m).value, '');
  assert.equal(m.say(), 'That PIN is too easy to guess. Choose a different one.');
  fill(m, '48291577');
  assert.equal(m.title(), 'Type it again.');
  assert.equal(fieldOf(m).value, '');
});

test('Enter in the field submits nothing the screen has not already taken, and destroy empties the field', () => {
  const m = mount();
  fill(m, '482');
  const event = new m.dom.window.Event('submit', { bubbles: true, cancelable: true });
  m.doc.querySelector('form')?.dispatchEvent(event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(m.say(), 'Choose a PIN. 3 of 6 digits.');
  const field = fieldOf(m);
  m.screen.destroy();
  assert.equal(field.value, '');
});

test('the form is a dialog form, so a submit the screen did not start sends nothing and goes nowhere', () => {
  const m = mount({ account: 'ada@example.org' });
  const form = m.doc.querySelector('form') as HTMLFormElement;
  assert.equal(form.getAttribute('method'), 'dialog');
  assert.equal(form.hasAttribute('action'), false, 'no address for a submit to reach');
  assert.equal(form.method, 'dialog');
  assert.equal(form.closest('dialog'), null, 'outside a <dialog>, a dialog form has nowhere to go');
});

test('a script calling form.submit() reaches a stoppable submit event and never the browser submit', () => {
  const m = mount({ account: 'ada@example.org' });
  const form = m.doc.querySelector('form') as HTMLFormElement;
  const proto = m.dom.window.HTMLFormElement.prototype;
  let browserSubmits = 0;
  Object.defineProperty(proto, 'submit', { value: () => void browserSubmits++, configurable: true });
  const seen: boolean[] = [];
  form.addEventListener('submit', (event) => seen.push(event.defaultPrevented));
  fill(m, '482');
  form.submit();
  assert.equal(browserSubmits, 0, 'the browser submit, which a browser without dialog forms sends by GET, was not reached');
  assert.equal(seen.length, 1, 'a manager still sees one submit event');
  assert.equal(seen[0], true, 'and it was stopped');
  assert.equal(m.say(), 'Choose a PIN. 3 of 6 digits.', 'nothing was taken as the PIN');
  assert.equal(m.done.length, 0);
});

test('a page script in strict mode can still assign its own form.submit', () => {
  const m = mount();
  const form = m.doc.querySelector('form') as HTMLFormElement;
  let own = 0;
  assert.doesNotThrow(() => {
    form.submit = () => void own++;
  });
  form.submit();
  assert.equal(own, 1, 'the assigned function replaced the screen\'s');
});

test('the field is never reported invalid while the PIN is being typed', () => {
  const m = mount();
  const field = fieldOf(m);
  assert.equal(field.hasAttribute('pattern'), false);
  for (const value of ['4', '48', '482915']) {
    fill(m, value);
    assert.equal(field.validity.valid, true, `valid with ${value.length} digits`);
    assert.equal(field.matches(':invalid'), false);
  }
});

test('a browser without requestSubmit still submits the form by event and reaches onDone', async () => {
  const log: string[] = [];
  const n = mount({ onDone: (r) => void log.push(`done:${r.pin}`) });
  const form = n.doc.querySelector('form') as HTMLFormElement;
  Object.defineProperty(form, 'requestSubmit', { value: undefined });
  form.addEventListener('submit', (event) => log.push(`submit:${fieldOf(n).value}:${event.cancelable}`));
  fill(n, '482915');
  fill(n, '482915');
  await tick();
  assert.deepEqual(log, ['submit:482915:true', 'done:482915']);
  assert.equal(n.title(), 'Both rings closed.');
});

test('a requestSubmit that throws never keeps the PIN from onDone', async () => {
  const n = mount();
  const form = n.doc.querySelector('form') as HTMLFormElement;
  Object.defineProperty(form, 'requestSubmit', {
    value: () => {
      throw new TypeError('not allowed');
    },
  });
  fill(n, '482915');
  fill(n, '482915');
  await tick();
  assert.deepEqual(n.done, [{ pin: '482915' }]);
  assert.equal(n.title(), 'Both rings closed.');
});
