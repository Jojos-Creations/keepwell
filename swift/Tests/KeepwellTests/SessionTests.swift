import Foundation
import Keepwell
import XCTest

/// An account server whose token endpoint hands out numbered tokens and records the refresh tokens it was given.
private final class TokenServer: KeepwellHttp {
    var refuse = false
    var rotate = true
    private(set) var refreshedWith: [String] = []
    private var next = 1
    private let lock = NSLock()

    func send(method: String, url: String, headers: [String: String], body: Data?) async throws -> HttpAnswer {
        lock.lock()
        defer { lock.unlock() }
        let form = String(decoding: body ?? Data(), as: UTF8.self).split(separator: "&").reduce(into: [String: String]()) { out, pair in
            let parts = pair.split(separator: "=", maxSplits: 1).map(String.init)
            out[parts[0]] = parts.count > 1 ? parts[1] : ""
        }
        refreshedWith.append(form["refresh_token"] ?? "")
        if refuse { return HttpAnswer(status: 400, headers: [:], body: Data(#"{"error":"invalid_grant"}"#.utf8)) }
        let n = next
        next += 1
        let refresh = rotate ? #","refresh_token":"r\#(n)""# : ""
        return HttpAnswer(status: 200, headers: [:], body: Data(#"{"access_token":"a\#(n)"\#(refresh),"expires_in":3600}"#.utf8))
    }
}

private final class Clock: @unchecked Sendable {
    var t: Int64 = 1_767_225_600_000
}

final class SessionTests: XCTestCase {
    private let clock = Clock()
    private var saved: [TiamatTokens] = []

    private func session(_ server: TokenServer, refresh: String? = "r0") -> TiamatSession {
        let clock = self.clock
        let auth = TiamatAuth(clientId: "player-phone", redirectUri: "app.player:/oauth/callback", origin: "https://account.test", http: server, now: { clock.t })
        return TiamatSession(auth: auth, tokens: TiamatTokens(accessToken: "a0", refreshToken: refresh, expiresAt: clock.t + 3_600_000), save: { [unowned self] in self.saved.append($0) }, now: { clock.t })
    }

    private func code(_ body: () async throws -> Void) async -> String? {
        do {
            try await body()
            return nil
        } catch let e as KeepwellError {
            return e.code
        } catch {
            return "\(error)"
        }
    }

    func testAFreshTokenIsUsedAsIsAndARunningOutOneIsRenewedAndSaved() async throws {
        let server = TokenServer()
        let s = session(server)
        var token = try await s.accessToken()
        XCTAssertEqual(token, "a0")
        XCTAssertEqual(server.refreshedWith, [])
        clock.t += 3_600_000 - 59_000
        token = try await s.accessToken()
        XCTAssertEqual(token, "a1")
        XCTAssertEqual(server.refreshedWith, ["r0"])
        XCTAssertEqual(saved.map(\.refreshToken), ["r1"])
        token = try await s.accessToken()
        XCTAssertEqual(token, "a1", "the renewed token is good for another hour")
        clock.t += 3_600_000
        token = try await s.accessToken()
        XCTAssertEqual(token, "a2")
        XCTAssertEqual(server.refreshedWith, ["r0", "r1"], "the rotated refresh token is the one used next")
    }

    func testCallersDuringARenewalShareIt() async throws {
        let server = TokenServer()
        let s = session(server)
        clock.t += 3_600_000
        async let one = s.accessToken()
        async let two = s.accessToken()
        let tokens = try await [one, two]
        XCTAssertEqual(tokens, ["a1", "a1"])
        XCTAssertEqual(server.refreshedWith, ["r0"])
    }

    func testAServerThatDoesNotRotateKeepsTheOldRefreshToken() async throws {
        let server = TokenServer()
        server.rotate = false
        let s = session(server)
        clock.t += 3_600_000
        _ = try await s.accessToken()
        let current = await s.current
        XCTAssertEqual(current.refreshToken, "r0")
    }

    func testASignInThatCannotBeRenewedSaysSo() async throws {
        let refused = TokenServer()
        refused.refuse = true
        let s = session(refused)
        clock.t += 3_600_000
        let failed = await code { _ = try await s.accessToken() }
        XCTAssertEqual(failed, "auth")
        XCTAssertTrue(saved.isEmpty)
        let none = session(TokenServer(), refresh: nil)
        clock.t += 3_600_000
        let noRefresh = await code { _ = try await none.accessToken() }
        XCTAssertEqual(noRefresh, "auth")
    }
}
