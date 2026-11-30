import Crypto
import Foundation
import Keepwell
import XCTest

/// Every vector keepwell's TypeScript produces, read from its own test/vectors, so the port cannot drift from it.
final class VectorsTests: XCTestCase {
    private func load(_ name: String) throws -> [String: Any] {
        let dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("../../../test/vectors").standardized
        // names.json holds a lone surrogate, which Foundation's JSON reader refuses, so it reads as U+FFFD here.
        let text = try String(contentsOf: dir.appendingPathComponent(name), encoding: .utf8).replacingOccurrences(of: "\\ud800", with: "\\ufffd")
        return try XCTUnwrap(JSONSerialization.jsonObject(with: Data(text.utf8)) as? [String: Any])
    }

    private func json(_ o: Any) throws -> String { String(decoding: try JSONSerialization.data(withJSONObject: o), as: UTF8.self) }
    private func hex(_ s: Any?) throws -> Data { try XCTUnwrap(Bytes.fromHex(try XCTUnwrap(s as? String))) }
    private func objects(_ o: Any?) throws -> [[String: Any]] { try XCTUnwrap(o as? [[String: Any]]) }
    private func int(_ o: Any?) throws -> Int64 { try XCTUnwrap((o as? NSNumber)?.int64Value) }

    func testBase64AndPastedCodesReadAsTypeScriptReadsThem() throws {
        let v = try load("bytes.json")
        for b in try objects(v["base64"]) {
            let text = try XCTUnwrap(b["text"] as? String)
            let why = b["why"] as? String ?? text
            if let h = b["hex"] as? String { XCTAssertEqual(Bytes.fromB64url(text).map { Bytes.hex($0) }, h, why) } else { XCTAssertNil(Bytes.fromB64url(text), why) }
        }
        let secret = Data(0 ..< 16)
        let code = Base32.encode(secret)
        for space in try XCTUnwrap(v["codeSpaces"] as? String).unicodeScalars {
            let s = String(space)
            let pasted = s + String(code.prefix(4)) + s + String(code.dropFirst(4)) + s
            XCTAssertEqual(Base32.decode(pasted, length: 16), secret, "U+\(String(space.value, radix: 16))")
        }
    }

    func testDocumentNamesEncodeAsTheSpecSays() throws {
        let v = try load("names.json")
        let names = try objects(v["names"])
        XCTAssertGreaterThanOrEqual(names.count, 20)
        for n in names {
            let name = try XCTUnwrap(n["name"] as? String)
            XCTAssertEqual(try Names.documentFileOf(name), n["file"] as? String, name)
            XCTAssertEqual(Names.nameOf(try XCTUnwrap(n["file"] as? String)), name)
        }
        // A lone surrogate cannot be held in a Swift String, so that one invalid vector is the JSON decoder's to refuse.
        for n in try objects(v["invalid"]) {
            guard let name = n["name"] as? String, name.unicodeScalars.allSatisfy({ $0 != "\u{FFFD}" }) else { continue }
            XCTAssertThrowsError(try Names.documentFileOf(name), n["why"] as? String ?? "")
        }
        let folders = try XCTUnwrap(v["folders"] as? [String: [String]])
        for f in folders["valid"] ?? [] { XCTAssertTrue(Names.isAppFolder(f), f) }
        for f in folders["invalid"] ?? [] { XCTAssertFalse(Names.isAppFolder(f), f) }
    }

