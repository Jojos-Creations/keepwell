/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
package com.jojoscreations.keepwell

/** Which part of a stream a chunk is. */
public enum class ChunkKind(public val folder: String) {
    INCREMENTAL("incremental"),
    SNAPSHOT("snapshot");

    public companion object {
        public fun of(folder: String): ChunkKind? = entries.firstOrNull { it.folder == folder }
    }
}

/** One file of a stream, named by its content. */
public data class StreamChunk(
    val stream: String,
    /** The writer's device id, lowercased, as its folder is named. */
    val device: String,
    val kind: ChunkKind,
    /** 64 lowercase hex digits: SHA-256 of the content, or its HMAC under the stream's name key when encrypted. */
    val hash: String,
    /** Epoch ms the chunk was written, by its writer's clock. */
    val modifiedAt: Long,
) {
    /** The chunk's path inside its app folder. */
    public val path: String get() = "${Names.streamFolder(stream)}$device/${kind.folder}/$hash"
}

/** A stream key's two subkeys, so encryption and naming never share a key. */
public class StreamKeys private constructor(internal val seal: ByteArray, internal val name: ByteArray) {
    public companion object {
        /** The subkeys of a 32-byte stream key. */
        public fun of(key: ByteArray): StreamKeys {
            require(key.size == 32) { "a stream key is 32 bytes, not ${key.size}" }
            return StreamKeys(Bytes.hkdf(key, "keepwell stream v1 seal"), Bytes.hkdf(key, "keepwell stream v1 name"))
        }
    }
}

/** Stream chunks as SPEC.md "Streams" defines them: their names, their paths and the encrypted envelope. */
public object Streams {
    private val MAGIC = byteArrayOf(0x4b, 0x57, 0x53)
    private const val BOUND: Byte = 2
    private const val UNBOUND: Byte = 1
    private const val NONCE = 12
    private const val HEADER = 4
    private val HASH = Regex("^[0-9a-f]{64}$")

    /** A chunk's name: SHA-256 of its content, or the HMAC under the name key when the stream is encrypted. */
    public fun chunkHash(content: ByteArray, keys: StreamKeys?): String =
        Bytes.hex(if (keys == null) Bytes.sha256(content) else Bytes.hmacSha256(keys.name, content))

    private fun aad(stream: String, kind: ChunkKind, device: String?): ByteArray =
        Bytes.utf8(if (device == null) "$stream\n${kind.folder}" else "$stream\n${kind.folder}\n$device")

    /** The version 2 envelope for `device`'s folder, under a fresh nonce unless one is given for the spec vectors. */
    public fun seal(keys: StreamKeys, stream: String, kind: ChunkKind, content: ByteArray, device: String, nonce: ByteArray = Random.bytes(NONCE)): ByteArray {
        require(nonce.size == NONCE) { "a nonce is $NONCE bytes" }
        val body = Bytes.aesGcmSeal(keys.seal, nonce, content, aad(stream, kind, device.lowercase()))
        return MAGIC + byteArrayOf(BOUND) + nonce + body
    }

    /** The content of an encrypted chunk, version 2 or the version 1 that 0.2 wrote, or null when it does not open. */
    public fun open(keys: StreamKeys, chunk: StreamChunk, bytes: ByteArray): ByteArray? {
        if (bytes.size < HEADER + NONCE + 16) return null
        if ((0 until 3).any { bytes[it] != MAGIC[it] }) return null
        val version = bytes[3]
        if (version != BOUND && version != UNBOUND) return null
        val nonce = bytes.copyOfRange(HEADER, HEADER + NONCE)
        val device = if (version == BOUND) chunk.device else null
        return Bytes.aesGcmOpen(keys.seal, nonce, bytes.copyOfRange(HEADER + NONCE, bytes.size), aad(chunk.stream, chunk.kind, device))
    }

    /**
     * The content of a chunk read from its file, checked against its name as a reader must, or null when the file does
     * not hold what the name says or the key is wrong.
     */
    public fun read(chunk: StreamChunk, bytes: ByteArray, keys: StreamKeys?): ByteArray? {
        val content = if (keys == null) bytes else open(keys, chunk, bytes) ?: return null
        return if (chunkHash(content, keys) == chunk.hash) content else null
    }

    /**
     * The chunk a listed path inside an app folder stands for, when it lies in `stream`'s folder. Dropbox lowercases
     * folder names in a listing, so the folder matches without case.
     */
    public fun parse(stream: String, path: String, modifiedAt: Long): StreamChunk? {
        val folder = Names.streamFolder(stream)
        if (!path.lowercase().startsWith(folder.lowercase())) return null
        val parts = path.substring(folder.length).split('/')
        if (parts.size != 3) return null
        val (device, kindName, hash) = parts
        val kind = ChunkKind.of(kindName) ?: return null
        if (device.isEmpty() || !HASH.matches(hash)) return null
        return StreamChunk(stream, device.lowercase(), kind, hash, modifiedAt)
    }
}
