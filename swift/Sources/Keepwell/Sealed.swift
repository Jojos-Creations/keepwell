/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import _CryptoExtras
import Crypto
import Foundation

/// An opened sealed body: its bytes, and its counter, which is nil for a body sealed before counters.
public struct OpenedBody: Sendable {
    public let bytes: Data
    public let counter: Int64?
}

/// Tiamat Drive's sealed names and bodies under the account key, as SPEC.md "Tiamat Drive" defines them.
public struct SealedStore: Sendable {
    private static let nameBlock = 32
    private static let nameVersion = 2
    private static let counted: UInt8 = 3
    private static let uncounted: UInt8 = 1
    private static let countedHeader = 1 + 8 + 12
    private static let uncountedHeader = 1 + 12
    private static let maxCounter: Int64 = 9_007_199_254_740_991

    private let name: SymmetricKey
    private let body: Data

    /// The sealing keys of an account key.
    public init(accountKey: Data) {
        name = SymmetricKey(data: Bytes.hkdf(accountKey, info: "keepwell sealed v2 name"))
        body = Bytes.hkdf(accountKey, info: "keepwell sealed v1 body")
    }

    /// True for an account-level path the store keeps under its own name with its body unchanged.
    public static func isClear(_ path: String) -> Bool {
        let p = path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        func hex(_ s: String, _ n: Int) -> Bool { s.count == n && s.allSatisfy { "0123456789abcdef".contains($0) } }
        func handoverDevice(_ s: String) -> Bool {
            guard s.hasSuffix(".json") else { return false }
            let id = s.dropLast(5)
            return (1 ... 64).contains(id.count) && id.allSatisfy { "abcdefghijklmnopqrstuvwxyz0123456789_-".contains($0) }
        }
        switch p.count {
        case 2 where p[0] == "keys": return p[1] == "account.json" || p[1] == "recovery.sealed" || p[1] == "files-key.json"
        case 2 where p[0] == "files-list": return hex(p[1], 32)
        case 2 where p[0] == "pairing":
            let parts = p[1].split(separator: ".", omittingEmptySubsequences: false).map(String.init)
            let id = parts[0].hasPrefix("invite-") ? String(parts[0].dropFirst(7)) : parts[0]
            return parts.count == 2 && hex(id, 16) && (parts[1] == "req" || parts[1] == "grant")
        case 3 where p[0] == "keys" && p[1] == "retired": return p[2].hasSuffix(".json") && hex(String(p[2].dropLast(5)), 32)
        case 4 where p[0] == "keys" && p[1] == "handover": return hex(p[2], 32) && handoverDevice(p[3])
        case 3 where p[0] == "files": return hex(p[1], 32) && p[2] == "head"
        case 4 where p[0] == "files":
            guard hex(p[1], 32), hex(p[2], 32) else { return false }
            if p[3] == "index" { return true }
            let parts = p[3].split(separator: ".", omittingEmptySubsequences: false).map(String.init)
            return parts.count == 2 && (1 ... 9).contains(parts[0].count) && parts[0].allSatisfy { $0.isASCII && $0.isNumber } && hex(parts[1], 32)
        default: return false
        }
    }

    /// True for a path whose body carries a counter that is checked: everything but stream chunks.
    public static func isCounted(_ path: String) -> Bool {
        var p = path.split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        if p.count == 6, !p[0].isEmpty { p.removeFirst() }
        guard p.count == 5, p[0] == "streams", !p[1].isEmpty, !p[2].isEmpty, p[3] == "incremental" || p[3] == "snapshot" else { return true }
        return !(p[4].count == 64 && p[4].allSatisfy { "0123456789abcdef".contains($0) })
    }

    private var nameAad: Data { Bytes.fields(["name", Self.nameVersion]) }

    /// The store's name for a path: deterministic, so a client finds a file without listing.
    public func sealName(_ path: String) throws -> String {
        let raw = Bytes.utf8(path)
        var padded = Data(count: ((raw.count + Self.nameBlock) / Self.nameBlock) * Self.nameBlock)
        padded.replaceSubrange(0 ..< raw.count, with: raw)
        padded[raw.count] = 0x80
        let box = try AES.GCM._SIV.seal(padded, using: name, nonce: AES.GCM._SIV.Nonce(data: Data(count: 12)), authenticating: nameAad)
        return Bytes.b64url(box.ciphertext + box.tag)
    }

    /// The path a sealed name stands for, or nil for a name this key did not seal (or a 0.4 name, which the desktop
    /// moves).
    public func openName(_ sealed: String) -> String? {
        guard let bytes = Bytes.fromB64url(sealed), bytes.count % Self.nameBlock == 16,
              let nonce = try? AES.GCM._SIV.Nonce(data: Data(count: 12)),
              let box = try? AES.GCM._SIV.SealedBox(nonce: nonce, ciphertext: bytes.prefix(bytes.count - 16), tag: bytes.suffix(16)),
              let padded = try? AES.GCM._SIV.open(box, using: name, authenticating: nameAad) else { return nil }
        let b = [UInt8](padded)
        guard let end = b.lastIndex(of: 0x80), b[(end + 1)...].allSatisfy({ $0 == 0 }) else { return nil }
        return String(bytes: b[..<end], encoding: .utf8)
    }

    /// A body for `path`, bound to its path, edit time and counter; a fresh nonce unless one is given for the spec
    /// vectors.
    public func sealBody(path: String, bytes: Data, modifiedAt: Int64, counter: Int64, nonce: Data? = nil) throws -> Data {
        guard counter >= 0, counter <= Self.maxCounter else { throw KeepwellError("invalid-counter", "a sealed body's counter is a whole number up to 2^53 - 1") }
        let n = nonce ?? Bytes.random(12)
        let box = try Bytes.aesGcmSeal(key: body, nonce: n, bytes, aad: Bytes.fields(["body", Int(Self.counted), path, modifiedAt, counter]))
        var out = Data([Self.counted])
        withUnsafeBytes(of: UInt64(counter).bigEndian) { out.append(contentsOf: $0) }
        return out + n + box
    }

    /// The body's bytes and counter, or nil when it does not open for this path and edit time.
    public func openBody(path: String, bytes: Data, modifiedAt: Int64) -> OpenedBody? {
        let b = [UInt8](bytes)
        guard let version = b.first, version == Self.counted || version == Self.uncounted else { return nil }
        let isCounted = version == Self.counted
        let header = isCounted ? Self.countedHeader : Self.uncountedHeader
        guard b.count >= header + 16 else { return nil }
        var counter: Int64?
        if isCounted {
            let raw = b[1 ..< 9].reduce(UInt64(0)) { $0 << 8 | UInt64($1) }
            guard raw <= UInt64(Self.maxCounter) else { return nil }
            counter = Int64(raw)
        }
        let aad = counter.map { Bytes.fields(["body", Int(Self.counted), path, modifiedAt, $0]) } ?? Bytes.fields(["body", Int(Self.uncounted), path, modifiedAt])
        guard let opened = Bytes.aesGcmOpen(key: body, nonce: Data(b[(header - 12) ..< header]), Data(b[header...]), aad: aad) else { return nil }
        return OpenedBody(bytes: opened, counter: counter)
    }
}
