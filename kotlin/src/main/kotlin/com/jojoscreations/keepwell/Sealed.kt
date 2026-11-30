/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
package com.jojoscreations.keepwell

import org.bouncycastle.crypto.engines.AESEngine
import org.bouncycastle.crypto.modes.GCMSIVBlockCipher
import org.bouncycastle.crypto.params.AEADParameters
import org.bouncycastle.crypto.params.KeyParameter
import java.nio.ByteBuffer

/** An opened sealed body: its bytes, and its counter, which is null for a body sealed before counters. */
public class OpenedBody(public val bytes: ByteArray, public val counter: Long?)

/** Tiamat Drive's sealed names and bodies under the account key, as SPEC.md "Tiamat Drive" defines them. */
public class SealedStore private constructor(private val name: ByteArray, private val body: ByteArray) {
    public companion object {
        private const val NAME_BLOCK = 32
        private const val NAME_VERSION = 2
        private const val COUNTED: Byte = 3
        private const val UNCOUNTED: Byte = 1
        private const val COUNTED_HEADER = 1 + 8 + 12
        private const val UNCOUNTED_HEADER = 1 + 12
        private val CLEAR = Regex(
            "^(keys/account\\.json|keys/recovery\\.sealed|keys/retired/[0-9a-f]{32}\\.json|keys/handover/[0-9a-f]{32}/[a-z0-9_-]{1,64}\\.json|" +
                "pairing/(invite-)?[0-9a-f]{16}\\.(req|grant)|keys/files-key\\.json|files-list/[0-9a-f]{32}|files/[0-9a-f]{32}/(head|[0-9a-f]{32}/(index|\\d{1,9}\\.[0-9a-f]{32})))$",
        )
        private val CHUNK = Regex("^([^/]+/)?streams/[^/]+/[^/]+/(incremental|snapshot)/[0-9a-f]{64}$")

        /** The sealing keys of an account key. */
        public fun of(accountKey: ByteArray): SealedStore =
            SealedStore(Bytes.hkdf(accountKey, "keepwell sealed v2 name"), Bytes.hkdf(accountKey, "keepwell sealed v1 body"))

        /** True for an account-level path the store keeps under its own name with its body unchanged. */
        public fun isClear(path: String): Boolean = CLEAR.matches(path)

        /** True for a path whose body carries a counter that is checked: everything but stream chunks. */
        public fun isCounted(path: String): Boolean = !CHUNK.matches(path)
    }

    private fun siv(encrypt: Boolean, input: ByteArray): ByteArray {
        val cipher = GCMSIVBlockCipher(AESEngine.newInstance())
        cipher.init(encrypt, AEADParameters(KeyParameter(name), 128, ByteArray(12), Bytes.fields("name", NAME_VERSION)))
        val out = ByteArray(cipher.getOutputSize(input.size))
        val n = cipher.processBytes(input, 0, input.size, out, 0)
        return out.copyOf(n + cipher.doFinal(out, n))
    }

    /** The store's name for a path: deterministic, so a client finds a file without listing. */
    public fun sealName(path: String): String {
        val raw = Bytes.utf8(path)
        val padded = ByteArray(((raw.size + 1 + NAME_BLOCK - 1) / NAME_BLOCK) * NAME_BLOCK)
        raw.copyInto(padded)
        padded[raw.size] = 0x80.toByte()
        return Bytes.b64url(siv(true, padded))
    }

    /** The path a sealed name stands for, or null for a name this key did not seal (or a 0.4 name, which the desktop moves). */
    public fun openName(sealed: String): String? {
        val bytes = Bytes.fromB64url(sealed) ?: return null
        if (bytes.size % NAME_BLOCK != 16) return null
        val padded = try {
            siv(false, bytes)
        } catch (_: Exception) {
            return null
        }
        val end = padded.indexOfLast { it == 0x80.toByte() }
        if (end < 0 || (end + 1 until padded.size).any { padded[it] != 0.toByte() }) return null
        val decoder = Charsets.UTF_8.newDecoder()
            .onMalformedInput(java.nio.charset.CodingErrorAction.REPORT)
            .onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT)
        return try {
            decoder.decode(ByteBuffer.wrap(padded, 0, end)).toString()
        } catch (_: java.nio.charset.CharacterCodingException) {
            null
        }
    }

    /** A body for `path`, bound to its path, edit time and counter; a fresh nonce unless one is given for the spec vectors. */
    public fun sealBody(path: String, bytes: ByteArray, modifiedAt: Long, counter: Long, nonce: ByteArray = Random.bytes(12)): ByteArray {
        require(counter >= 0 && counter <= 9007199254740991L) { "a sealed body's counter is a whole number up to 2^53 - 1" }
        val box = Bytes.aesGcmSeal(body, nonce, bytes, Bytes.fields("body", COUNTED.toInt(), path, modifiedAt, counter))
        return ByteBuffer.allocate(COUNTED_HEADER + box.size).put(COUNTED).putLong(counter).put(nonce).put(box).array()
    }

    /** The body's bytes and counter, or null when it does not open for this path and edit time. */
    public fun openBody(path: String, bytes: ByteArray, modifiedAt: Long): OpenedBody? {
        if (bytes.isEmpty()) return null
        val counted = bytes[0] == COUNTED
        if (!counted && bytes[0] != UNCOUNTED) return null
        val header = if (counted) COUNTED_HEADER else UNCOUNTED_HEADER
        if (bytes.size < header + 16) return null
        val counter = if (counted) ByteBuffer.wrap(bytes, 1, 8).long else null
        if (counter != null && (counter < 0 || counter > 9007199254740991L)) return null
        val aad = if (counter == null) Bytes.fields("body", UNCOUNTED.toInt(), path, modifiedAt) else Bytes.fields("body", COUNTED.toInt(), path, modifiedAt, counter)
        val opened = Bytes.aesGcmOpen(body, bytes.copyOfRange(header - 12, header), bytes.copyOfRange(header, bytes.size), aad) ?: return null
        return OpenedBody(opened, counter)
    }
}
