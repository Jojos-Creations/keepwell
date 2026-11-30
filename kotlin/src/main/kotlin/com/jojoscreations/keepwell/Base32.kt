/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
package com.jojoscreations.keepwell

/** Crockford's base32 as pairing and recovery codes use it: no I, L, O or U, so a code typed from a screen has no look-alikes. */
public object Base32 {
    private const val ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

    public fun encode(bytes: ByteArray): String {
        var bits = 0
        var value = 0
        val out = StringBuilder()
        for (b in bytes) {
            value = (value shl 8) or (b.toInt() and 0xff)
            bits += 8
            while (bits >= 5) {
                out.append(ALPHABET[(value ushr (bits - 5)) and 31])
                bits -= 5
            }
            value = value and ((1 shl bits) - 1)
        }
        if (bits > 0) out.append(ALPHABET[(value shl (5 - bits)) and 31])
        return out.toString()
    }

    /** Groups of four joined by dashes, as a code is shown. */
    public fun group(code: String): String = code.chunked(4).joinToString("-")

    /**
     * Reads a code as typed: any case, dashes and spaces ignored, I and L read as 1 and O as 0. Null when it is not
     * exactly `length` bytes or its padding bits are not zero, so each byte string has exactly one code.
     */
    public fun decode(code: String, length: Int): ByteArray? {
        val clean = code.uppercase().filter { it != '-' && it !in Bytes.JS_SPACES }.replace(Regex("[IL]"), "1").replace('O', '0')
        if (clean.length != (length * 8 + 4) / 5) return null
        val out = ByteArray(length)
        var bits = 0
        var value = 0
        var at = 0
        for (ch in clean) {
            val v = ALPHABET.indexOf(ch)
            if (v < 0) return null
            value = ((value shl 5) or v) and 0xffff
            bits += 5
            if (bits >= 8) {
                if (at < length) out[at++] = ((value ushr (bits - 8)) and 255).toByte()
                bits -= 8
            }
        }
        if ((value and ((1 shl bits) - 1)) != 0) return null
        return out
    }
}
