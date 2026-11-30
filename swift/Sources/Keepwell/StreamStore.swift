/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import Foundation

/// One app folder's streams in an account: this device appends to its own folder and reads every device's.
public final class StreamStore {
    private let account: SealedAccount
    private let appFolder: String
    private let device: String
    private let now: () -> Int64

    public init(account: SealedAccount, appFolder: String, deviceId: String, now: @escaping () -> Int64 = Epoch.now) throws {
        guard Names.isAppFolder(appFolder) else { throw KeepwellError("invalid-name", "\(appFolder) is not an app folder name") }
        self.account = account
        self.appFolder = appFolder
        device = deviceId.lowercased()
        self.now = now
    }

    private func full(_ chunk: StreamChunk) throws -> String { "\(appFolder)/\(try chunk.path())" }

    /// Appends each content as an encrypted chunk under `key`; the same content twice is one chunk.
    @discardableResult
    public func append(_ stream: String, _ contents: [Data], key: Data) async throws -> [StreamChunk] {
        let keys = try StreamKeys(key: key)
        let at = now()
        var seen = Set<String>()
        var chunks: [StreamChunk] = []
        var files: [(path: String, bytes: Data)] = []
        for content in contents {
            let chunk = StreamChunk(stream: stream, device: device, kind: .incremental, hash: Streams.chunkHash(content, keys: keys), modifiedAt: at)
            guard seen.insert(chunk.hash).inserted else { continue }
            chunks.append(chunk)
            files.append((try full(chunk), try Streams.seal(keys: keys, stream: stream, kind: .incremental, content: content, device: device)))
        }
        try await account.createAll(files, modifiedAt: at)
        return chunks
    }

    /// Every chunk of `stream`, from every device.
    public func list(_ stream: String) async throws -> [StreamChunk] {
        let prefix = "\(appFolder)/"
        return try await account.list().compactMap { f in
            f.path.hasPrefix(prefix) ? Streams.parse(stream: stream, path: String(f.path.dropFirst(prefix.count)), modifiedAt: f.modifiedAt) : nil
        }
    }

    /// Each chunk's content, nil for one replaced since it was listed. Throws `unreadable` for one that does not open.
    public func read(_ chunks: [StreamChunk], key: Data) async throws -> [Data?] {
        let keys = try StreamKeys(key: key)
        var out: [Data?] = []
        for chunk in chunks {
            let path = try full(chunk)
            guard let file = try await account.read(path) else {
                out.append(nil)
                continue
            }
            guard let content = Streams.read(chunk: chunk, bytes: file.bytes, keys: keys) else {
                throw KeepwellError("unreadable", "\(path) does not hold the chunk its name says, or the key is wrong")
            }
            out.append(content)
        }
        return out
    }
}
