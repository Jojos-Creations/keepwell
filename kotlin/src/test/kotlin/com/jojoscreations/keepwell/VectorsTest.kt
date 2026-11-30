package com.jojoscreations.keepwell

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import java.io.File
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Every vector keepwell's TypeScript produces, read from its own test/vectors, so the port cannot drift from it. */
class VectorsTest {
    private fun load(name: String): JsonObject {
        val dir = System.getProperty("keepwell.vectors") ?: error("keepwell.vectors is not set")
        return Json.parseToJsonElement(File(dir, name).readText()).jsonObject
    }

    private val JsonElement.str: String get() = jsonPrimitive.content
    private fun JsonObject.str(k: String) = getValue(k).str
    private fun JsonObject.long(k: String) = getValue(k).jsonPrimitive.long
    private fun JsonObject.arr(k: String): JsonArray = getValue(k).jsonArray
    private fun JsonObject.obj(k: String): JsonObject = getValue(k).jsonObject
    private val utf8 = Bytes::utf8

    @Test
    fun documentNamesEncodeAsTheSpecSays() {
        val v = load("names.json")
        val names = v.arr("names")
        assertTrue(names.size >= 20, "the vectors hold names")
        for (n in names.map { it.jsonObject }) {
            assertEquals(n.str("file"), Names.documentFileOf(n.str("name")), n.str("name"))
            assertEquals(n.str("name"), Names.nameOf(n.str("file")))
        }
        for (n in v.arr("invalid").map { it.jsonObject }) {
            assertFailsWith<KeepwellException>(n.str("why")) { Names.documentFileOf(n.str("name")) }
        }
        val folders = v.obj("folders")
        for (f in folders.arr("valid")) assertTrue(Names.isAppFolder(f.str), f.str)
        for (f in folders.arr("invalid")) assertFalse(Names.isAppFolder(f.str), f.str)
    }

    @Test
    fun streamChunksMatchByteForByteAndRefuseTampering() {
        val v = load("streams.json")
        val keys = StreamKeys.of(Bytes.fromHex(v.str("key")))
        val nonce = Bytes.fromHex(v.str("nonce"))
        val device = v.str("device")
        for (f in v.arr("folders").map { it.jsonObject }) {
            assertEquals(f.str("folder"), "${Names.streamFolder(f.str("stream"))}${f.str("device").lowercase()}/")
        }
        val chunks = v.arr("chunks").map { it.jsonObject }
        assertEquals(3, chunks.size)
        for (c in chunks) {
            val stream = c.str("stream")
            val kind = ChunkKind.of(c.str("kind"))!!
            val content = utf8(c.str("content"))
            assertEquals(c.str("plainHash"), Streams.chunkHash(content, null))
            assertEquals(c.str("keyedHash"), Streams.chunkHash(content, keys))
            val envelope = Streams.seal(keys, stream, kind, content, device, nonce)
            assertEquals(c.str("envelope"), Bytes.hex(envelope))
            val chunk = StreamChunk(stream, device, kind, c.str("keyedHash"), 0)
            assertContentEquals(content, Streams.read(chunk, envelope, keys))
            assertContentEquals(content, Streams.read(chunk, Bytes.fromHex(c.str("unboundEnvelope")), keys))
            assertContentEquals(content, Streams.read(StreamChunk(stream, device, kind, c.str("plainHash"), 0), content, null))
            // Moved to another device, stream or kind, or with any byte flipped, it must not open.
            assertNull(Streams.read(chunk.copy(device = "dev2"), envelope, keys))
            assertNull(Streams.read(chunk.copy(stream = "$stream!"), envelope, keys))
            assertNull(Streams.read(chunk.copy(kind = if (kind == ChunkKind.SNAPSHOT) ChunkKind.INCREMENTAL else ChunkKind.SNAPSHOT), envelope, keys))
            for (i in envelope.indices) {
                val bad = envelope.copyOf()
                bad[i] = (bad[i].toInt() xor 1).toByte()
                assertNull(Streams.read(chunk, bad, keys), "byte $i flipped")
            }
            assertNull(Streams.read(chunk.copy(hash = c.str("plainHash")), envelope, keys), "the name must match the content")
            assertNull(Streams.read(chunk, envelope, StreamKeys.of(ByteArray(32))), "another key")
        }
    }

