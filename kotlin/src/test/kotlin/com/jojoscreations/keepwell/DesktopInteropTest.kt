package com.jojoscreations.keepwell

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import java.util.concurrent.TimeUnit
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/**
 * A phone joins an account the TypeScript desktop set up on a Tiamat store, then each reads the other's encrypted
 * `user-state` chunks. The desktop and the store are test/interop/desktop.ts, run by Node.
 */
class DesktopInteropTest {
    private lateinit var node: Process
    private lateinit var origin: String
    private val http = UrlConnectionHttp()

    @BeforeTest
    fun start() {
        val root = File(System.getProperty("keepwell.root") ?: error("keepwell.root is not set"))
        node = ProcessBuilder("node", "--import", "tsx", "test/interop/desktop.ts").directory(root).redirectErrorStream(true).start()
        val line = node.inputStream.bufferedReader().readLine() ?: error("the desktop exited before it was ready")
        check(line.startsWith("READY ")) { "the desktop said: $line" }
        origin = line.removePrefix("READY ")
    }

    @AfterTest
    fun stop() {
        runCatching { control("stop") }
        if (!node.waitFor(5, TimeUnit.SECONDS)) node.destroyForcibly()
    }

    private fun control(name: String, body: String = "{}"): String {
        val res = http.send("POST", "$origin/control/$name", mapOf("Content-Type" to "application/json"), Bytes.utf8(body))
        check(res.status == 200) { "control $name answered ${res.status}: ${res.text}" }
        return res.text
    }

    private fun signedInDrive(): TiamatDrive {
        val auth = TiamatAuth("player-phone", "app.player:/oauth/callback", origin, http)
        val signIn = auth.start()
        assertTrue(signIn.url.startsWith("$origin/oauth/authorize?") && signIn.url.contains("code_challenge_method=S256") && signIn.url.contains("scope=store"))
        assertFailsWith<KeepwellException> { auth.finish(signIn, "app.player:/oauth/callback?code=c&state=other") }
        val tokens = auth.finish(signIn, "app.player:/oauth/callback?code=c&state=${signIn.state}")
        return TiamatDrive({ tokens.accessToken }, origin, http)
    }

    @Test
    fun aPhoneSignsInWithACodeTheDesktopMade() {
        val code = (Json.parseToJsonElement(control("joinCode")) as JsonObject)["code"]!!.jsonPrimitive.content
        val auth = TiamatAuth("player-phone", "app.player:/oauth/callback", origin, http)
        val e = assertFailsWith<KeepwellException> { auth.join("WRONGCODE1") }
        assertEquals("wrong-code", e.code)
        val tokens = auth.join(code.lowercase().chunked(5).joinToString("-"), "Phone")
        assertEquals(200, http.send("GET", "$origin/v1/store", mapOf("Authorization" to "Bearer ${tokens.accessToken}"), null).status)
        assertEquals("wrong-code", assertFailsWith<KeepwellException> { auth.join(code) }.code)
    }

    @Test
    fun aPhoneJoinsWithOneInviteCodeFromTheDesktop() {
        val code = Json.parseToJsonElement(control("invite")).jsonObject["code"]!!.jsonPrimitive.content
        assertEquals(36, code.replace("-", "").length)
        assertNull(Account.parseInvite(code.dropLast(1)))
        val invite = assertNotNull(Account.parseInvite(code.lowercase()))
        val auth = TiamatAuth("player-phone", "app.player:/oauth/callback", origin, http)
        val tokens = auth.join(invite.joinCode, "Phone")
        val drive = TiamatDrive({ tokens.accessToken }, origin, http)
        val keyStore = MemoryKeyStore()
        val deviceId = DeviceIds.generate()
        val joining = Joining(drive, keyStore, MemoryCounters(), deviceId)
        // A first try that left its request behind, as when the app restarted before the desktop answered.
        Joining(drive, MemoryKeyStore(), MemoryCounters(), DeviceIds.generate()).requestInvite(invite, "Phone")
        val request = joining.requestInvite(invite, "Phone")
        assertTrue(request.path.startsWith("pairing/invite-"))
        assertNull(joining.check(request), "no grant yet")
        assertEquals("Phone", Json.parseToJsonElement(control("checkInvite")).jsonObject["deviceName"]?.jsonPrimitive?.content)
        val joined = assertNotNull(joining.check(request))
        assertEquals(Json.parseToJsonElement(control("keyId")).jsonObject["keyId"]!!.jsonPrimitive.content, joined.keyId)
        val roster = Json.parseToJsonElement(control("devices")) as JsonArray
        val phone = roster.map { it.jsonObject }.single { it["deviceId"]?.jsonPrimitive?.content == deviceId }
        assertEquals(JsonPrimitive(true), phone["keyed"])
    }

