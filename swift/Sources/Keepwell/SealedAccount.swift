/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import Foundation

/// What a device remembers of each sealed path: the highest counter it has read or written there. Kept with the
/// sign-in and cleared at sign-out, so a store that hands back an older body is caught.
public protocol CounterMemory: AnyObject {
    func seen(_ path: String) -> Int64?
    func note(_ path: String, _ counter: Int64)
    func forget(_ path: String)
}

/// A ``CounterMemory`` in memory only, for tests.
public final class MemoryCounters: CounterMemory {
    private var map: [String: Int64] = [:]
    private let lock = NSLock()

    public init() {}

    public func seen(_ path: String) -> Int64? {
        lock.lock()
        defer { lock.unlock() }
        return map[path]
    }

    public func note(_ path: String, _ counter: Int64) {
        lock.lock()
        defer { lock.unlock() }
        map[path] = max(map[path] ?? 0, counter)
    }

    public func forget(_ path: String) {
        lock.lock()
        defer { lock.unlock() }
        map[path] = nil
    }
}

/// A file read from the account: its bytes, edit time and the store's revision for a later write.
public struct AccountFile: Sendable {
    public let bytes: Data
    public let modifiedAt: Int64
    public let rev: String
}

/// The whole account on Tiamat Drive as plain paths: `keys/account.json`, `devices/<id>.json`, `player/<file>`. Clear
/// paths go to the store as they are; every other path and body is sealed under the account key, as SPEC.md "Tiamat
/// Drive" says, with the rollback counter checked on read.
public final class SealedAccount {
    // Delete logs keep 90 days, so a counter older than that may belong to a file deleted and made again unseen.
    private static let forgetAfterMs: Int64 = 90 * 24 * 60 * 60 * 1000

    private let drive: TiamatDrive
    private let sealed: SealedStore?
    private let memory: CounterMemory
    private let now: () -> Int64

    public init(drive: TiamatDrive, accountKey: Data?, memory: CounterMemory, now: @escaping () -> Int64 = Epoch.now) {
        self.drive = drive
        sealed = accountKey.map { SealedStore(accountKey: $0) }
        self.memory = memory
        self.now = now
    }

    private func keys() throws -> SealedStore {
        guard let sealed else { throw KeepwellError("not-paired", "this device does not hold the account key") }
        return sealed
    }

    private func nameOf(_ path: String) throws -> String { SealedStore.isClear(path) ? path : try keys().sealName(path) }

    /// The file at `path`, or nil. Throws `unreadable` for a body that does not open and `rolled-back` for an older one.
    public func read(_ path: String) async throws -> AccountFile? {
        guard let file = try await drive.read(try nameOf(path)) else { return nil }
        if SealedStore.isClear(path) { return AccountFile(bytes: file.bytes, modifiedAt: file.modifiedAt, rev: file.rev) }
        guard let opened = try keys().openBody(path: path, bytes: file.bytes, modifiedAt: file.modifiedAt) else {
            throw KeepwellError("unreadable", "\(path) in the store was not sealed with this account key")
        }
        if SealedStore.isCounted(path) {
            let seen = memory.seen(path)
            if let seen, seen >= now() - Self.forgetAfterMs, (opened.counter ?? -1) < seen {
                throw KeepwellError("rolled-back", "the store handed back an older \(path)")
            }
            if let c = opened.counter, c > 0 { memory.note(path, c) }
        }
        return AccountFile(bytes: opened.bytes, modifiedAt: file.modifiedAt, rev: file.rev)
    }

    /// Writes `path` over `ifRev`, or creates it when nil; returns the new revision.
    @discardableResult
    public func write(_ path: String, _ bytes: Data, ifRev: String?, modifiedAt: Int64? = nil) async throws -> String {
        let at = modifiedAt ?? now()
        if SealedStore.isClear(path) { return try await drive.write(path, bytes, ifRev: ifRev, modifiedAt: at) }
        let counter = SealedStore.isCounted(path) ? max((memory.seen(path) ?? 0) + 1, now()) : 0
        let k = try keys()
        let rev = try await drive.write(try k.sealName(path), try k.sealBody(path: path, bytes: bytes, modifiedAt: at, counter: counter), ifRev: ifRev, modifiedAt: at)
        if counter > 0 { memory.note(path, counter) }
        return rev
    }

    /// Creates each file whose path is free, in batches; for stream chunks, whose name is their content.
    public func createAll(_ files: [(path: String, bytes: Data)], modifiedAt: Int64? = nil) async throws {
        let at = modifiedAt ?? now()
        let out = try files.map { f -> NewFile in
            if SealedStore.isClear(f.path) { return NewFile(name: f.path, bytes: f.bytes, modifiedAt: at) }
            let k = try keys()
            return NewFile(name: try k.sealName(f.path), bytes: try k.sealBody(path: f.path, bytes: f.bytes, modifiedAt: at, counter: 0), modifiedAt: at)
        }
        try await drive.batch(out)
    }

    public func remove(_ path: String) async throws {
        try await drive.remove(try nameOf(path))
        memory.forget(path)
    }

    /// Every path in the account this key opens, with its edit time. Names it does not open, and 0.4 names, are skipped.
    public func list() async throws -> [(path: String, modifiedAt: Int64)] {
        try await drive.list().compactMap { e in
            if SealedStore.isClear(e.name) { return (e.name, e.modifiedAt) }
            return sealed?.openName(e.name).map { ($0, e.modifiedAt) }
        }
    }
}