    func testStreamChunksMatchByteForByteAndRefuseTampering() throws {
        let v = try load("streams.json")
        let keys = try StreamKeys(key: try hex(v["key"]))
        let nonce = try hex(v["nonce"])
        let device = try XCTUnwrap(v["device"] as? String)
        for f in try objects(v["folders"]) {
            let stream = try XCTUnwrap(f["stream"] as? String)
            let dev = try XCTUnwrap(f["device"] as? String)
            XCTAssertEqual(try Names.streamFolder(stream) + dev.lowercased() + "/", f["folder"] as? String)
        }
        let chunks = try objects(v["chunks"])
        XCTAssertEqual(chunks.count, 3)
        for c in chunks {
            let stream = try XCTUnwrap(c["stream"] as? String)
            let kind = try XCTUnwrap(ChunkKind(rawValue: try XCTUnwrap(c["kind"] as? String)))
            let content = Bytes.utf8(try XCTUnwrap(c["content"] as? String))
            let keyedHash = try XCTUnwrap(c["keyedHash"] as? String)
            let plainHash = try XCTUnwrap(c["plainHash"] as? String)
            XCTAssertEqual(Streams.chunkHash(content, keys: nil), plainHash)
            XCTAssertEqual(Streams.chunkHash(content, keys: keys), keyedHash)
            let envelope = try Streams.seal(keys: keys, stream: stream, kind: kind, content: content, device: device, nonce: nonce)
            XCTAssertEqual(Bytes.hex(envelope), c["envelope"] as? String)
            let chunk = StreamChunk(stream: stream, device: device, kind: kind, hash: keyedHash, modifiedAt: 0)
            XCTAssertEqual(Streams.read(chunk: chunk, bytes: envelope, keys: keys), content)
            XCTAssertEqual(Streams.read(chunk: chunk, bytes: try hex(c["unboundEnvelope"]), keys: keys), content)
            var moved = chunk
            moved.device = "dev2"
            XCTAssertNil(Streams.read(chunk: moved, bytes: envelope, keys: keys))
            moved = chunk
            moved.stream += "!"
            XCTAssertNil(Streams.read(chunk: moved, bytes: envelope, keys: keys))
            moved = chunk
            moved.kind = kind == .snapshot ? .incremental : .snapshot
            XCTAssertNil(Streams.read(chunk: moved, bytes: envelope, keys: keys))
            for i in 0 ..< envelope.count {
                var bad = envelope
                bad[i] ^= 1
                XCTAssertNil(Streams.read(chunk: chunk, bytes: bad, keys: keys), "byte \(i) flipped")
            }
            XCTAssertNil(Streams.read(chunk: chunk, bytes: envelope, keys: try StreamKeys(key: Data(count: 32))))
        }
    }

    func testStreamPathsParseFromAListing() throws {
        let hash = String(repeating: "a", count: 64)
        XCTAssertEqual(Streams.parse(stream: "user-state", path: "streams/user-state/Ab3_x-Q/incremental/\(hash)", modifiedAt: 5),
                       StreamChunk(stream: "user-state", device: "ab3_x-q", kind: .incremental, hash: hash, modifiedAt: 5))
        XCTAssertEqual(try StreamChunk(stream: "Work Notes", device: "dev1", kind: .snapshot, hash: hash, modifiedAt: 0).path(), "streams/%57ork%20%4Eotes/dev1/snapshot/\(hash)")
        XCTAssertNotNil(Streams.parse(stream: "Work Notes", path: "streams/%57ork%20%4eotes/dev1/snapshot/\(hash)", modifiedAt: 0))
        XCTAssertNil(Streams.parse(stream: "user-state", path: "streams/user-state/dev1/other/\(hash)", modifiedAt: 0))
        XCTAssertNil(Streams.parse(stream: "user-state", path: "streams/user-statex/dev1/incremental/\(hash)", modifiedAt: 0))
    }

    func testBase32CodesAndKeyIdsMatch() throws {
        let v = try load("account.json")
        for b in try objects(v["base32"]) {
            let bytes = try hex(b["hex"])
            let code = try XCTUnwrap(b["code"] as? String)
            XCTAssertEqual(Base32.encode(bytes), code)
            XCTAssertEqual(Base32.decode(code.lowercased().replacingOccurrences(of: "1", with: "l"), length: bytes.count), bytes)
        }
        for b in try objects(v["base32Invalid"]) {
            XCTAssertNil(Base32.decode(try XCTUnwrap(b["code"] as? String), length: Int(try int(b["bytes"]))), b["why"] as? String ?? "")
        }
        XCTAssertEqual(Account.keyIdOf(try hex(v["accountKey"])), v["keyId"] as? String)
        XCTAssertEqual(Account.vaultIdOf(try hex(v["vaultKey"])), v["vaultId"] as? String)
    }

