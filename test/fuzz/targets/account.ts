/**
 * What a device reads of the account from a store it does not trust and from what a person types: the account,
 * device and recovery files may hold anything, a grant any text, a code any characters. Each call resolves or rejects
 * with a `SyncError`.
 */
import { createSync, memoryKeyStore, memorySyncProvider } from '../../../src/index.js';
import { fromBase32, openGrant, readRosterEntry, sealGrant, splitInvite, toBase32 } from '../../../src/account.js';
import { deriveKeyPair } from '../../../src/hpke.js';
import { Input, Seed, expect, refusesOnlyWithSyncError } from '../input.js';

const NOW = 1_767_225_600_000;
const tokenFetch = (async () => Response.json({ access_token: 'a', refresh_token: 'r', expires_in: 3600 })) as typeof fetch;
const KEY = new Uint8Array(32).fill(3);
const SECRET = new Uint8Array(16).fill(4);
const REQUEST = '0011223344556677';

function deviceOn(provider: ReturnType<typeof memorySyncProvider>, kv: Map<string, string>, keys: Map<string, Uint8Array>) {
  const keyStore = memoryKeyStore();
  for (const [id, k] of keys) void keyStore.set(id, k);
  return { sync: createSync({ provider, kv: { get: async (k) => kv.get(k), set: async (k, v) => void kv.set(k, v) }, keyStore, redirectUri: 'https://app.example/cb', fetch: tokenFetch, now: () => NOW }), keyStore };
}

/** A store and a device set up on it, to copy for each input. */
const setUp = (async () => {
  const provider = memorySyncProvider();
  const kv = new Map<string, string>();
  const { sync, keyStore } = deviceOn(provider, kv, new Map());
  const url = new URL(await sync.signInUrl());
  await sync.finishSignIn(`https://app.example/cb?code=c&state=${url.searchParams.get('state')}`);
  await sync.setUpAccountKey('Mac');
  await sync.push({ name: 'doc', text: 'hello' });
  const own = await deriveKeyPair(new Uint8Array(32).fill(5));
  const snapshot = { files: new Map(provider.files), kv: new Map(kv), keys: new Map(keyStore.keys) };
  // A second device asks to pair; the first, kept unlocked, approves whatever the store then holds as its request.
  const other = deviceOn(provider, new Map(), new Map()).sync;
  const url2 = new URL(await other.signInUrl());
  await other.finishSignIn(`https://app.example/cb?code=c&state=${url2.searchParams.get('state')}`);
  const { code } = await other.requestPairing('Phone');
  const request = [...provider.files.keys()].find((n) => n.endsWith('.req'))!;
  return { ...snapshot, own, approver: { sync, provider, code, request, bytes: provider.files.get(request)!.bytes } };
})();

/**
 * A file's bytes as the store changes them: bytes flipped, JSON fields laid over the real ones, or replaced whole.
 * Flips and overlays start from this process's own files, so a seed means the same in every process.
 */
function changed(real: Uint8Array, input: Input): Uint8Array<ArrayBuffer> {
  const how = input.byte() % 3;
  const rest = input.rest();
  if (how === 0) {
    const out = new Uint8Array(real);
    for (let i = 0; i + 1 < rest.length && out.length > 0; i += 2) {
      const at = rest[i]! % out.length;
      out[at] = out[at]! ^ rest[i + 1]!;
    }
    return out;
  }
  if (how === 1) {
    try {
      const over: unknown = JSON.parse(new TextDecoder().decode(rest));
      const base: unknown = JSON.parse(new TextDecoder().decode(real));
      if (over !== null && typeof over === 'object' && base !== null && typeof base === 'object') return new TextEncoder().encode(JSON.stringify({ ...base, ...over }));
    } catch {}
  }
  return rest;
}

