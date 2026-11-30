/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * Sealing to an X25519 public key with HPKE (RFC 9180): DHKEM(X25519, HKDF-SHA256), HKDF-SHA256 and AES-256-GCM.
 * Pairing grants, rotation handovers, home computer requests and file shares all seal through here.
 */
import { Aes256Gcm, CipherSuite, DhkemX25519HkdfSha256, HkdfSha256 } from '@hpke/core';

const suite = new CipherSuite({ kem: new DhkemX25519HkdfSha256(), kdf: new HkdfSha256(), aead: new Aes256Gcm() });

/** Bytes of `enc`, the sender's ephemeral public key. */
export const ENC_BYTES = 32;

const publicKey = (raw: Uint8Array) => suite.kem.importKey('raw', new Uint8Array(raw).buffer, true);

export interface SealOptions {
  /** The recipient's raw public key. */
  readonly to: Uint8Array;
  readonly info: Uint8Array;
  /** Auth mode: the sender's static private key, which the recipient checks against the public key it expects. */
  readonly from?: CryptoKey;
  /** A fixed ephemeral key pair, only for the spec vectors; a fresh one is made otherwise. */
  readonly ephemeral?: CryptoKeyPair;
}

/** A sender context: `enc` for the recipient, `seal` for its messages and `secret` for keys both sides derive. */
export async function sealTo(o: SealOptions): Promise<{ enc: Uint8Array<ArrayBuffer>; seal(plain: Uint8Array, aad: Uint8Array): Promise<Uint8Array<ArrayBuffer>>; secret(label: Uint8Array): Promise<Uint8Array<ArrayBuffer>> }> {
  const ctx = await suite.createSenderContext({ recipientPublicKey: await publicKey(o.to), info: o.info, ...(o.from ? { senderKey: o.from } : {}), ...(o.ephemeral ? { ekm: o.ephemeral } : {}) });
  return {
    enc: new Uint8Array(ctx.enc),
    seal: async (plain, aad) => new Uint8Array(await ctx.seal(new Uint8Array(plain), new Uint8Array(aad))),
    secret: async (label) => new Uint8Array(await ctx.export(new Uint8Array(label), 32)),
  };
}

export interface OpenOptions {
  /** This side's private key. */
  readonly own: CryptoKey;
  readonly enc: Uint8Array;
  readonly info: Uint8Array;
  /** Auth mode: the raw public key of the sender this side expects. */
  readonly from?: Uint8Array;
}

/** A recipient context, or null when `enc` or the sender's key is not a valid X25519 public key. */
export async function openFrom(o: OpenOptions): Promise<{ open(sealed: Uint8Array, aad: Uint8Array): Promise<Uint8Array | null>; secret(label: Uint8Array): Promise<Uint8Array<ArrayBuffer>> } | null> {
  if (o.enc.length !== ENC_BYTES) return null;
  let ctx: Awaited<ReturnType<typeof suite.createRecipientContext>>;
  try {
    ctx = await suite.createRecipientContext({ recipientKey: o.own, enc: new Uint8Array(o.enc), info: o.info, ...(o.from ? { senderPublicKey: await publicKey(o.from) } : {}) });
  } catch {
    return null;
  }
  return {
    async open(sealed, aad) {
      try {
        return new Uint8Array(await ctx.open(new Uint8Array(sealed), new Uint8Array(aad)));
      } catch {
        return null;
      }
    },
    secret: async (label) => new Uint8Array(await ctx.export(new Uint8Array(label), 32)),
  };
}

/** An X25519 key pair derived from `ikm` (RFC 9180 DeriveKeyPair), with its raw public key. */
export async function deriveKeyPair(ikm: Uint8Array): Promise<{ privateKey: CryptoKey; publicKey: Uint8Array<ArrayBuffer> }> {
  const pair = await suite.kem.deriveKeyPair(new Uint8Array(ikm));
  return { privateKey: pair.privateKey, publicKey: new Uint8Array(await suite.kem.serializePublicKey(pair.publicKey)) };
}
