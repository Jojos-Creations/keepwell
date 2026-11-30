/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** The recovery PIN screen: two rings that close as the PIN is typed and typed again, drawn with plain DOM. */
import { type PinEntryState, pinEntry } from './pinEntry.js';

/**
 * What {@link pinScreen} reports when the two entries match.
 * @public
 */
export interface PinScreenResult {
  readonly pin: string;
}

/**
 * Every sentence {@link pinScreen} shows or speaks, so an app can translate the screen. `choose` and `again` are the
 * status line while digits are typed, `typed` of `length` digits so far.
 * @public
 */
export interface PinScreenLabels {
  readonly titleFirst: string;
  readonly titleRepeat: string;
  readonly titleDone: string;
  readonly leadFirst: string;
  readonly leadRepeat: string;
  readonly leadSaving: string;
  readonly leadSet: string;
  /** The screen reader name of the Clear key. */
  readonly clear: string;
  /** The screen reader name of the delete key. */
  readonly erase: string;
  /** The name of the PIN field while the first PIN is typed. */
  readonly pinField: string;
  /** The name of the PIN field while the PIN is repeated. */
  readonly pinFieldRepeat: string;
  /** The status line after something other than the digits 0 to 9 was typed, pasted or filled into the PIN field. */
  readonly digitsOnly: string;
  /** The label of the button that skips the PIN. */
  readonly notNow: string;
  readonly startOver: string;
  /** The status line once `onDone` has resolved. */
  readonly matched: string;
  /** The status line while `onDone` runs. */
  readonly saving: string;
  /** The status line after `onDone` failed. */
  readonly failed: string;
  /** The status line after the repeat did not match. */
  readonly mismatch: string;
  /** The status line after a first PIN was refused as too easy to guess. */
  readonly weak: string;
  readonly choose: (typed: number, length: number) => string;
  readonly again: (typed: number, length: number) => string;
}

const ENGLISH: PinScreenLabels = {
  titleFirst: 'Close the vault.',
  titleRepeat: 'Type it again.',
  titleDone: 'Both rings closed.',
  leadFirst: 'Pick a PIN that is hard to guess. With it you can get back in if every device is lost, and the vault allows only a few wrong tries. Keep your recovery code too.',
  leadRepeat: 'The outer ring is your first PIN. The inner ring closes as you repeat it.',
  leadSaving: 'The two PINs match. Saving your PIN.',
  leadSet: 'The two PINs match. Your recovery PIN is set.',
  clear: 'Clear this PIN',
  erase: 'Delete the last digit',
  pinField: 'Recovery PIN',
  pinFieldRepeat: 'Repeat the recovery PIN',
  digitsOnly: 'A PIN has only the digits 0 to 9. Anything else was left out.',
  notNow: 'Not now',
  startOver: 'Start over',
  matched: 'Both PINs match.',
  saving: 'Both PINs match. Saving your PIN.',
  failed: 'That did not save. Type the PIN again.',
  mismatch: 'Those did not match. Type it again, or start over.',
  weak: 'That PIN is too easy to guess. Choose a different one.',
  choose: (typed, length) => `Choose a PIN. ${typed} of ${length} digits.`,
  again: (typed, length) => `Type it again. ${typed} of ${length} digits.`,
};

/**
 * What {@link pinScreen} takes.
 * @public
 */
export interface PinScreenOptions {
  /** Called when the PIN was typed twice and matched; it may be async. If it throws or rejects, see `onError`. */
  readonly onDone: (result: PinScreenResult) => void | Promise<void>;
  /**
   * Called with what `onDone` threw or rejected with. The screen then says the PIN did not save, starts over from the
   * first PIN, and stays usable; without this the error is dropped.
   */
  readonly onError?: (error: unknown) => void;
  /** Called by "Not now". The app then leaves the recovery copy unlocked and offers the recovery code instead. */
  readonly onSkip: () => void;
  /** Digits in the PIN, 4 to 12; default 6. */
  readonly length?: number;
  /**
   * The account the PIN belongs to (an e-mail address or sync name). It goes in a hidden username field beside the PIN
   * field, which is how a password manager ties the saved PIN to an account. Without it no username field is drawn.
   */
  readonly account?: string;
  /** The screen's sentences; any left out stay English. */
  readonly labels?: Partial<PinScreenLabels>;
  /** The language of the screen's text, set on its root so a screen reader pronounces it; default `en` unless `labels` is given. */
  readonly lang?: string;
}