    func testAccountFilesCheckAndEveryEditedOneIsRefused() throws {
        let v = try load("account.json")
        let key = try hex(v["accountKey"])
        let files = try XCTUnwrap(v["accountFile"] as? [String: Any])
        for k in ["file", "withPin", "withRetired"] { XCTAssertTrue(Account.accountFileSigned(try json(try XCTUnwrap(files[k])), key: key), k) }
        let negative = try objects(files["negative"])
        XCTAssertFalse(negative.isEmpty)
        for n in negative { XCTAssertFalse(Account.accountFileSigned(try json(try XCTUnwrap(n["file"])), key: key), n["why"] as? String ?? "") }
    }

    func testAPairingRequestMatchesAndItsGrantOpens() throws {
        let v = try load("account.json")
        let p = try XCTUnwrap(v["pairing"] as? [String: Any])
        let deviceJwk = try XCTUnwrap(p["device"] as? [String: String])
        let device = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: try XCTUnwrap(Bytes.fromB64url(try XCTUnwrap(deviceJwk["d"]))))
        XCTAssertEqual(Bytes.b64url(device.publicKey.rawRepresentation), deviceJwk["x"])
        let want = try XCTUnwrap(p["request"] as? [String: Any])
        let request = try Account.requestPairing(deviceName: try XCTUnwrap(want["deviceName"] as? String), createdAt: try int(want["createdAt"]), keys: device, secret: try hex(p["secret"]))
        XCTAssertEqual(request.requestId, p["requestId"] as? String)
        XCTAssertEqual(request.code, p["code"] as? String)
        let made = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(request.file.utf8)) as? NSDictionary)
        XCTAssertEqual(made, want as NSDictionary)
        let granted = try XCTUnwrap(Account.openGrant(try json(try XCTUnwrap(p["grant"])), request: request))
        XCTAssertEqual(granted.accountKey, try hex(v["accountKey"]))
        XCTAssertEqual(granted.vaultKey, try hex(v["vaultKey"]))
        let negative = try XCTUnwrap(p["negative"] as? [String: Any])
        XCTAssertEqual(negative.count, 7)
        for (why, bad) in negative { XCTAssertNil(Account.openGrant(try json(bad), request: request), why) }
        let otherKey = try Account.requestPairing(deviceName: "x", createdAt: 0, keys: .init(), secret: try hex(p["secret"]))
        XCTAssertNil(Account.openGrant(try json(try XCTUnwrap(p["grant"])), request: otherKey))
    }

    func testRosterEntriesRoundTripAndAForgedOneIsUnsigned() throws {
        let key = try hex(try load("account.json")["accountKey"])
        let text = try Account.rosterEntryOf(key: key, deviceId: "Ab3_x-Q", name: "Joe's\nPhone", pairedAt: 1_767_225_600_000, pub: "pub")
        let entry = try XCTUnwrap(Account.readRosterEntry(path: "devices/Ab3_x-Q.json", text, key: key))
        XCTAssertTrue(entry.signed)
        XCTAssertEqual(entry.pub, "pub")
        XCTAssertNil(Account.readRosterEntry(path: "devices/other.json", text, key: key))
        let other = try XCTUnwrap(Account.readRosterEntry(path: "devices/Ab3_x-Q.json", text, key: Data(count: 32)))
        XCTAssertFalse(other.signed)
        XCTAssertNil(other.pub)
    }

    func testSealedStoreNamesAndBodiesMatch() throws {
        let v = try load("sealed.json")
        let store = SealedStore(accountKey: try hex(v["accountKey"]))
        let nonce = try hex(v["nonce"])
        let names = try objects(v["names"])
        XCTAssertGreaterThanOrEqual(names.count, 8)
        for n in names {
            let path = try XCTUnwrap(n["path"] as? String)
            XCTAssertEqual(try store.sealName(path), n["sealed"] as? String, path)
            XCTAssertEqual(store.openName(try XCTUnwrap(n["sealed"] as? String)), path)
        }
        XCTAssertNil(SealedStore(accountKey: Data(count: 32)).openName(try XCTUnwrap(names[0]["sealed"] as? String)))
        for b in try objects(v["bodies"]) {
            let path = try XCTUnwrap(b["path"] as? String)
            let sealed = try store.sealBody(path: path, bytes: Bytes.utf8(try XCTUnwrap(b["content"] as? String)), modifiedAt: try int(b["modifiedAt"]), counter: try int(b["counter"]), nonce: nonce)
            XCTAssertEqual(Bytes.hex(sealed), b["sealed"] as? String)
            let opened = try XCTUnwrap(store.openBody(path: path, bytes: sealed, modifiedAt: try int(b["modifiedAt"])))
            XCTAssertEqual(String(decoding: opened.bytes, as: UTF8.self), b["content"] as? String)
            XCTAssertEqual(opened.counter, try int(b["counter"]))
        }
        let u = try XCTUnwrap(v["unCounted"] as? [String: Any])
        let old = try XCTUnwrap(store.openBody(path: try XCTUnwrap(u["path"] as? String), bytes: try hex(u["sealed"]), modifiedAt: try int(u["modifiedAt"])))
        XCTAssertEqual(String(decoding: old.bytes, as: UTF8.self), u["content"] as? String)
        XCTAssertNil(old.counter)
        for n in try objects(v["negative"]) {
            XCTAssertNil(store.openBody(path: try XCTUnwrap(n["path"] as? String), bytes: try hex(n["sealed"]), modifiedAt: try int(n["modifiedAt"])), n["why"] as? String ?? "")
        }
        for p in try XCTUnwrap(v["clear"] as? [String]) { XCTAssertTrue(SealedStore.isClear(p), p) }
        for p in try XCTUnwrap(v["sealed"] as? [String]) { XCTAssertFalse(SealedStore.isClear(p), p) }
        XCTAssertFalse(SealedStore.isCounted("player/streams/user-state/ab3_x-q/incremental/\(String(repeating: "e", count: 64))"))
        XCTAssertTrue(SealedStore.isCounted("player/%4Aazz"))
        XCTAssertTrue(SealedStore.isCounted("/streams/a/b/incremental/\(String(repeating: "e", count: 64))"), "an empty app folder is not a chunk path")
    }

    func testABrokenEscapeOrAMissingPinIsRefusedAsKeepwellDoes() throws {
        for bad in ["%+4", "%-1", "%4", "%zz"] { XCTAssertNil(Names.nameOf(bad), bad) }
        XCTAssertNil(Bytes.fromHex("+f"))
        let v = try load("account.json")
        var file = try XCTUnwrap((v["accountFile"] as? [String: Any])?["file"] as? [String: Any])
        file.removeValue(forKey: "pin")
        XCTAssertFalse(Account.accountFileSigned(try json(file), key: try hex(v["accountKey"])))
        var boolFormat = try XCTUnwrap((v["accountFile"] as? [String: Any])?["file"] as? [String: Any])
        boolFormat["format"] = true
        XCTAssertFalse(Account.accountFileSigned(try json(boolFormat), key: try hex(v["accountKey"])))
    }

    func testHkdfMatchesRfc5869() throws {
        let okm = Bytes.hkdf(try XCTUnwrap(Bytes.fromHex(String(repeating: "0b", count: 22))), info: "", length: 42)
        XCTAssertEqual(Bytes.hex(okm), "8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8")
    }
}
