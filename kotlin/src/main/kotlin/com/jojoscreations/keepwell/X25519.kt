/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
package com.jojoscreations.keepwell

import org.bouncycastle.crypto.hpke.HPKE
import org.bouncycastle.crypto.params.X25519PrivateKeyParameters
import org.bouncycastle.crypto.params.X25519PublicKeyParameters
import org.bouncycastle.crypto.AsymmetricCipherKeyPair

/** An X25519 key pair: a device key, or the key a pairing request is made with. */
public class X25519KeyPair private constructor(private val private: X25519PrivateKeyParameters) {
    /** The raw 32-byte public key. */
    public val publicKey: ByteArray get() = private.generatePublicKey().encoded

    /** The raw 32-byte private scalar, the JWK `d`, for the platform key store. */
    public val privateKey: ByteArray get() = private.encoded

    internal val pair: AsymmetricCipherKeyPair get() = AsymmetricCipherKeyPair(private.generatePublicKey(), private)

    public companion object {
        public fun generate(): X25519KeyPair = X25519KeyPair(X25519PrivateKeyParameters(java.security.SecureRandom()))

        /** The pair for a stored 32-byte private scalar. */
        public fun of(privateKey: ByteArray): X25519KeyPair {
            require(privateKey.size == 32) { "an X25519 private key is 32 bytes" }
            return X25519KeyPair(X25519PrivateKeyParameters(privateKey, 0))
        }
    }
}

/**
 * HPKE (RFC 9180) with DHKEM(X25519, HKDF-SHA256), HKDF-SHA256 and AES-256-GCM, single-shot, as SPEC.md "HPKE" uses
 * it. Only the recipient side is here: a phone opens what a paired device seals to it.
 */
public object Hpke {
    private const val ENC = 32

    private fun suite(mode: Byte) = HPKE(mode, HPKE.kem_X25519_SHA256, HPKE.kdf_HKDF_SHA256, HPKE.aead_AES_GCM256)

    /** Base mode: the plaintext, or null when `enc` is not a key or the message does not open. */
    public fun openBase(own: X25519KeyPair, enc: ByteArray, info: ByteArray, sealed: ByteArray, aad: ByteArray): ByteArray? {
        if (enc.size != ENC) return null
        return try {
            suite(HPKE.mode_base).open(enc, own.pair, info, aad, sealed, null, null, null)
        } catch (_: Exception) {
            null
        }
    }

    /** Auth mode: as [openBase], also proving the message came from the static key `from`. */
    public fun openAuth(own: X25519KeyPair, from: ByteArray, enc: ByteArray, info: ByteArray, sealed: ByteArray, aad: ByteArray): ByteArray? {
        if (enc.size != ENC || from.size != ENC) return null
        return try {
            suite(HPKE.mode_auth).open(enc, own.pair, info, aad, sealed, null, null, X25519PublicKeyParameters(from, 0))
        } catch (_: Exception) {
            null
        }
    }
}