/**
 * A mounted PIN screen.
 * @public
 */
export interface PinScreen {
  /** Removes the screen and forgets what was typed. */
  destroy(): void;
}

// Where a key press is text for that element, not a digit for the PIN.
const TYPING = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';
const SVG = 'http://www.w3.org/2000/svg';
const OUTER = 88;
const INNER = 66;

// Tokens sit on the container, so the app's own dark and light rules win over the system's.
const STYLE = `
.kw-pin{--kw-bg:#1b1a20;--kw-ink:#f4f1ee;--kw-dim:#a5a1a8;--kw-key:#24222a;--kw-line:#3a3740;--kw-cu:#c98a4b;--kw-cu2:#e8c08f;--kw-ok:#8fd19e;
font:16px/1.4 Inter,system-ui,sans-serif;color:var(--kw-ink);background:var(--kw-bg);text-align:center;padding:8px 16px 16px;max-width:420px;margin:0 auto;box-sizing:border-box}
@media (prefers-color-scheme:light){.kw-pin{--kw-bg:#fbf8f5;--kw-ink:#1f1c22;--kw-dim:#5d5862;--kw-key:#efe9e3;--kw-line:#d8cfc6;--kw-cu:#a8692c;--kw-cu2:#c98a4b;--kw-ok:#2f8f4b}}
.kw-pin h1{font-size:28px;margin:12px 0 6px}
.kw-pin p{margin:0;color:var(--kw-dim)}
.kw-ring{position:relative;width:190px;height:190px;margin:18px auto 10px}
.kw-ring svg{position:absolute;inset:0;width:100%;height:100%}
.kw-ring circle{fill:none;transition:stroke-dashoffset .25s ease,stroke .25s ease}
.kw-track{stroke:var(--kw-line)}
.kw-outer{stroke:var(--kw-cu)}
.kw-inner{stroke:var(--kw-cu2)}
.kw-done .kw-outer,.kw-done .kw-inner{stroke:var(--kw-ok)}
.kw-dots{direction:ltr;position:absolute;inset:0;display:flex;align-items:center;justify-content:center;gap:9px}
.kw-dots i{width:13px;height:13px;border-radius:50%;border:2px solid var(--kw-dim);box-sizing:border-box}
.kw-dots i.kw-on{background:var(--kw-cu);border-color:var(--kw-cu)}
.kw-shake{animation:kw-shake .4s}
@keyframes kw-shake{20%{transform:translateX(-8px)}40%{transform:translateX(8px)}60%{transform:translateX(-5px)}80%{transform:translateX(5px)}}
.kw-say{font-size:14px;min-height:20px}
.kw-pad{direction:ltr;display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin:14px 0}
.kw-field input{direction:ltr}
.kw-pad button{font:inherit;font-size:24px;color:var(--kw-ink);background:var(--kw-key);border:1px solid var(--kw-line);border-radius:14px;height:56px;cursor:pointer}
.kw-pad button.kw-x{background:none;border:0;font-size:15px;color:var(--kw-dim)}
.kw-field{display:block;margin:12px 0 0;font-size:14px;color:var(--kw-dim);text-align:start}
.kw-field input{display:block;width:100%;box-sizing:border-box;margin-top:4px;font:inherit;font-size:24px;letter-spacing:.3em;text-align:center;color:var(--kw-ink);background:var(--kw-key);border:1px solid var(--kw-dim);border-radius:14px;height:52px}
.kw-user{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);opacity:0;pointer-events:none}
.kw-pad button:focus-visible,.kw-foot button:focus-visible,.kw-field input:focus-visible{outline:2px solid var(--kw-cu);outline-offset:2px}
.kw-foot{display:flex;justify-content:space-between;align-items:center;font-size:14px}
.kw-foot button:last-child{margin-inline-start:auto}
.kw-foot button{font:inherit;color:var(--kw-dim);background:none;border:0;text-decoration:underline;cursor:pointer;padding:8px}
@media (forced-colors:active){.kw-dots i.kw-on{background:CanvasText;border-color:CanvasText}}
@media (prefers-reduced-motion:reduce){.kw-ring circle{transition:none}.kw-shake{animation:none}}
`;