    @Test
    fun streamPathsParseFromAListing() {
        val hash = "a".repeat(64)
        assertEquals(StreamChunk("user-state", "ab3_x-q", ChunkKind.INCREMENTAL, hash, 5), Streams.parse("user-state", "streams/user-state/Ab3_x-Q/incremental/$hash", 5))
        assertEquals("streams/%57ork%20%4Eotes/dev1/snapshot/$hash", StreamChunk("Work Notes", "dev1", ChunkKind.SNAPSHOT, hash, 0).path)
        // Dropbox lists folders in lowercase, escapes included.
        assertNotNull(Streams.parse("Work Notes", "streams/%57ork%20%4eotes/dev1/snapshot/$hash", 0))
        assertNull(Streams.parse("user-state", "streams/user-state/dev1/other/$hash", 0))
        assertNull(Streams.parse("user-state", "streams/user-state/dev1/incremental/${hash}0", 0))
        assertNull(Streams.parse("user-state", "streams/user-statex/dev1/incremental/$hash", 0))
    }

    @Test
    fun base32CodesAndKeyIdsMatch() {
        val v = load("account.json")
        for (b in v.arr("base32").map { it.jsonObject }) {
            val bytes = Bytes.fromHex(b.str("hex"))
            assertEquals(b.str("code"), Base32.encode(bytes))
            assertContentEquals(bytes, Base32.decode(b.str("code").lowercase().replace('1', 'l'), bytes.size))
        }
        for (b in v.arr("base32Invalid").map { it.jsonObject }) assertNull(Base32.decode(b.str("code"), b.long("bytes").toInt()), b.str("why"))
        assertEquals(v.str("keyId"), Account.keyIdOf(Bytes.fromHex(v.str("accountKey"))))
        assertEquals(v.str("vaultId"), Account.vaultIdOf(Bytes.fromHex(v.str("vaultKey"))))
    }

    @Test
    fun accountFilesCheckAndEveryEditedOneIsRefused() {
        val v = load("account.json")
        val key = Bytes.fromHex(v.str("accountKey"))
        val files = v.obj("accountFile")
        for (k in listOf("file", "withPin", "withRetired")) assertTrue(Account.accountFileSigned(files.obj(k).toString(), key), k)
        val negative = files.arr("negative").map { it.jsonObject }
        assertTrue(negative.isNotEmpty())
        for (n in negative) assertFalse(Account.accountFileSigned(n.obj("file").toString(), key), n.str("why"))
        assertEquals(Pair(v.str("keyId"), v.str("vaultId")), Account.accountFileIds(files.obj("file").toString()))
    }

    @Test
    fun aPairingRequestMatchesAndItsGrantOpens() {
        val v = load("account.json")
        val p = v.obj("pairing")
        val device = X25519KeyPair.of(Bytes.fromB64url(p.obj("device").str("d"))!!)
        assertEquals(p.obj("device").str("x"), Bytes.b64url(device.publicKey))
        val want = p.obj("request")
        val request = Account.requestPairing(want.str("deviceName"), want.long("createdAt"), device, Bytes.fromHex(p.str("secret")))
        assertEquals(p.str("requestId"), request.requestId)
        assertEquals(p.str("code"), request.code)
        assertEquals(want, Json.parseToJsonElement(request.file))
        val granted = assertNotNull(Account.openGrant(p.obj("grant").toString(), request))
        assertEquals(v.str("accountKey"), Bytes.hex(granted.accountKey))
        assertEquals(v.str("vaultKey"), Bytes.hex(granted.vaultKey))
        val negative = p.obj("negative")
        assertEquals(7, negative.size)
        for ((why, bad) in negative) assertNull(Account.openGrant(bad.toString(), request), why)
        // The same grant against another request's secret, or another device's key, does not open.
        assertNull(Account.openGrant(p.obj("grant").toString(), Account.requestPairing("x", 0, device, ByteArray(16))))
        assertNull(Account.openGrant(p.obj("grant").toString(), Account.requestPairing("x", 0, X25519KeyPair.generate(), Bytes.fromHex(p.str("secret")))))
    }

