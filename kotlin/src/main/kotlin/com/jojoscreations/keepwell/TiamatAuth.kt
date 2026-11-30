/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
package com.jojoscreations.keepwell

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.net.URLEncoder

// A lifetime past a year is read as a year, so a huge expires_in cannot overflow into an expiry in the past.
private const val MAX_EXPIRES_IN_S = 365L * 24 * 3600

/** Tokens from the Tiamat account server. */
public class TiamatTokens(public val accessToken: String, public val refreshToken: String?, public val expiresAt: Long)

/** A sign-in in progress: open [url] in the system browser, keep [verifier] and [state] until the redirect comes back. */
public class TiamatSignIn(public val url: String, public val verifier: String, public val state: String)

/**
 * Signing in to the Tiamat account server: OAuth 2 authorization code with PKCE (S256), scope `store`, as SPEC.md
 * "Server API" defines it. The origin is configuration, never code.
 */
public class TiamatAuth(
    private val clientId: String,
    private val redirectUri: String,
    private val origin: String = "https://account.trytiamat.com",
    private val http: KeepwellHttp = UrlConnectionHttp(),
    private val now: () -> Long = System::currentTimeMillis,
) {
    private fun enc(s: String) = URLEncoder.encode(s, "UTF-8").replace("+", "%20")

    /** A fresh sign-in URL with its PKCE verifier and state. */
    public fun start(): TiamatSignIn {
        val verifier = Bytes.b64url(Random.bytes(32))
        val state = Bytes.b64url(Random.bytes(16))
        val challenge = Bytes.b64url(Bytes.sha256(Bytes.utf8(verifier)))
        val url = "$origin/oauth/authorize?response_type=code&client_id=${enc(clientId)}&redirect_uri=${enc(redirectUri)}" +
            "&scope=store&state=${enc(state)}&code_challenge=${enc(challenge)}&code_challenge_method=S256"
        return TiamatSignIn(url, verifier, state)
    }

    /** The tokens for the redirect the browser came back with; refuses a redirect whose state is not this sign-in's. */
    public fun finish(signIn: TiamatSignIn, redirect: String): TiamatTokens {
        val query = mutableMapOf<String, String>()
        for (pair in redirect.substringAfter('?', "").substringBefore('#').split('&').filter { it.isNotEmpty() }) {
            // The first of a repeated name wins, as URLSearchParams.get reads it in keepwell's TypeScript.
            query.putIfAbsent(java.net.URLDecoder.decode(pair.substringBefore('='), "UTF-8"), java.net.URLDecoder.decode(pair.substringAfter('=', ""), "UTF-8"))
        }
        if (query["state"] != signIn.state) throw KeepwellException("auth", "the sign-in came back for another request")
        val code = query["code"] ?: throw KeepwellException("auth", query["error"] ?: "the sign-in came back without a code")
        return token("grant_type=authorization_code&code=${enc(code)}&redirect_uri=${enc(redirectUri)}&client_id=${enc(clientId)}&code_verifier=${enc(signIn.verifier)}")
    }

    /**
     * Signs this device in with a one-time code that a signed-in device made (SPEC.md "Linked devices"), with no
     * browser. Throws `wrong-code` for a used, expired or mistyped code.
     */
    public fun join(code: String, deviceName: String? = null): TiamatTokens {
        val signIn = start()
        val fields = mutableMapOf("code" to JsonPrimitive(code), "authorizeUrl" to JsonPrimitive(signIn.url))
        if (deviceName != null) fields["deviceName"] = JsonPrimitive(deviceName)
        val res = http.send("POST", "$origin/v1/linked/join", mapOf("Content-Type" to "application/json"), Bytes.utf8(JsonObject(fields).toString()))
        val reply = runCatching { Json.parseToJsonElement(res.text) as JsonObject }.getOrNull()
        if (res.status == 400 && (reply?.get("error") as? JsonPrimitive)?.content == "wrong_code") {
            throw KeepwellException("wrong-code", "that code is not one the account server knows, or it was used or is more than ten minutes old")
        }
        if (res.status != 200) throw KeepwellException("http", "the account server answered ${res.status}")
        val redirect = (reply?.get("redirectTo") as? JsonPrimitive)?.content ?: throw KeepwellException("http", "the account server answered without a sign-in")
        return finish(signIn, redirect)
    }

    /** New tokens for a refresh token. Refresh tokens rotate, so keep the new one. */
    public fun refresh(refreshToken: String): TiamatTokens =
        token("grant_type=refresh_token&refresh_token=${enc(refreshToken)}&client_id=${enc(clientId)}")

    private fun token(form: String): TiamatTokens {
        val res = http.send("POST", "$origin/oauth/token", mapOf("Content-Type" to "application/x-www-form-urlencoded"), Bytes.utf8(form))
        if (res.status == 400 || res.status == 401) throw KeepwellException("auth", "the account server refused the sign-in: ${res.text}")
        if (res.status != 200) throw KeepwellException("http", "the account server answered ${res.status}")
        val o = Json.parseToJsonElement(res.text) as JsonObject
        val access = (o["access_token"] as? JsonPrimitive)?.content ?: throw KeepwellException("auth", "no access token")
        val refresh = (o["refresh_token"] as? JsonPrimitive)?.content
        val expiresIn = ((o["expires_in"] as? JsonPrimitive)?.content?.toLongOrNull() ?: 3600).coerceIn(0, MAX_EXPIRES_IN_S)
        return TiamatTokens(access, refresh, now() + expiresIn * 1000)
    }
}
