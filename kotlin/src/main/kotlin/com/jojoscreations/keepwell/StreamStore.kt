/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
package com.jojoscreations.keepwell

/** One app folder's streams in an account: this device appends to its own folder and reads every device's. */
public class StreamStore(
    private val account: SealedAccount,
    private val appFolder: String,
    deviceId: String,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val device = deviceId.lowercase()

    init {
        require(Names.isAppFolder(appFolder)) { "$appFolder is not an app folder name" }
    }

    private fun full(chunk: StreamChunk) = "$appFolder/${chunk.path}"

    /** Appends each content as an encrypted chunk under `key`; the same content twice is one chunk. */
    public fun append(stream: String, contents: List<ByteArray>, key: ByteArray): List<StreamChunk> {
        val keys = StreamKeys.of(key)
        val at = now()
        val chunks = contents.map { content ->
            val chunk = StreamChunk(stream, device, ChunkKind.INCREMENTAL, Streams.chunkHash(content, keys), at)
            chunk to Streams.seal(keys, stream, ChunkKind.INCREMENTAL, content, device)
        }.distinctBy { it.first.hash }
        account.createAll(chunks.map { (c, bytes) -> full(c) to bytes }, at)
        return chunks.map { it.first }
    }

    /** Every chunk of `stream`, from every device. */
    public fun list(stream: String): List<StreamChunk> {
        val prefix = "$appFolder/"
        return account.list().mapNotNull { (path, at) -> if (path.startsWith(prefix)) Streams.parse(stream, path.substring(prefix.length), at) else null }
    }

    /** Each chunk's content, null for one replaced since it was listed. Throws `unreadable` for one that does not open. */
    public fun read(chunks: List<StreamChunk>, key: ByteArray): List<ByteArray?> {
        val keys = StreamKeys.of(key)
        return chunks.map { chunk ->
            val file = account.read(full(chunk)) ?: return@map null
            Streams.read(chunk, file.bytes, keys)
                ?: throw KeepwellException("unreadable", "${full(chunk)} does not hold the chunk its name says, or the key is wrong")
        }
    }
}