    @Test
    fun aPhoneJoinsTheDesktopsAccountAndTheyReadEachOthersChunks() {
        val drive = signedInDrive()
        val keyStore = MemoryKeyStore()
        val memory = MemoryCounters()
        val deviceId = DeviceIds.generate()
        val joining = Joining(drive, keyStore, memory, deviceId)
        val request = joining.request("Joe's Phone")
        assertNull(joining.check(request), "no grant yet")

        val approved = Json.parseToJsonElement(control("approve", """{"code":"${request.code}"}""")).jsonObject
        assertEquals("Joe's Phone", approved["deviceName"]?.jsonPrimitive?.content)
        val joined = assertNotNull(joining.check(request))
        val desktopKeyId = Json.parseToJsonElement(control("keyId")).jsonObject["keyId"]!!.jsonPrimitive.content
        assertEquals(desktopKeyId, joined.keyId)
        assertTrue(keyStore.get(joined.keyId)!!.contentEquals(joined.accountKey))

        // The desktop sees the phone on its roster, signed and with a pinned device key.
        val roster = Json.parseToJsonElement(control("devices")) as JsonArray
        val phone = roster.map { it.jsonObject }.single { it["deviceId"]?.jsonPrimitive?.content == deviceId }
        assertEquals("Joe's Phone", phone["name"]?.jsonPrimitive?.content)
        assertEquals(JsonPrimitive(true), phone["signed"])
        assertEquals(JsonPrimitive(true), phone["keyed"])

        val account = SealedAccount(drive, joined.accountKey, memory)
        val streams = StreamStore(account, "player", deviceId)
        val key = Bytes.hkdf(joined.accountKey, "tiamat-player user-state stream v1")

        val fromDesktop = Bytes.utf8("desktop envelope")
        control("append", """{"stream":"user-state","content":"${java.util.Base64.getEncoder().encodeToString(fromDesktop)}"}""")
        val listed = streams.list("user-state")
        assertEquals(1, listed.size)
        assertTrue(streams.read(listed, key).single()!!.contentEquals(fromDesktop))

        val fromPhone = Bytes.utf8("phone envelope")
        streams.append("user-state", listOf(fromPhone, fromPhone), key)
        val desktopRead = (Json.parseToJsonElement(control("read", """{"stream":"user-state"}""")) as JsonArray).map { it.jsonObject }
        assertEquals(2, desktopRead.size)
        val phoneChunk = desktopRead.single { it["device"]?.jsonPrimitive?.content == deviceId }
        assertEquals(java.util.Base64.getEncoder().encodeToString(fromPhone), (phoneChunk["content"] as JsonPrimitive).content)

        // The wrong key reads nothing.
        assertFailsWith<KeepwellException> { streams.read(listed, ByteArray(32)) }
    }

    @Test
    fun anAccountFileTheGrantedKeyDidNotSignIsRefused() {
        val drive = signedInDrive()
        val keyStore = MemoryKeyStore()
        val joining = Joining(drive, keyStore, MemoryCounters(), DeviceIds.generate())
        val request = joining.request("Phone")
        control("approve", """{"code":"${request.code}"}""")
        val clear = SealedAccount(drive, null, MemoryCounters())
        val account = assertNotNull(clear.read(Account.ACCOUNT_FILE))
        val o = Json.parseToJsonElement(String(account.bytes, Charsets.UTF_8)).jsonObject
        val forged = JsonObject(o + ("mac" to JsonPrimitive(Bytes.b64url(ByteArray(32))))).toString()
        clear.write(Account.ACCOUNT_FILE, Bytes.utf8(forged), account.rev)
        val e = assertFailsWith<KeepwellException> { joining.check(request) }
        assertEquals("changed", e.code)
        assertTrue(keyStore.get(Account.keyIdOf(ByteArray(32))) == null && clear.read(request.grantPath) != null, "nothing kept, grant left")
    }

    @Test
    fun aGrantForAnotherCodeIsRefusedAndLeftInPlace() {
        val drive = signedInDrive()
        val joining = Joining(drive, MemoryKeyStore(), MemoryCounters(), DeviceIds.generate())
        val real = joining.request("Phone")
        val other = joining.request("Other")
        control("approve", """{"code":"${other.code}"}""")
        // A grant written for another request, copied to this one's path, carries the other code's MAC.
        val clear = SealedAccount(drive, null, MemoryCounters())
        val grant = assertNotNull(clear.read(other.grantPath))
        clear.write(real.grantPath, grant.bytes, null)
        val e = assertFailsWith<KeepwellException> { joining.check(real) }
        assertEquals("wrong-code", e.code)
        assertNotNull(clear.read(real.grantPath), "a grant that fails is left for the next check")
    }
}