function circle(doc: Document, radius: number, className: string, width: number): SVGCircleElement {
  const c = doc.createElementNS(SVG, 'circle');
  c.setAttribute('cx', '95');
  c.setAttribute('cy', '95');
  c.setAttribute('r', String(radius));
  c.setAttribute('stroke-width', String(width));
  c.setAttribute('class', className);
  return c;
}

function progress(doc: Document, radius: number, className: string, width: number): SVGCircleElement {
  const c = circle(doc, radius, className, width);
  const around = 2 * Math.PI * radius;
  c.setAttribute('stroke-linecap', 'round');
  c.setAttribute('stroke-dasharray', String(around));
  c.setAttribute('stroke-dashoffset', String(around));
  c.setAttribute('transform', 'rotate(-90 95 95)');
  return c;
}

/**
 * Mounts the recovery PIN screen into `container`: "Close the vault", a PIN field, a number pad, and two rings, the
 * outer one closing on the first PIN and the inner one on the repeat, both turning green on a match. It carries no
 * header; the app's own Tiamat header sits above it. From the repeat, "Start over" goes back to the first PIN. While
 * `onDone` runs the screen says it is saving and its buttons are disabled; it says the PIN is set only once `onDone`
 * resolves.
 *
 * The PIN lives in one real password field (`autocomplete="new-password"`, numeric keyboard) inside a form, so a
 * password manager can fill and save it, and typing, paste and dictation work. The pad writes into the same field.
 * Anything but the digits 0 to 9 is left out and the status line says so. The last digit of the first PIN moves the
 * field on to the repeat; the last digit of the repeat submits the form, with the PIN still in the field, and then
 * calls `onDone`, also in a browser with no `requestSubmit`. The form is a `dialog` form and has its own `submit()`
 * that goes nowhere, so a submit the screen did not start, such as a script's `form.submit()`, sends nothing and does
 * not navigate, also in Safari before 15.4 and Firefox before 98, which do not know `dialog` forms. Only a call through
 * `HTMLFormElement.prototype.submit` itself, or a browser extension's `form.submit()`, which does not see the screen's own
 * `submit`, can still submit there. Because the field is a real field, the platform's
 * keyboard and autofill can see the PIN. The screen
 * asks for no "save in password manager" choice: the manager's own offer is how the PIN is saved, and `account` ties
 * that offer to an account.
 *
 * A keyboard's digits and Backspace work too, except in a field of the page (an input, a text area, a select or an
 * editable element), which keeps what is typed in it. The caption is a live region for screen readers, and the rings
 * hold still for people who ask for less motion. Colours follow the system's dark or light setting.
 * @public
 */
