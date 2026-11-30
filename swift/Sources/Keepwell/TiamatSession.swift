/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import Foundation

/// A signed-in device's tokens, renewed before they run out. Pass `{ try await session.accessToken() }` to
/// ``TiamatDrive``. `save` gets every new pair; keep it in the device's secure store, since refresh tokens rotate and
/// the old one stops working.
public actor TiamatSession {
    // A token handed out must outlast the request it goes on.
    private static let marginMs: Int64 = 60_000

    private let auth: TiamatAuth
    private var tokens: TiamatTokens
    private let save: (TiamatTokens) -> Void
    private let now: () -> Int64
    private var renewing: Task<TiamatTokens, Error>?

    public init(auth: TiamatAuth, tokens: TiamatTokens, save: @escaping (TiamatTokens) -> Void, now: @escaping () -> Int64 = Epoch.now) {
        self.auth = auth
        self.tokens = tokens
        self.save = save
        self.now = now
    }

    /// The tokens as they are now.
    public var current: TiamatTokens { tokens }

    /// An access token good for at least another minute, renewing first when needed; callers that arrive during a
    /// renewal wait for it rather than starting another. Throws `auth` when the sign-in cannot be renewed (no refresh
    /// token, or the server refused it): sign in again.
    public func accessToken() async throws -> String {
        if let renewing { return try await renewing.value.accessToken }
        if tokens.expiresAt - now() > Self.marginMs { return tokens.accessToken }
        guard let refresh = tokens.refreshToken else { throw KeepwellError("auth", "the sign-in ran out and cannot be renewed: sign in again") }
        let auth = self.auth
        let task = Task { () throws -> TiamatTokens in
            let next = try await auth.refresh(refresh)
            return TiamatTokens(accessToken: next.accessToken, refreshToken: next.refreshToken ?? refresh, expiresAt: next.expiresAt)
        }
        renewing = task
        defer { renewing = nil }
        let kept = try await task.value
        tokens = kept
        save(kept)
        return kept.accessToken
    }
}
