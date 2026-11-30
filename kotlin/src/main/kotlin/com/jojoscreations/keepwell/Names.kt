/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
package com.jojoscreations.keepwell

/** Document, stream and app folder names, as SPEC.md "File names" and "Account folder" define them. */
public object Names {
    /** The longest file name a document may take, in characters after encoding. */
    public const val MAX_FILE_NAME: Int = 235

    /** The longest folder name a stream may take, in characters after encoding. */
    public const val MAX_STREAM_NAME: Int = 128

    private const val PLAIN = "abcdefghijklmnopqrstuvwxyz0123456789-!~'()"
    private val RESERVED_FILE = Regex("^(con|prn|aux|nul|com[0-9]|lpt[0-9]|forms)$", RegexOption.IGNORE_CASE)
    private val FOLDER = Regex("^[a-z0-9][a-z0-9-]{0,62}$")
    private val RESERVED_FOLDERS = setOf("tombstones", "keys", "pairing", "devices", "streams", "members", "areas", "moved", "pool", "files", "files-list", "forms")
    private val DEVICE_NAME = Regex("^(con|prn|aux|nul|com[0-9]|lpt[0-9])$")

    /**
     * The file name for a document or stream name, with no length check. Every UTF-8 byte but lowercase letters,
     * digits and `- ! ~ ' ( )` is percent-encoded, which is steps 1 and 2 of the spec in one pass.
     */
    public fun fileOf(name: String): String {
        if (!Bytes.isWellFormed(name)) throw KeepwellException("invalid-name", "a name holds a lone UTF-16 surrogate")
        val out = StringBuilder()
        for (b in Bytes.utf8(name)) {
            val c = (b.toInt() and 0xff).toChar()
            if (c in PLAIN) out.append(c) else out.append('%').append("%02X".format(b.toInt() and 0xff))
        }
        val file = out.toString()
        return if (RESERVED_FILE.matches(file)) "%" + "%02X".format(file[0].code) + file.substring(1) else file
    }

    /** A document's file name, refusing an empty name and one longer than [MAX_FILE_NAME] once encoded. */
    public fun documentFileOf(name: String): String {
        if (name.isEmpty()) throw KeepwellException("invalid-name", "a document needs a name")
        val file = fileOf(name)
        if (file.length > MAX_FILE_NAME) throw KeepwellException("invalid-name", "the name is ${file.length} characters once encoded, over $MAX_FILE_NAME")
        return file
    }

    /** The name a file name stands for, or null when it is not valid percent-encoded UTF-8. */
    public fun nameOf(file: String): String? {
        val bytes = java.io.ByteArrayOutputStream()
        var i = 0
        while (i < file.length) {
            val c = file[i]
            if (c == '%') {
                if (i + 2 >= file.length) return null
                val digits = file.substring(i + 1, i + 3)
                // toIntOrNull takes a sign, which decodeURIComponent refuses.
                if (!digits.all { it in "0123456789abcdefABCDEF" }) return null
                val v = digits.toInt(16)
                bytes.write(v)
                i += 3
            } else {
                val end = file.indexOf('%', i).let { if (it < 0) file.length else it }
                bytes.write(Bytes.utf8(file.substring(i, end)))
                i = end
            }
        }
        val decoder = Charsets.UTF_8.newDecoder()
            .onMalformedInput(java.nio.charset.CodingErrorAction.REPORT)
            .onUnmappableCharacter(java.nio.charset.CodingErrorAction.REPORT)
        return try {
            decoder.decode(java.nio.ByteBuffer.wrap(bytes.toByteArray())).toString()
        } catch (_: java.nio.charset.CharacterCodingException) {
            null
        }
    }

    /** True for a name an app folder may take. */
    public fun isAppFolder(name: String): Boolean = FOLDER.matches(name) && name !in RESERVED_FOLDERS && !DEVICE_NAME.matches(name)

    /** `streams/<stream>/` for a stream name, refusing an empty one and one over [MAX_STREAM_NAME] once encoded. */
    public fun streamFolder(stream: String): String {
        if (stream.isEmpty()) throw KeepwellException("invalid-name", "a stream needs a name")
        val file = fileOf(stream)
        if (file.length > MAX_STREAM_NAME) throw KeepwellException("invalid-name", "the stream name is ${file.length} characters as a folder name, over $MAX_STREAM_NAME")
        return "streams/$file/"
    }
}
