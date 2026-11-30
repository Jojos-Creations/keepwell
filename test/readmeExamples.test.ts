/** A README example is compiled against the source, so an example that does not type-check fails the gate. */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('..', import.meta.url));
const readme = readFileSync(join(root, 'README.md'), 'utf8');

/** The TypeScript blocks of the README that contain `marker`. */
const blocks = (marker: string): string[] => [...readme.matchAll(/```ts\n([\s\S]*?)```/g)].map((m) => m[1] ?? '').filter((b) => b.includes(marker));

/** What `source` fails to compile with, as messages; empty when it compiles. */
function errorsOf(source: string): string[] {
  const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(join(root, 'tsconfig.json'), ts.sys.readFile).config, ts.sys, root);
  const options = { ...parsed.options, noEmit: true };
  const file = join(root, 'test', 'readme-example.virtual.ts');
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const readFile = host.readFile.bind(host);
  host.getSourceFile = (name, ...rest) => (name === file ? ts.createSourceFile(name, source, options.target ?? ts.ScriptTarget.ES2022) : getSourceFile(name, ...rest));
  host.fileExists = (name) => name === file || fileExists(name);
  host.readFile = (name) => (name === file ? source : readFile(name));
  const program = ts.createProgram([file], options, host);
  return ts.getPreEmitDiagnostics(program).map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n'));
}

// What the example leaves to the app: a signed-in `sync`, a library's `hashWasm`, and the app's own values.
const PRELUDE = `import { createLockedSpace, readLockedCard, sealLockedSpace, unlockLockedSpace } from '../src/index.js';
import type { Sync, SyncArgon2id } from '../src/index.js';
declare const sync: Sync;
declare const hashWasm: { argon2id(options: Record<string, unknown>): Promise<Uint8Array> };
declare const hardwareKey: Parameters<Sync['enableBiometricUnlock']>[0];
declare const pin: string;
declare const spaceId: string;
declare const body: Uint8Array;
declare const doc: { bytes: Uint8Array };
declare const name: string;
export {};
`;

test('the locked space example compiles against the source', () => {
  const [example] = blocks('sealLockedSpace(open.space');
  assert.ok(example, 'the README still has the locked space example');
  assert.deepEqual(errorsOf(PRELUDE + example), []);
});

test('the check sees a wrong example: the locked card passed where its numbers are expected', () => {
  const [example] = blocks('sealLockedSpace(open.space');
  const wrong = (example ?? '').replace('card: card.card', 'card');
  assert.notEqual(wrong, example, 'the example had the text the control changes');
  const errors = errorsOf(PRELUDE + wrong);
  assert.ok(errors.length > 0 && errors.some((e) => /not assignable/.test(e)), errors.join('; '));
});