export function pinScreen(container: HTMLElement, options: PinScreenOptions): PinScreen {
  const entry = pinEntry(options.length === undefined ? {} : { length: options.length });
  const doc = container.ownerDocument;
  const L: PinScreenLabels = { ...ENGLISH, ...options.labels };
  const root = doc.createElement('div');
  root.className = 'kw-pin';
  const lang = options.lang ?? (options.labels ? undefined : 'en');
  if (lang) root.lang = lang;

  const style = doc.createElement('style');
  style.textContent = STYLE;
  const title = doc.createElement('h1');
  const lead = doc.createElement('p');
  const ring = doc.createElement('div');
  ring.className = 'kw-ring';
  const svg = doc.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 190 190');
  svg.setAttribute('aria-hidden', 'true');
  const outer = progress(doc, OUTER, 'kw-outer', 6);
  const inner = progress(doc, INNER, 'kw-inner', 5);
  svg.append(circle(doc, OUTER, 'kw-track', 6), outer, circle(doc, INNER, 'kw-track', 5), inner);
  const dots = doc.createElement('div');
  dots.className = 'kw-dots';
  dots.setAttribute('aria-hidden', 'true');
  ring.append(svg, dots);
  const say = doc.createElement('p');
  say.className = 'kw-say';
  say.setAttribute('role', 'status');
  say.setAttribute('aria-live', 'polite');

  // Typed digits are kept here, as well as in the entry, because the field must hold what a password manager reads.
  let typed = '';
  const form = doc.createElement('form');
  form.noValidate = true;
  // Outside a <dialog> this method makes any submit, even a script's form.submit(), do nothing: no request and no
  // navigation, so the PIN reaches neither an address nor a server.
  form.method = 'dialog';
  if (options.account) {
    const user = doc.createElement('input');
    user.type = 'text';
    user.name = 'username';
    user.className = 'kw-user';
    user.value = options.account;
    user.readOnly = true;
    user.tabIndex = -1;
    user.setAttribute('autocomplete', 'username');
    user.setAttribute('aria-hidden', 'true');
    form.append(user);
  }
  const fieldLabel = doc.createElement('label');
  fieldLabel.className = 'kw-field';
  const fieldName = doc.createElement('span');
  const field = doc.createElement('input');
  field.type = 'password';
  field.name = 'recovery-pin';
  field.setAttribute('inputmode', 'numeric');
  field.setAttribute('autocomplete', 'new-password');
  field.setAttribute('autocapitalize', 'off');
  field.setAttribute('enterkeyhint', 'done');
  field.spellcheck = false;
  field.maxLength = entry.state().length;
  fieldLabel.append(fieldName, field);
  form.append(fieldLabel);
  const put = (digit: string): void => {
    const s = entry.state();
    if (s.stage === 'done' || s.digits >= s.length) return;
    typed += digit;
    entry.press(digit);
  };

  const pad = doc.createElement('div');
  pad.className = 'kw-pad';
  const key = (label: string, className: string, aria: string | null, act: () => void): void => {
    const b = doc.createElement('button');
    b.type = 'button';
    b.textContent = label;
    if (className) b.className = className;
    if (aria) b.setAttribute('aria-label', aria);
    b.addEventListener('click', act);
    pad.append(b);
  };
  for (const d of ['1', '2', '3', '4', '5', '6', '7', '8', '9']) key(d, '', null, () => put(d));
  key('Clear', 'kw-x', L.clear, () => entry.clear());
  key('0', '', null, () => put('0'));
  key('⌫', 'kw-x', L.erase, () => entry.erase());

  const foot = doc.createElement('div');
  foot.className = 'kw-foot';
  const skip = doc.createElement('button');
  skip.type = 'button';
  skip.textContent = L.notNow;
  skip.addEventListener('click', () => options.onSkip());
  const again = doc.createElement('button');
  again.type = 'button';
  again.textContent = L.startOver;
  again.addEventListener('click', () => entry.back());
  foot.append(again, skip);

  root.append(style, title, lead, ring, say, form, pad, foot);
  container.append(root);

  let last: PinEntryState | undefined;
  let finished = false;
  let saving = false;
  let gone = false;
  // The pad and both buttons stand still while onDone runs, so "Not now" cannot answer a save in flight. The field is
  // read-only from the match on rather than disabled: a password manager skips a disabled field.
  const hold = (on: boolean): void => {
    for (const control of root.querySelectorAll('button')) control.disabled = on;
    root.setAttribute('aria-busy', String(on));
  };
  const sentence = (s: PinEntryState): string =>
    s.stage === 'done' ? L.matched : s.weak ? L.weak : s.mismatch ? L.mismatch : s.stage === 'first' ? L.choose(s.digits, s.length) : L.again(s.digits, s.length);
  const draw = (s: PinEntryState): void => {
    again.hidden = s.stage !== 'repeat';
    // A stage change, a refused PIN, a mismatch, Clear, delete and Start over all leave fewer digits than were typed.
    if (s.stage !== 'done' && typed.length > s.digits) typed = typed.slice(0, s.digits);
    if (field.value !== typed) field.value = typed;
    field.readOnly = s.stage === 'done';
    fieldName.textContent = s.stage === 'first' ? L.pinField : L.pinFieldRepeat;
    title.textContent = s.stage === 'first' ? L.titleFirst : s.stage === 'repeat' ? L.titleRepeat : L.titleDone;
    lead.textContent = s.stage === 'first' ? L.leadFirst : s.stage === 'repeat' ? L.leadRepeat : saving ? L.leadSaving : L.leadSet;
    const set = (c: SVGCircleElement, radius: number, fraction: number): void =>
      c.setAttribute('stroke-dashoffset', String(2 * Math.PI * radius * (1 - fraction)));
    set(outer, OUTER, s.outer);
    set(inner, INNER, s.inner);
    ring.classList.toggle('kw-done', s.stage === 'done');
    dots.replaceChildren(
      ...Array.from({ length: s.length }, (_, i) => {
        const dot = doc.createElement('i');
        if (i < s.digits || s.stage === 'done') dot.className = 'kw-on';
        return dot;
      }),
    );
    say.textContent = saving ? L.saving : sentence(s);
    if ((s.mismatch || s.weak) && !(last?.mismatch || last?.weak)) {
      ring.classList.remove('kw-shake');
      void ring.getBoundingClientRect();
      ring.classList.add('kw-shake');
    }
    last = s;
  };
  // requestSubmit is missing before Safari 16, where the submit event alone is what a manager listens for; a failure
  // here must never keep the PIN from onDone.
  const submitForm = (): void => {
    try {
      if (typeof form.requestSubmit === 'function') form.requestSubmit();
      else form.dispatchEvent(new (doc.defaultView?.Event ?? Event)('submit', { bubbles: true, cancelable: true }));
    } catch {
      // The PIN is taken already; the app still gets it.
    }
  };
  // Browsers that do not know method="dialog" fall back to GET, which would put the PIN in the address; a script's
  // form.submit() raises no event to stop, so it is routed to the stoppable submit event instead.
  Object.defineProperty(form, 'submit', { value: submitForm, writable: true, configurable: true });
  const stop = entry.subscribe((s) => {
    const starting = s.stage === 'done' && !finished;
    if (starting) saving = true;
    draw(s);
    if (!starting) return;
    finished = true;
    const pin = entry.take();
    if (pin === null) return;
    // The manager reads the field when the form is submitted, so the PIN stays in it until the screen goes.
    submitForm();
    const saved = (): void => {
      if (gone) return;
      saving = false;
      hold(false);
      draw(entry.state());
    };
    const failed = (error: unknown): void => {
      options.onError?.(error);
      finished = false;
      saving = false;
      entry.reset();
      if (gone) return;
      hold(false);
      say.textContent = L.failed;
    };
    hold(true);
    try {
      Promise.resolve(options.onDone({ pin })).then(saved, failed);
    } catch (error) {
      failed(error);
    }
  });
  draw(entry.state());

  // Typing, paste, dictation and autofill all arrive as a new value: keep the digits, say what was left out, and run
  // them through the entry as if they were pressed.
  field.addEventListener('input', () => {
    const length = entry.state().length;
    const digits = field.value.replace(/[^0-9]/g, '');
    const refused = digits.length !== field.value.length;
    if (entry.state().stage === 'done') {
      field.value = typed;
      return;
    }
    entry.clear();
    typed = '';
    for (const digit of digits.slice(0, length)) put(digit);
    // put() may have emptied the field for the next stage; otherwise it holds exactly the kept digits.
    if (field.value !== typed) field.value = typed;
    if (refused) say.textContent = L.digitsOnly;
  });
  // A submit that the screen did not start itself (Enter in the field) has nothing to send: the PIN completes by length.
  form.addEventListener('submit', (event) => event.preventDefault());

  const onKey = (event: KeyboardEvent): void => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    // Digits typed into any field on the page belong to that field. No `instanceof HTMLElement`: the screen must run
    // where that global is not the document's own class.
    if ((event.target as Element | null)?.closest?.(TYPING)) return;
    if (event.key === 'Backspace') entry.erase();
    else if (/^[0-9]$/.test(event.key)) put(event.key);
    else return;
    event.preventDefault();
  };
  doc.addEventListener('keydown', onKey);

  return {
    destroy() {
      gone = true;
      doc.removeEventListener('keydown', onKey);
      stop();
      entry.clear();
      entry.back();
      typed = '';
      field.value = '';
      root.remove();
    },
  };
}
