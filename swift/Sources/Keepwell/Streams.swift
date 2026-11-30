/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import Foundation

/// Which part of a stream a chunk is.
public enum ChunkKind: String, Sendable {
    case incremental
    case snapshot
}

/// One file of a stream, named by its content.
public struct StreamChunk: Equatable, Sendable {
    public var stream: String
    /// The writer's device id, lowercased, as its folder is named.
    public var device: String
    public var kind: ChunkKind
    /// 64 lowercase hex digits: SHA-256 of the content, or its HMAC under the stream's name key when encrypted.
    public var hash: String
    /// Epoch ms the chunk was written, by its writer's clock.
    public var modifiedAt: Int64

    public init(stream: String, device: String, kind: ChunkKind, hash: String, modifiedAt: Int64) {
        self.stream = stream
        self.device = device
        self.kind = kind
        self.hash = hash
        self.modifiedAt = modifiedAt
    }

    /// The chunk's path inside its app folder.
    public func path() throws -> String { "\(try Names.streamFolder(stream))\(device)/\(kind.rawValue)/\(hash)" }
}

/// A stream key's two subkeys, so encryption and naming never share a key.
public struct StreamKeys: Sendable {
    let seal: Data
    let name: Data

    /// The subkeys of a 32-byte stream key.
    public init(key: Data) throws {
        guard key.count == 32 else { throw KeepwellError("invalid-key", "a stream key is 32 bytes, not \(key.count)") }
        seal = Bytes.hkdf(key, info: "keepwell stream v1 seal")
        name = Bytes.hkdf(key, info: "keepwell stream v1 name")
    }
}

/// Stream chunks as SPEC.md "Streams" defines them: their names, their paths and the encrypted envelope.
public enum Streams {
    private static let magic: [UInt8] = [0x4B, 0x57, 0x53]
    private static let bound: UInt8 = 2
    private static let unbound: UInt8 = 1
    private static let nonceBytes = 12
    private static let header = 4

    /// A chunk's name: SHA-256 of its content, or the HMAC under the name key when the stream is encrypted.
    public static func chunkHash(_ content: Data, keys: StreamKeys?) -> String {
        Bytes.hex(keys.map { Bytes.hmacSha256(key: $0.name, content) } ?? Bytes.sha256(content))
    }

    private static func aad(_ stream: String, _ kind: ChunkKind, _ device: String?) -> Data {
        Bytes.utf8(device.map { "\(stream)\n\(kind.rawValue)\n\($0)" } ?? "\(stream)\n\(kind.rawValue)")
    }

    /// The version 2 envelope for `device`'s folder, under a fresh nonce unless one is given for the spec vectors.
    public static func seal(keys: StreamKeys, stream: String, kind: ChunkKind, content: Data, device: String, nonce: Data? = nil) throws -> Data {
        let n = nonce ?? Bytes.random(nonceBytes)
        guard n.count == nonceBytes else { throw KeepwellError("invalid-nonce", "a nonce is \(nonceBytes) bytes") }
        let body = try Bytes.aesGcmSeal(key: keys.seal, nonce: n, content, aad: aad(stream, kind, device.lowercased()))
        return Data(magic) + Data([bound]) + n + body
    }

    /// The content of an encrypted chunk, version 2 or the version 1 that 0.2 wrote, or nil when it does not open.
    public static func open(keys: StreamKeys, chunk: StreamChunk, bytes: Data) -> Data? {
        let b = [UInt8](bytes)
        guard b.count >= header + nonceBytes + 16, Array(b[0 ..< 3]) == magic else { return nil }
        let version = b[3]
        guard version == bound || version == unbound else { return nil }
        let nonce = Data(b[header ..< header + nonceBytes])
        let body = Data(b[(header + nonceBytes)...])
        return Bytes.aesGcmOpen(key: keys.seal, nonce: nonce, body, aad: aad(chunk.stream, chunk.kind, version == bound ? chunk.device : nil))
    }

    /// The content of a chunk read from its file, checked against its name as a reader must, or nil when the file
    /// does not hold what the name says or the key is wrong.
    public static func read(chunk: StreamChunk, bytes: Data, keys: StreamKeys?) -> Data? {
        let content: Data
        if let keys {
            guard let opened = open(keys: keys, chunk: chunk, bytes: bytes) else { return nil }
            content = opened
        } else {
            content = bytes
        }
        return chunkHash(content, keys: keys) == chunk.hash ? content : nil
    }

    /// The chunk a listed path inside an app folder stands for, when it lies in `stream`'s folder. Dropbox lowercases
    /// folder names in a listing, so the folder matches without case.
    public static func parse(stream: String, path: String, modifiedAt: Int64) -> StreamChunk? {
        guard let folder = try? Names.streamFolder(stream), path.lowercased().hasPrefix(folder.lowercased()) else { return nil }
        let parts = path.dropFirst(folder.count).split(separator: "/", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 3, !parts[0].isEmpty, let kind = ChunkKind(rawValue: parts[1]) else { return nil }
        let hash = parts[2]
        let hexDigits = Set("0123456789abcdef")
        guard hash.count == 64, hash.allSatisfy({ hexDigits.contains($0) }) else { return nil }
        return StreamChunk(stream: stream, device: parts[0].lowercased(), kind: kind, hash: hash, modifiedAt: modifiedAt)
    }
}
