/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
package com.jojoscreations.keepwell

/**
 * A signed-in device's tokens, renewed before they run out. Pass `session::accessToken` to [TiamatDrive]. [save] gets
 * every new pair; keep it in the device's secure store, since refresh tokens rotate and the old one stops working.
 */
public class TiamatSession(
    private val auth: TiamatAuth,
    tokens: TiamatTokens,
    private val save: (TiamatTokens) -> Unit,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private companion object {
        // A token handed out must outlast the request it goes on.
        const val MARGIN_MS = 60_000L
    }

    @Volatile private var tokens = tokens

    /** The tokens as they are now. */
    public val current: TiamatTokens get() = tokens

    /**
     * An access token good for at least another minute, renewing first when needed; one renewal runs at a time.
     * Throws `auth` when the sign-in cannot be renewed (no refresh token, or the server refused it): sign in again.
     */
    @Synchronized
    public fun accessToken(): String {
        val t = tokens
        if (t.expiresAt - now() > MARGIN_MS) return t.accessToken
        val refresh = t.refreshToken ?: throw KeepwellException("auth", "the sign-in ran out and cannot be renewed: sign in again")
        val next = auth.refresh(refresh)
        val kept = TiamatTokens(next.accessToken, next.refreshToken ?: refresh, next.expiresAt)
        tokens = kept
        save(kept)
        return kept.accessToken
    }
}