    @Test
    fun rosterEntriesRoundTripAndAForgedOneIsUnsigned() {
        val key = Bytes.fromHex(load("account.json").str("accountKey"))
        val text = Account.rosterEntryOf(key, "Ab3_x-Q", "Joe's\nPhone", 1767225600000, "pub")
        val entry = assertNotNull(Account.readRosterEntry("devices/Ab3_x-Q.json", text, key))
        assertTrue(entry.signed)
        assertEquals("pub", entry.pub)
        assertNull(Account.readRosterEntry("devices/other.json", text, key))
        val other = assertNotNull(Account.readRosterEntry("devices/Ab3_x-Q.json", text, ByteArray(32)))
        assertFalse(other.signed)
        assertNull(other.pub)
    }

    @Test
    fun sealedStoreNamesAndBodiesMatch() {
        val v = load("sealed.json")
        val store = SealedStore.of(Bytes.fromHex(v.str("accountKey")))
        val nonce = Bytes.fromHex(v.str("nonce"))
        val names = v.arr("names").map { it.jsonObject }
        assertTrue(names.size >= 8)
        for (n in names) {
            assertEquals(n.str("sealed"), store.sealName(n.str("path")), n.str("path"))
            assertEquals(n.str("path"), store.openName(n.str("sealed")))
        }
        assertNull(SealedStore.of(ByteArray(32)).openName(names[0].str("sealed")), "another account's key")
        for (b in v.arr("bodies").map { it.jsonObject }) {
            val sealed = store.sealBody(b.str("path"), utf8(b.str("content")), b.long("modifiedAt"), b.long("counter"), nonce)
            assertEquals(b.str("sealed"), Bytes.hex(sealed))
            val opened = assertNotNull(store.openBody(b.str("path"), sealed, b.long("modifiedAt")))
            assertEquals(b.str("content"), String(opened.bytes))
            assertEquals(b.long("counter"), opened.counter)
        }
        val u = v.obj("unCounted")
        val old = assertNotNull(store.openBody(u.str("path"), Bytes.fromHex(u.str("sealed")), u.long("modifiedAt")))
        assertEquals(u.str("content"), String(old.bytes))
        assertNull(old.counter)
        for (n in v.arr("negative").map { it.jsonObject }) assertNull(store.openBody(n.str("path"), Bytes.fromHex(n.str("sealed")), n.long("modifiedAt")), n.str("why"))
        for (p in v.arr("clear")) assertTrue(SealedStore.isClear(p.str), p.str)
        for (p in v.arr("sealed")) assertFalse(SealedStore.isClear(p.str), p.str)
        assertFalse(SealedStore.isCounted(names.first { it.str("path").contains("/streams/") }.str("path")))
        assertTrue(SealedStore.isCounted("player/%4Aazz"))
        assertTrue(SealedStore.isCounted("/streams/a/b/incremental/${"e".repeat(64)}"), "an empty app folder is not a chunk path")
    }

    @Test
    fun aBrokenEscapeOrAMissingPinIsRefusedAsKeepwellDoes() {
        for (bad in listOf("%+4", "%-1", "%4", "%zz")) assertNull(Names.nameOf(bad), bad)
        val v = load("account.json")
        val file = v.obj("accountFile").obj("file")
        assertFalse(Account.accountFileSigned(JsonObject(file - "pin").toString(), Bytes.fromHex(v.str("accountKey"))))
    }

    @Test
    fun hkdfMatchesRfc5869() {
        // RFC 5869 test case 3: empty salt and info.
        val okm = Bytes.hkdf(Bytes.fromHex("0b".repeat(22)), "", ByteArray(0), 42)
        assertEquals("8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8", Bytes.hex(okm))
    }
}
