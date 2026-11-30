/**
 * Sealed names and bodies as a store hands them back. Nothing but `sealBody`'s own output for the same path, time and
 * counter opens; a name opens to at most one path, and a path's name opens back to it.
 */
import { gcmsiv } from '@noble/ciphers/aes.js';
import { b64url, fields, fromB64url } from '../../../src/bytes.js';
import { isClearPath, openBody, openName, sealBody, sealKeysOf, sealName } from '../../../src/sealed.js';
import { Input, Seed, expect, hexOf, vectors } from '../input.js';

const keys = sealKeysOf(hexOf('202122232425262728292a2b2c2d2e2f303132333435363738393a3b3c3d3e3f'));
const PATH = 'player/%4Aazz';
const AT = 1767225600000;

export async function fuzz(data: Uint8Array): Promise<void> {
  const k = await keys;
  const input = new Input(data);
  const mode = input.byte() % 5;
  if (mode === 0) {
    // Raw bytes for a body, under a path and time the fuzzer also picks.
    const path = input.text();
    const at = input.byte() === 0 ? AT : input.u16();
    await openBody(k, path, input.rest(), at);
  } else if (mode === 1) {
    // Raw text for a name. Only a key holder's names open, and a current one is the name of the path it opens to.
    const text = input.restText();
    const opened = await openName(k, text);
    if (opened && !opened.legacy) expect(b64url(fromB64url(text)) === (await sealName(k, opened.path)), 'a name opened that is not the name of its path');
  } else if (mode === 2) {
    // Any plaintext under the name key, as a key holder could write: the padding check is what reads it.
    const plain = input.rest();
    const opened = await openName(k, b64url(gcmsiv(k.name, new Uint8Array(12), fields('name', 2)).encrypt(plain)));
    if (opened) expect(!opened.legacy && (await openName(k, await sealName(k, opened.path)))?.path === opened.path, 'a name opened to a path whose own name opens elsewhere');
  } else if (mode === 3) {
    // A path's name opens back to the path, and is never one a sealed store keeps clear.
    const path = input.restText();
    const name = await sealName(k, path);
    expect(!isClearPath(name), `the name of ${JSON.stringify(path)} is a clear path`);
    expect((await openName(k, name))?.path === path, `the name of ${JSON.stringify(path)} does not open back to it`);
  } else {
    // A real body, changed anywhere: only the untouched bytes open.
    const counter = input.u16();
    const body = await sealBody(k, PATH, input.part(), AT, counter, new Uint8Array(12));
    const flips = input.rest();
    const changed = body.slice();
    for (let i = 0; i + 1 < flips.length; i += 2) {
      const at = flips[i]! % changed.length;
      changed[at] = changed[at]! ^ flips[i + 1]!;
    }
    const opened = await openBody(k, PATH, changed, AT);
    const same = changed.every((b, i) => b === body[i]);
    expect(same ? opened?.counter === counter : opened === null, 'a changed body opened, or an untouched one did not');
  }
}

export async function seeds(): Promise<Uint8Array[]> {
  const v = await vectors<{ names: { path: string; sealed: string }[]; bodies: { path: string; modifiedAt: number; sealed: string }[]; negative: { path: string; sealed: string }[]; unCounted: { sealed: string } }>('sealed');
  return [
    ...v.bodies.map((b) => new Seed().byte(0).part(b.path).byte(0).rest(hexOf(b.sealed))),
    ...v.negative.map((b) => new Seed().byte(0).part(b.path).byte(0).rest(hexOf(b.sealed))),
    new Seed().byte(0).part(PATH).byte(0).rest(hexOf(v.unCounted.sealed)),
    ...v.names.map((n) => new Seed().byte(1).rest(n.sealed)),
    new Seed().byte(2).rest(Uint8Array.from([...Buffer.from(PATH), 0x80, ...new Uint8Array(18)])),
    ...v.names.map((n) => new Seed().byte(3).rest(n.path)),
    new Seed().byte(4).u16(7).part('{"tracks":[1,2,3]}').rest(Uint8Array.of(0, 1, 40, 0x80)),
  ];
}
