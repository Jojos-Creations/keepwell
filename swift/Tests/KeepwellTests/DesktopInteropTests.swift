import Foundation
import Keepwell
import XCTest
#if canImport(FoundationNetworking)
import FoundationNetworking
#endif

/// A phone joins an account the TypeScript desktop set up on a Tiamat store, then each reads the other's encrypted
/// `user-state` chunks. The desktop and the store are test/interop/desktop.ts, run by Node.
final class DesktopInteropTests: XCTestCase {
    private var node: Process?
    private var origin = ""
    private let http = URLSessionHttp()

    override func setUp() async throws {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../..").standardized
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        p.arguments = ["node", "--import", "tsx", "test/interop/desktop.ts"]
        p.currentDirectoryURL = root
        let out = Pipe()
        p.standardOutput = out
        try p.run()
        node = p
        var line = Data()
        while !line.contains(UInt8(ascii: "\n")) {
            let more = out.fileHandleForReading.availableData
            if more.isEmpty { break }
            line.append(more)
        }
        let text = String(decoding: line, as: UTF8.self).trimmingCharacters(in: .whitespacesAndNewlines)
        guard text.hasPrefix("READY ") else { throw KeepwellError("interop", "the desktop said: \(text)") }
        origin = String(text.dropFirst("READY ".count))
    }

    override func tearDown() async throws {
        _ = try? await control("stop")
        node?.terminate()
        node?.waitUntilExit()
    }

    @discardableResult
    private func control(_ name: String, _ body: [String: Any] = [:]) async throws -> Any {
        let res = try await http.send(method: "POST", url: "\(origin)/control/\(name)", headers: ["Content-Type": "application/json"], body: try JSONSerialization.data(withJSONObject: body))
        guard res.status == 200 else { throw KeepwellError("interop", "control \(name) answered \(res.status): \(res.text)") }
        return try JSONSerialization.jsonObject(with: res.body, options: [.fragmentsAllowed])
    }

    private func signedInDrive() async throws -> TiamatDrive {
        let auth = TiamatAuth(clientId: "player-phone", redirectUri: "app.player:/oauth/callback", origin: origin, http: http)
        let signIn = auth.start()
        XCTAssertTrue(signIn.url.hasPrefix("\(origin)/oauth/authorize?") && signIn.url.contains("code_challenge_method=S256") && signIn.url.contains("scope=store"))
        do {
            _ = try await auth.finish(signIn, redirect: "app.player:/oauth/callback?code=c&state=other")
            XCTFail("a redirect for another sign-in was taken")
        } catch let e as KeepwellError {
            XCTAssertEqual(e.code, "auth")
        }
        let tokens = try await auth.finish(signIn, redirect: "app.player:/oauth/callback?code=c&state=\(signIn.state)")
        return TiamatDrive(accessToken: { tokens.accessToken }, origin: origin, http: http)
    }

    private func code<T>(_ run: () async throws -> T) async -> String? {
        do {
            _ = try await run()
            return nil
        } catch let e as KeepwellError {
            return e.code
        } catch {
            return "\(error)"
        }
    }

    func testAPhoneSignsInWithACodeTheDesktopMade() async throws {
        let made = try await control("joinCode")
        let code = try XCTUnwrap((made as? [String: Any])?["code"] as? String)
        let auth = TiamatAuth(clientId: "player-phone", redirectUri: "app.player:/oauth/callback", origin: origin, http: http)
        let wrong = await self.code { try await auth.join(code: "WRONGCODE1") }
        XCTAssertEqual(wrong, "wrong-code")
        let lower = code.lowercased()
        let tokens = try await auth.join(code: "\(lower.prefix(5))-\(lower.dropFirst(5))", deviceName: "Phone")
        let store = try await http.send(method: "GET", url: "\(origin)/v1/store", headers: ["Authorization": "Bearer \(tokens.accessToken)"], body: nil)
        XCTAssertEqual(store.status, 200)
        let again = await self.code { try await auth.join(code: code) }
        XCTAssertEqual(again, "wrong-code")
    }

    func testAPhoneJoinsWithOneInviteCodeFromTheDesktop() async throws {
        let made = try await control("invite")
        let code = try XCTUnwrap((made as? [String: Any])?["code"] as? String)
        XCTAssertEqual(code.replacingOccurrences(of: "-", with: "").count, 36)
        XCTAssertNil(Account.parseInvite(String(code.dropLast())))
        let invite = try XCTUnwrap(Account.parseInvite(code.lowercased()))
        let auth = TiamatAuth(clientId: "player-phone", redirectUri: "app.player:/oauth/callback", origin: origin, http: http)
        let tokens = try await auth.join(code: invite.joinCode, deviceName: "Phone")
        let drive = TiamatDrive(accessToken: { tokens.accessToken }, origin: origin, http: http)
        let keyStore = MemoryKeyStore()
        let deviceId = DeviceIds.generate()
        let joining = Joining(drive: drive, keyStore: keyStore, memory: MemoryCounters(), deviceId: deviceId)
        // A first try that left its request behind, as when the app restarted before the desktop answered.
        _ = try await Joining(drive: drive, keyStore: MemoryKeyStore(), memory: MemoryCounters(), deviceId: DeviceIds.generate()).requestInvite(invite, deviceName: "Phone")
        let request = try await joining.requestInvite(invite, deviceName: "Phone")
        XCTAssertTrue(request.path.hasPrefix("pairing/invite-"))
        let early = try await joining.check(request)
        XCTAssertNil(early, "no grant yet")
        let checkedInvite = try await control("checkInvite")
        XCTAssertEqual((checkedInvite as? [String: Any])?["deviceName"] as? String, "Phone")
        let checked = try await joining.check(request)
        let joined = try XCTUnwrap(checked)
        let keyIdAnswer = try await control("keyId")
        XCTAssertEqual(try XCTUnwrap(keyIdAnswer as? [String: Any])["keyId"] as? String, joined.keyId)
        let devices = try await control("devices")
        let roster = try XCTUnwrap(devices as? [[String: Any]])
        let phone = try XCTUnwrap(roster.first { $0["deviceId"] as? String == deviceId })
        XCTAssertEqual(phone["keyed"] as? Bool, true)
    }

