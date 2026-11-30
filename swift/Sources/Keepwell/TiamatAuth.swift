/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import Foundation

/// Tokens from the Tiamat account server.
public struct TiamatTokens: Sendable {
    public let accessToken: String
    public let refreshToken: String?
    public let expiresAt: Int64

    /// For tokens read back from the device's secure store.
    public init(accessToken: String, refreshToken: String?, expiresAt: Int64) {
        self.accessToken = accessToken
        self.refreshToken = refreshToken
        self.expiresAt = expiresAt
    }
}

/// A sign-in in progress: open `url` in the system browser, keep `verifier` and `state` until the redirect comes back.
public struct TiamatSignIn: Sendable {
    public let url: String
    public let verifier: String
    public let state: String
}

/// Signing in to the Tiamat account server: OAuth 2 authorization code with PKCE (S256), scope `store`, as SPEC.md
/// "Server API" defines it. The origin is configuration, never code.
public final class TiamatAuth {
    private let clientId: String
    private let redirectUri: String
    private let origin: String
    private let http: KeepwellHttp
    private let now: () -> Int64

    public init(clientId: String, redirectUri: String, origin: String = "https://account.trytiamat.com", http: KeepwellHttp = URLSessionHttp(), now: @escaping () -> Int64 = Epoch.now) {
        self.clientId = clientId
        self.redirectUri = redirectUri
        self.origin = origin
        self.http = http
        self.now = now
    }

    /// A fresh sign-in URL with its PKCE verifier and state.
    public func start() -> TiamatSignIn {
        let verifier = Bytes.b64url(Bytes.random(32))
        let state = Bytes.b64url(Bytes.random(16))
        let challenge = Bytes.b64url(Bytes.sha256(Bytes.utf8(verifier)))
        let url = "\(origin)/oauth/authorize?response_type=code&client_id=\(Url.encode(clientId))&redirect_uri=\(Url.encode(redirectUri))"
            + "&scope=store&state=\(Url.encode(state))&code_challenge=\(Url.encode(challenge))&code_challenge_method=S256"
        return TiamatSignIn(url: url, verifier: verifier, state: state)
    }

    /// The tokens for the redirect the browser came back with; refuses a redirect whose state is not this sign-in's.
    public func finish(_ signIn: TiamatSignIn, redirect: String) async throws -> TiamatTokens {
        // The first of a repeated name wins and + reads as a space, as URLSearchParams reads them in keepwell's TypeScript.
        var query: [String: String] = [:]
        for item in URLComponents(string: redirect)?.percentEncodedQueryItems ?? [] {
            let decode = { (s: String) in s.replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? s }
            let name = decode(item.name)
            if query[name] == nil { query[name] = decode(item.value ?? "") }
        }
        guard query["state"] == signIn.state else { throw KeepwellError("auth", "the sign-in came back for another request") }
        guard let code = query["code"] else { throw KeepwellError("auth", query["error"] ?? "the sign-in came back without a code") }
        return try await token("grant_type=authorization_code&code=\(Url.encode(code))&redirect_uri=\(Url.encode(redirectUri))&client_id=\(Url.encode(clientId))&code_verifier=\(Url.encode(signIn.verifier))")
    }

    /// Signs this device in with a one-time code that a signed-in device made (SPEC.md "Linked devices"), with no
    /// browser. Throws `wrong-code` for a used, expired or mistyped code.
    public func join(code: String, deviceName: String? = nil) async throws -> TiamatTokens {
        let signIn = start()
        var fields: [String: String] = ["code": code, "authorizeUrl": signIn.url]
        if let deviceName { fields["deviceName"] = deviceName }
        let body = try JSONSerialization.data(withJSONObject: fields)
        let res = try await http.send(method: "POST", url: "\(origin)/v1/linked/join", headers: ["Content-Type": "application/json"], body: body)
        let reply = Url.json(res.text)
        if res.status == 400, reply?["error"] as? String == "wrong_code" {
            throw KeepwellError("wrong-code", "that code is not one the account server knows, or it was used or is more than ten minutes old")
        }
        guard res.status == 200 else { throw KeepwellError("http", "the account server answered \(res.status)") }
        guard let redirect = reply?["redirectTo"] as? String else { throw KeepwellError("http", "the account server answered without a sign-in") }
        return try await finish(signIn, redirect: redirect)
    }

    /// New tokens for a refresh token. Refresh tokens rotate, so keep the new one.
    public func refresh(_ refreshToken: String) async throws -> TiamatTokens {
        try await token("grant_type=refresh_token&refresh_token=\(Url.encode(refreshToken))&client_id=\(Url.encode(clientId))")
    }

    private func token(_ form: String) async throws -> TiamatTokens {
        let res = try await http.send(method: "POST", url: "\(origin)/oauth/token", headers: ["Content-Type": "application/x-www-form-urlencoded"], body: Bytes.utf8(form))
        if res.status == 400 || res.status == 401 { throw KeepwellError("auth", "the account server refused the sign-in: \(res.text)") }
        guard res.status == 200 else { throw KeepwellError("http", "the account server answered \(res.status)") }
        guard let o = Url.json(res.text), let access = o["access_token"] as? String else { throw KeepwellError("auth", "no access token") }
        // A lifetime past a year is read as a year, so a huge expires_in cannot overflow the multiply below.
        let expiresIn = min(max(Url.number(o["expires_in"]) ?? 3600, 0), 365 * 24 * 3600)
        return TiamatTokens(accessToken: access, refreshToken: o["refresh_token"] as? String, expiresAt: now() + expiresIn * 1000)
    }
}