export async function fuzz(data: Uint8Array): Promise<void> {
  const { files, kv, keys, own, approver } = await setUp;
  const input = new Input(data);
  const mode = input.byte() % 5;
  if (mode === 0) {
    // One file of the account changed, removed or added by the store, then the device carries on.
    const provider = memorySyncProvider();
    const names = [...files.keys()].sort();
    for (const [name, f] of files) await provider.write('t', name, new Uint8Array(f.bytes), null, f.modifiedAt);
    const how = input.byte();
    const pick = names[how % names.length]!;
    const name = how >= 0xf0 ? input.text() : pick;
    const bytes = changed(provider.files.get(name)?.bytes ?? new Uint8Array(), input);
    if (how >= 0xe0 && how < 0xf0) await provider.remove('t', pick);
    else await provider.write('t', name, bytes, provider.files.get(name)?.rev ?? null, NOW);
    const { sync } = deviceOn(provider, new Map(kv), keys);
    await refusesOnlyWithSyncError(() => sync.status());
    await refusesOnlyWithSyncError(() => sync.pull());
    await refusesOnlyWithSyncError(() => sync.push({ name: 'doc', text: 'changed' }));
    await refusesOnlyWithSyncError(() => sync.devices());
    // A device that has not read the account yet, as after a restart with nothing kept.
    const fresh = deviceOn(provider, new Map([...kv].filter(([k]) => k.endsWith(':tokens'))), new Map()).sync;
    await refusesOnlyWithSyncError(() => fresh.status());
  } else if (mode === 1) {
    const text = input.restText();
    const n = text.length % 40;
    const bytes = fromBase32(text, n);
    if (bytes) expect(bytes.length === n && fromBase32(toBase32(bytes), n)?.every((b, i) => b === bytes[i]), 'a code that does not read back as itself');
    const invite = splitInvite(text);
    if (invite) expect(invite.joinCode.length === 10 && invite.secret.length === 16, 'an invite split into parts of the wrong size');
  } else if (mode === 2) {
    const opened = await openGrant(input.restText(), REQUEST, SECRET, own.privateKey);
    expect(opened === null || (opened.key.length === 32 && opened.vaultKey.length === 32), 'a grant opened to keys of the wrong size');
  } else if (mode === 4) {
    const { provider, sync, code, request } = approver;
    await provider.write('t', request, changed(approver.bytes, input), provider.files.get(request)?.rev ?? null, NOW);
    for (const name of [...provider.files.keys()].filter((n) => n.endsWith('.grant'))) await provider.remove('t', name);
    await refusesOnlyWithSyncError(() => sync.approvePairing(code));
  } else {
    const path = input.text();
    const entry = await readRosterEntry(path, input.rest(), KEY);
    if (entry) expect(path === `devices/${entry.id}.json`, 'a roster entry read under a path that is not its own');
  }
}

export async function seeds(): Promise<Uint8Array[]> {
  const { files, own } = await setUp;
  const names = [...files.keys()].sort();
  const grant = await sealGrant(KEY, new Uint8Array(32).fill(6), REQUEST, SECRET, own.publicKey);
  const device = names.find((n) => n.startsWith('devices/'))!;
  const fields = ['{"format":2}', '{"format":"1"}', '{"keyId":5}', '{"mac":"***"}', '{"retired":"x"}', '{"pin":{}}', '{"vaultId":null}', '{"pub":"***","keyMac":"***"}', '{"nonce":"***","sealed":"***"}'];
  return [
    ...names.flatMap((_n, i) => [new Seed().byte(0).byte(i).byte(0).rest(Uint8Array.of(0, 1, 9, 0x20)), new Seed().byte(0).byte(i).byte(2).rest('null'), ...fields.map((f) => new Seed().byte(0).byte(i).byte(1).rest(f))]),
    new Seed().byte(0).byte(0xe0).done(),
    new Seed().byte(0).byte(0xf0).part('keys/retired/00112233445566778899aabbccddeeff.json').byte(2).rest('{}'),
    new Seed().byte(1).rest('ABCD-EFGH-JK01-2345-6789-ABCD-EFGH-JKMN-PQ'),
    new Seed().byte(1).rest(toBase32(new Uint8Array(24).fill(1))),
    new Seed().byte(2).rest(grant),
    new Seed().byte(2).rest(JSON.stringify({ ...JSON.parse(grant), mac: '***' })),
    new Seed().byte(3).part(device).rest(files.get(device)!.bytes),
    new Seed().byte(4).byte(1).rest('{}'),
    new Seed().byte(4).byte(2).rest('null'),
    new Seed().byte(4).byte(0).rest(Uint8Array.of(30, 1)),
    ...['{"mac":"***"}', '{"devicePub":"***"}', '{"format":1}', '{"format":9}', '{"createdAt":"x"}', '{"requestId":"0000000000000000"}'].map((f) => new Seed().byte(4).byte(1).rest(f)),
  ];
}
