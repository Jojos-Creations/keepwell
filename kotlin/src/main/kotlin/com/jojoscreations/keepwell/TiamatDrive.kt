/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
package com.jojoscreations.keepwell

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import java.net.URLEncoder

/** One object as the store lists it. */
public class StoreEntry(public val name: String, public val rev: String, public val size: Long, public val modifiedAt: Long)

/** One object's bytes, revision and edit time. */
public class StoreFile(public val bytes: ByteArray, public val rev: String, public val modifiedAt: Long)

/** A file for [TiamatDrive.batch]: created only when its name is free. */
public class NewFile(public val name: String, public val bytes: ByteArray, public val modifiedAt: Long)

/**
 * The Tiamat Drive store API (SPEC.md "Server API"), with raw object names: the account's files as the server holds
 * them, sealed or clear. [SealedAccount] seals and opens them.
 */
public class TiamatDrive(
    private val accessToken: () -> String,
    private val origin: String = "https://account.trytiamat.com",
    private val http: KeepwellHttp = UrlConnectionHttp(),
) {
    private companion object {
        const val BATCH_FILES = 100
        const val BATCH_BYTES = 10 * 1024 * 1024
        // `{"files":[` and `]}` around the entries.
        const val BATCH_OVERHEAD = 12
    }

    private val store get() = "$origin/v1/store"
    private fun objectUrl(name: String) = "$store/o/${URLEncoder.encode(name, "UTF-8").replace("+", "%20")}"
    private fun auth(extra: Map<String, String> = emptyMap()) = mapOf("Authorization" to "Bearer ${accessToken()}") + extra

    private fun check(res: HttpAnswer, what: String, vararg ok: Int): HttpAnswer {
        when {
            res.status in ok -> return res
            res.status == 401 -> throw KeepwellException("auth", "Tiamat Drive refused the sign-in")
            res.status == 507 -> throw KeepwellException("quota", "Tiamat Drive is full for this account")
            else -> throw KeepwellException("http", "Tiamat Drive answered ${res.status} to $what")
        }
    }

    /** Every object in the account, every page. */
    public fun list(): List<StoreEntry> {
        val out = mutableListOf<StoreEntry>()
        var cursor: String? = null
        do {
            val url = if (cursor == null) store else "$store?cursor=${URLEncoder.encode(cursor, "UTF-8")}"
            val o = Json.parseToJsonElement(check(http.send("GET", url, auth(), null), "a listing", 200).text) as JsonObject
            for (e in (o["objects"] as? JsonArray).orEmpty()) {
                val x = e as JsonObject
                out.add(
                    StoreEntry(
                        (x["name"] as JsonPrimitive).content,
                        (x["rev"] as JsonPrimitive).content,
                        (x["size"] as JsonPrimitive).content.toLong(),
                        (x["modifiedAt"] as JsonPrimitive).content.toLong(),
                    ),
                )
            }
            cursor = (o["cursor"] as? JsonPrimitive)?.content
        } while (cursor != null)
        return out
    }

    /** The object, or null when it is missing. */
    public fun read(name: String): StoreFile? {
        val res = check(http.send("GET", objectUrl(name), auth(), null), "a read", 200, 404)
        if (res.status == 404) return null
        val rev = res.headers["etag"]?.removePrefix("W/")?.trim('"') ?: throw KeepwellException("http", "Tiamat Drive answered without a revision")
        val modifiedAt = res.headers["x-modified-at"]?.toLongOrNull() ?: throw KeepwellException("http", "Tiamat Drive answered without an edit time")
        return StoreFile(res.body, rev, modifiedAt)
    }

    /**
     * Writes over `ifRev`, or creates when it is null; throws `conflict` when the object changed or, for a create,
     * already exists. Returns the new revision.
     */
    public fun write(name: String, bytes: ByteArray, ifRev: String?, modifiedAt: Long): String {
        val condition = if (ifRev == null) "If-None-Match" to "*" else "If-Match" to "\"$ifRev\""
        val headers = auth(mapOf(condition, "Content-Type" to "application/octet-stream", "X-Modified-At" to modifiedAt.toString()))
        val res = check(http.send("PUT", objectUrl(name), headers, bytes), "a write", 200, 201, 412)
        if (res.status == 412) throw KeepwellException("conflict", "$name changed on another device")
        return ((Json.parseToJsonElement(res.text) as JsonObject)["rev"] as JsonPrimitive).content
    }

    /** Deletes the object; one already gone counts as deleted. */
    public fun remove(name: String) {
        check(http.send("DELETE", objectUrl(name), auth(), null), "a delete", 200, 204, 404)
    }

    /**
     * Creates every file whose name is free, in as few batch calls as the server's limits allow. A file too big for
     * any batch goes alone by a create-only write, where a taken name means it is already there.
     */
    public fun batch(files: List<NewFile>) {
        var group = mutableListOf<NewFile>()
        var size = BATCH_OVERHEAD
        fun entrySize(f: NewFile) = f.name.length * 3 + ((f.bytes.size + 2) / 3) * 4 + 64
        fun flush() {
            if (group.isEmpty()) return
            val body = buildJsonObject {
                putJsonArray("files") {
                    for (f in group) addJsonObject {
                        put("name", f.name)
                        put("modifiedAt", f.modifiedAt)
                        put("body", java.util.Base64.getEncoder().encodeToString(f.bytes))
                    }
                }
            }.toString()
            check(http.send("POST", "$store/batch", auth(mapOf("Content-Type" to "application/json")), Bytes.utf8(body)), "a batch", 200)
            group = mutableListOf()
            size = BATCH_OVERHEAD
        }
        for (f in files) {
            val n = entrySize(f)
            if (BATCH_OVERHEAD + n > BATCH_BYTES) {
                try {
                    write(f.name, f.bytes, null, f.modifiedAt)
                } catch (e: KeepwellException) {
                    if (e.code != "conflict") throw e
                }
                continue
            }
            if (group.size == BATCH_FILES || size + n > BATCH_BYTES) flush()
            group.add(f)
            size += n
        }
        flush()
    }
}
