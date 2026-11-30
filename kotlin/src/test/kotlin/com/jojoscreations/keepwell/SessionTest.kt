package com.jojoscreations.keepwell

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith

/** An account server whose token endpoint hands out numbered tokens and records the refresh tokens it was given. */
private class TokenServer(var refuse: Boolean = false, var rotate: Boolean = true) : KeepwellHttp {
    val refreshedWith = mutableListOf<String>()
    private var next = 1

    override fun send(method: String, url: String, headers: Map<String, String>, body: ByteArray?): HttpAnswer {
        val form = String(body ?: ByteArray(0)).split('&').associate { it.substringBefore('=') to it.substringAfter('=') }
        refreshedWith.add(form["refresh_token"] ?: "")
        if (refuse) return HttpAnswer(400, emptyMap(), """{"error":"invalid_grant"}""".toByteArray())
        val n = next++
        val refresh = if (rotate) ""","refresh_token":"r$n"""" else ""
        return HttpAnswer(200, emptyMap(), """{"access_token":"a$n"$refresh,"expires_in":3600}""".toByteArray())
    }
}

class SessionTest {
    private var clock = 1_767_225_600_000L
    private val saved = mutableListOf<TiamatTokens>()

    private fun session(server: TokenServer, refresh: String? = "r0") =
        TiamatSession(TiamatAuth("player-phone", "app.player:/oauth/callback", "https://account.test", server) { clock }, TiamatTokens("a0", refresh, clock + 3_600_000), { saved.add(it) }) { clock }

    @Test
    fun aFreshTokenIsUsedAsIsAndARunningOutOneIsRenewedAndSaved() {
        val server = TokenServer()
        val s = session(server)
        assertEquals("a0", s.accessToken())
        assertEquals(emptyList(), server.refreshedWith)
        clock += 3_600_000 - 59_000
        assertEquals("a1", s.accessToken())
        assertEquals(listOf("r0"), server.refreshedWith)
        assertEquals(listOf("r1"), saved.map { it.refreshToken })
        assertEquals("a1", s.accessToken(), "the renewed token is good for another hour")
        clock += 3_600_000
        assertEquals("a2", s.accessToken())
        assertEquals(listOf("r0", "r1"), server.refreshedWith, "the rotated refresh token is the one used next")
    }

    @Test
    fun aServerThatDoesNotRotateKeepsTheOldRefreshToken() {
        val server = TokenServer(rotate = false)
        val s = session(server)
        clock += 3_600_000
        s.accessToken()
        assertEquals("r0", s.current.refreshToken)
    }

    @Test
    fun aSignInThatCannotBeRenewedSaysSo() {
        val refused = TokenServer(refuse = true)
        val s = session(refused)
        clock += 3_600_000
        assertEquals("auth", assertFailsWith<KeepwellException> { s.accessToken() }.code)
        assertEquals(emptyList(), saved)
        val none = session(TokenServer(), refresh = null)
        clock += 3_600_000
        assertEquals("auth", assertFailsWith<KeepwellException> { none.accessToken() }.code)
    }
}