    func testAPhoneJoinsTheDesktopsAccountAndTheyReadEachOthersChunks() async throws {
        let drive = try await signedInDrive()
        let keyStore = MemoryKeyStore()
        let memory = MemoryCounters()
        let deviceId = DeviceIds.generate()
        let joining = Joining(drive: drive, keyStore: keyStore, memory: memory, deviceId: deviceId)
        let request = try await joining.request(deviceName: "Joe's Phone")
        let early = try await joining.check(request)
        XCTAssertNil(early, "no grant yet")

        let approval = try await control("approve", ["code": request.code])
        let approved = try XCTUnwrap(approval as? [String: Any])
        XCTAssertEqual(approved["deviceName"] as? String, "Joe's Phone")
        let checked = try await joining.check(request)
        let joined = try XCTUnwrap(checked)
        let keyIdAnswer = try await control("keyId")
        let desktopKeyId = try XCTUnwrap(keyIdAnswer as? [String: Any])["keyId"] as? String
        XCTAssertEqual(desktopKeyId, joined.keyId)
        XCTAssertEqual(keyStore.get(joined.keyId), joined.accountKey)

        // The desktop sees the phone on its roster, signed and with a pinned device key.
        let devices = try await control("devices")
        let roster = try XCTUnwrap(devices as? [[String: Any]])
        let phone = try XCTUnwrap(roster.first { $0["deviceId"] as? String == deviceId })
        XCTAssertEqual(phone["name"] as? String, "Joe's Phone")
        XCTAssertEqual(phone["signed"] as? Bool, true)
        XCTAssertEqual(phone["keyed"] as? Bool, true)

        let account = SealedAccount(drive: drive, accountKey: joined.accountKey, memory: memory)
        let streams = try StreamStore(account: account, appFolder: "player", deviceId: deviceId)
        let key = Bytes.hkdf(joined.accountKey, info: "tiamat-player user-state stream v1")

        let fromDesktop = Bytes.utf8("desktop envelope")
        try await control("append", ["stream": "user-state", "content": fromDesktop.base64EncodedString()])
        let listed = try await streams.list("user-state")
        XCTAssertEqual(listed.count, 1)
        let contents = try await streams.read(listed, key: key)
        XCTAssertEqual(contents, [fromDesktop])

        let fromPhone = Bytes.utf8("phone envelope")
        try await streams.append("user-state", [fromPhone, fromPhone], key: key)
        let readAnswer = try await control("read", ["stream": "user-state"])
        let desktopRead = try XCTUnwrap(readAnswer as? [[String: Any]])
        XCTAssertEqual(desktopRead.count, 2)
        let phoneChunk = try XCTUnwrap(desktopRead.first { $0["device"] as? String == deviceId })
        XCTAssertEqual(phoneChunk["content"] as? String, fromPhone.base64EncodedString())

        // The wrong key reads nothing.
        let wrong = await code { try await streams.read(listed, key: Data(count: 32)) }
        XCTAssertEqual(wrong, "unreadable")
    }

    func testAnAccountFileTheGrantedKeyDidNotSignIsRefused() async throws {
        let drive = try await signedInDrive()
        let keyStore = MemoryKeyStore()
        let joining = Joining(drive: drive, keyStore: keyStore, memory: MemoryCounters(), deviceId: DeviceIds.generate())
        let request = try await joining.request(deviceName: "Phone")
        try await control("approve", ["code": request.code])
        let clear = SealedAccount(drive: drive, accountKey: nil, memory: MemoryCounters())
        let read = try await clear.read(Account.accountFile)
        let file = try XCTUnwrap(read)
        var o = try XCTUnwrap(try JSONSerialization.jsonObject(with: file.bytes) as? [String: Any])
        o["mac"] = Bytes.b64url(Data(count: 32))
        try await clear.write(Account.accountFile, try JSONSerialization.data(withJSONObject: o), ifRev: file.rev)
        let refused = await code { try await joining.check(request) }
        XCTAssertEqual(refused, "changed")
        let grant = try await clear.read(request.grantPath)
        XCTAssertNotNil(grant, "a grant that fails is left for the next check")
    }

    func testAGrantForAnotherCodeIsRefusedAndLeftInPlace() async throws {
        let drive = try await signedInDrive()
        let joining = Joining(drive: drive, keyStore: MemoryKeyStore(), memory: MemoryCounters(), deviceId: DeviceIds.generate())
        let real = try await joining.request(deviceName: "Phone")
        let other = try await joining.request(deviceName: "Other")
        try await control("approve", ["code": other.code])
        // A grant written for another request, copied to this one's path, carries the other code's MAC.
        let clear = SealedAccount(drive: drive, accountKey: nil, memory: MemoryCounters())
        let otherGrant = try await clear.read(other.grantPath)
        let grant = try XCTUnwrap(otherGrant)
        try await clear.write(real.grantPath, grant.bytes, ifRev: nil)
        let refused = await code { try await joining.check(real) }
        XCTAssertEqual(refused, "wrong-code")
        let left = try await clear.read(real.grantPath)
        XCTAssertNotNil(left, "a grant that fails is left for the next check")
    }
}
