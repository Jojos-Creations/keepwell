package com.jojoscreations.keepwell

import com.sun.net.httpserver.HttpServer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.io.File
import java.net.CacheRequest
import java.net.CacheResponse
import java.net.InetSocketAddress
import java.net.ResponseCache
import java.net.SocketTimeoutException
import java.net.URI
import java.net.URLConnection
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Where the port must read text exactly as keepwell's TypeScript does, from test/vectors/bytes.json. */
class PortAlignmentTest {
    private fun load(name: String): JsonObject {
        val dir = System.getProperty("keepwell.vectors") ?: error("keepwell.vectors is not set")
        return Json.parseToJsonElement(File(dir, name).readText()).jsonObject
    }

    private val bytes = load("bytes.json")

    @Test
    fun base64ReadsEveryVectorAsTypeScriptDoes() {
        for (v in bytes.getValue("base64").jsonArray.map { it.jsonObject }) {
            val text = v.getValue("text").jsonPrimitive.content
            val hex = v.getValue("hex").jsonPrimitive.let { if (it.isString) it.content else null }
            val why = v.getValue("why").jsonPrimitive.content
            if (hex == null) assertNull(Bytes.fromB64url(text), why) else assertEquals(hex, Bytes.fromB64url(text)?.let(Bytes::hex), why)
        }
    }

    @Test
    fun aCodeOrInviteWithAnyJavaScriptSpacePastedInStillReads() {
        val spaces = bytes.getValue("codeSpaces").jsonPrimitive.content
        val secret = ByteArray(16) { it.toByte() }
        val code = Base32.encode(secret)
        val invite = "0123456789$code"
        val clean = assertNotNull(Account.parseInvite(invite))
        for (s in spaces) {
            val name = "U+%04x".format(s.code)
            assertContentEquals(secret, Base32.decode("$s${code.take(4)}$s${code.drop(4)}$s", 16), name)
            val pasted = assertNotNull(Account.parseInvite("$s${invite.take(5)}$s${invite.drop(5)}$s"), name)
            assertEquals(clean.slot, pasted.slot, name)
        }
        assertNull(Base32.decode("${code}\u0085", 16), "U+0085 is not a JavaScript space")
    }

    @Test
    fun jsonNumbersArePrintedAsJavaScriptPrintsThem() {
        for (v in bytes.getValue("jsonNumbers").jsonArray.map { it.jsonObject }) {
            val json = v.getValue("json").jsonPrimitive.content
            assertEquals(v.getValue("string").jsonPrimitive.content, Account.jsText(Json.parseToJsonElement(json)), json)
        }
        assertEquals("true", Account.jsText(JsonPrimitive(true)))
        assertEquals("null", Account.jsText(Json.parseToJsonElement("null")))
    }

    @Test
    fun anAccountFileWithNumbersWrittenAnotherWayStillChecks() {
        val v = load("account.json")
        val key = Bytes.fromHex(v.getValue("accountKey").jsonPrimitive.content)
        val file = v.getValue("accountFile").jsonObject.getValue("withPin").toString()
        val edited = file.replace("\"format\":1,", "\"format\":1.0,").replace("\"memoryKiB\":65536", "\"memoryKiB\":6.5536e4")
        assertTrue(edited != file && edited.contains("6.5536e4") && edited.contains("1.0,"), edited)
        assertTrue(Account.accountFileSigned(edited, key), "JavaScript reads 1.0 as 1 and 6.5536e4 as 65536")
        assertTrue(!Account.accountFileSigned(file.replace("\"format\":1,", "\"format\":1.5,"), key), "1.5 is not format 1")
    }

    @Test
    fun aSecondRequestIsNotAnsweredFromACache() {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        var hits = 0
        server.createContext("/") { ex ->
            hits++
            val body = "fresh $hits".toByteArray()
            ex.responseHeaders.add("Cache-Control", "max-age=600")
            ex.sendResponseHeaders(200, body.size.toLong())
            ex.responseBody.use { it.write(body) }
        }
        server.start()
        val cached = object : ResponseCache() {
            override fun get(uri: URI, method: String, headers: Map<String, List<String>>): CacheResponse = object : CacheResponse() {
                override fun getHeaders(): Map<String?, List<String>> = mapOf(null to listOf("HTTP/1.1 200 OK"), "Content-Length" to listOf("5"))
                override fun getBody() = "stale".byteInputStream()
            }
            override fun put(uri: URI, conn: URLConnection): CacheRequest? = null
        }
        val before = ResponseCache.getDefault()
        ResponseCache.setDefault(cached)
        try {
            val url = "http://127.0.0.1:${server.address.port}/x"
            assertEquals("fresh 1", UrlConnectionHttp().send("GET", url, emptyMap(), null).text)
            assertEquals("fresh 2", UrlConnectionHttp().send("GET", url, emptyMap(), null).text)
        } finally {
            ResponseCache.setDefault(before)
            server.stop(0)
        }
    }

    @Test
    fun aServerThatTricklesItsAnswerIsCutOffAtTheTotalDeadline() {
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/") { ex ->
            ex.sendResponseHeaders(200, 0)
            try {
                ex.responseBody.use { out ->
                    repeat(100) {
                        out.write('x'.code)
                        out.flush()
                        Thread.sleep(100)
                    }
                }
            } catch (_: Exception) {
            }
        }
        server.executor = java.util.concurrent.Executors.newCachedThreadPool()
        server.start()
        try {
            val started = System.nanoTime()
            assertFailsWith<SocketTimeoutException> {
                UrlConnectionHttp(timeoutMs = 1_000, totalMs = 500).send("GET", "http://127.0.0.1:${server.address.port}/", emptyMap(), null)
            }
            val ms = (System.nanoTime() - started) / 1_000_000
            assertTrue(ms < 3_000, "gave up after $ms ms, where each byte came well inside the 1 s read timeout")
        } finally {
            server.stop(0)
        }
    }

    @Test
    fun aHugeExpiresInDoesNotWrapTheExpiryIntoThePast() {
        val now = 1_767_225_600_000L
        val http = KeepwellHttp { _, _, _, _ -> HttpAnswer(200, emptyMap(), """{"access_token":"a","expires_in":9223372036854775807}""".toByteArray()) }
        val tokens = TiamatAuth("c", "app:/cb", "https://account.test", http) { now }.refresh("r")
        assertTrue(tokens.expiresAt > now, "expiresAt ${tokens.expiresAt}")
    }

    @Test
    fun aRedirectTakesTheFirstOfARepeatedParameterAndReadsPlusAsASpace() {
        var sentForm = ""
        val http = KeepwellHttp { _, _, _, body ->
            sentForm = String(body ?: ByteArray(0))
            HttpAnswer(200, emptyMap(), """{"access_token":"a","expires_in":60}""".toByteArray())
        }
        val auth = TiamatAuth("c", "app:/cb", "https://account.test", http) { 0L }
        val signIn = auth.start()
        auth.finish(signIn, "app:/cb?state=${signIn.state}&code=one+two&code=three&state=other")
        assertTrue(sentForm.contains("code=one%20two&"), sentForm)
    }
}
