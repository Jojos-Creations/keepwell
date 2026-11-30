/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
package com.jojoscreations.keepwell

import java.nio.ByteBuffer
import java.security.MessageDigest
import java.util.Base64
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec
import org.bouncycastle.crypto.digests.SHA256Digest
import org.bouncycastle.crypto.generators.HKDFBytesGenerator
import org.bouncycastle.crypto.params.HKDFParameters

/** Encodings and primitives every part of the folder format is built from, as SPEC.md uses them. */
public object Bytes {
    /** Lowercase hex. */
    public fun hex(bytes: ByteArray): String = bytes.joinToString("") { "%02x".format(it.toInt() and 0xff) }

    /** Bytes from hex of either case; throws on an odd length or a non-hex digit. */
    public fun fromHex(text: String): ByteArray {
        require(text.length % 2 == 0 && text.all { it in "0123456789abcdefABCDEF" }) { "hex is an even number of hex digits" }
        return ByteArray(text.length / 2) { i -> text.substring(i * 2, i * 2 + 2).toInt(16).toByte() }
    }

    /** Base64url without padding, as every binary field in a JSON file is written. */
    public fun b64url(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

    private const val B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

    /**
     * Bytes from base64url or standard base64, padded or not, or null for text that is neither. It reads text as
     * keepwell's TypeScript does (the browser's `atob`): ASCII whitespace is skipped and stray low bits in the last
     * character are dropped, because codes and tags already in use were written that way.
     */
    public fun fromB64url(text: String): ByteArray? {
        var s = text.filter { it !in "\t\n\u000c\r " }.replace('-', '+').replace('_', '/')
        if (s.length % 4 == 0) s = s.removeSuffix("=").removeSuffix("=")
        if (s.length % 4 == 1 || !s.all { it in B64 }) return null
        // Clear the low bits a short last group does not use, so the decoder sees canonical text.
        val unused = when (s.length % 4) { 2 -> 0x0f; 3 -> 0x03; else -> 0 }
        if (unused != 0) s = s.dropLast(1) + B64[B64.indexOf(s.last()) and unused.inv()]
        return Base64.getDecoder().decode(s)
    }

    /** Every character JavaScript's `\s` matches, which a pasted code may hold and keepwell's TypeScript drops. */
    public const val JS_SPACES: String =
        "\t\n\u000b\u000c\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"

    public fun utf8(text: String): ByteArray = text.toByteArray(Charsets.UTF_8)

    /** True when `text` holds no lone UTF-16 surrogate, so its UTF-8 is exact rather than a replacement. */
    public fun isWellFormed(text: String): Boolean {
        var i = 0
        while (i < text.length) {
            val c = text[i]
            if (Character.isHighSurrogate(c)) {
                if (i + 1 >= text.length || !Character.isLowSurrogate(text[i + 1])) return false
                i += 2
                continue
            }
            if (Character.isLowSurrogate(c)) return false
            i++
        }
        return true
    }

    /** MAC input: each field as a 4-byte big-endian length then its UTF-8, so no field's content can move a boundary. */
    public fun fields(vararg parts: Any): ByteArray {
        val encoded = parts.map { utf8(it.toString()) }
        val out = ByteBuffer.allocate(encoded.sumOf { 4 + it.size })
        for (b in encoded) {
            out.putInt(b.size)
            out.put(b)
        }
        return out.array()
    }

    public fun sha256(bytes: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(bytes)

    public fun hmacSha256(key: ByteArray, data: ByteArray): ByteArray {
        val mac = Mac.getInstance("HmacSHA256")
        mac.init(SecretKeySpec(key, "HmacSHA256"))
        return mac.doFinal(data)
    }

    /** Constant-time comparison, for MACs. */
    public fun same(a: ByteArray, b: ByteArray): Boolean = MessageDigest.isEqual(a, b)

    /** HKDF-SHA-256 (RFC 5869), by Bouncy Castle. SPEC.md's default is an empty salt and 32 bytes out. */
    public fun hkdf(ikm: ByteArray, info: String, salt: ByteArray = ByteArray(0), length: Int = 32): ByteArray {
        val generator = HKDFBytesGenerator(SHA256Digest())
        generator.init(HKDFParameters(ikm, salt, utf8(info)))
        return ByteArray(length).also { generator.generateBytes(it, 0, length) }
    }

    /** AES-256-GCM with a 12-byte nonce; the result is the ciphertext then its 16-byte tag. */
    public fun aesGcmSeal(key: ByteArray, nonce: ByteArray, plain: ByteArray, aad: ByteArray): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
        cipher.updateAAD(aad)
        return cipher.doFinal(plain)
    }

    /** The plaintext, or null when the tag does not check. */
    public fun aesGcmOpen(key: ByteArray, nonce: ByteArray, sealed: ByteArray, aad: ByteArray): ByteArray? {
        if (sealed.size < 16) return null
        return try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(128, nonce))
            cipher.updateAAD(aad)
            cipher.doFinal(sealed)
        } catch (_: AEADBadTagException) {
            null
        }
    }
}
