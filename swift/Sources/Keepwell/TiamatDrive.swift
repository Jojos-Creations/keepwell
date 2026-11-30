/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import Foundation

/// One object as the store lists it.
public struct StoreEntry: Sendable {
    public let name: String
    public let rev: String
    public let size: Int64
    public let modifiedAt: Int64
}

/// One object's bytes, revision and edit time.
public struct StoreFile: Sendable {
    public let bytes: Data
    public let rev: String
    public let modifiedAt: Int64
}

/// A file for ``TiamatDrive/batch(_:)``: created only when its name is free.
public struct NewFile: Sendable {
    public let name: String
    public let bytes: Data
    public let modifiedAt: Int64

    public init(name: String, bytes: Data, modifiedAt: Int64) {
        self.name = name
        self.bytes = bytes
        self.modifiedAt = modifiedAt
    }
}

/// The Tiamat Drive store API (SPEC.md "Server API"), with raw object names: the account's files as the server holds
/// them, sealed or clear. ``SealedAccount`` seals and opens them.
public final class TiamatDrive {
    private static let batchFiles = 100
    private static let batchBytes = 10 * 1024 * 1024
    // `{"files":[` and `]}` around the entries.
    private static let batchOverhead = 12

    private let accessToken: () async throws -> String
    private let origin: String
    private let http: KeepwellHttp

    public init(accessToken: @escaping () async throws -> String, origin: String = "https://account.trytiamat.com", http: KeepwellHttp = URLSessionHttp()) {
        self.accessToken = accessToken
        self.origin = origin
        self.http = http
    }

    private var store: String { "\(origin)/v1/store" }
    private func objectUrl(_ name: String) -> String { "\(store)/o/\(Url.encode(name))" }

    private func send(_ method: String, _ url: String, _ extra: [String: String] = [:], _ body: Data? = nil, what: String, ok: Set<Int>) async throws -> HttpAnswer {
        var headers = extra
        headers["Authorization"] = "Bearer \(try await accessToken())"
        let res = try await http.send(method: method, url: url, headers: headers, body: body)
        if ok.contains(res.status) { return res }
        if res.status == 401 { throw KeepwellError("auth", "Tiamat Drive refused the sign-in") }
        if res.status == 507 { throw KeepwellError("quota", "Tiamat Drive is full for this account") }
        throw KeepwellError("http", "Tiamat Drive answered \(res.status) to \(what)")
    }

    /// Every object in the account, every page.
    public func list() async throws -> [StoreEntry] {
        var out: [StoreEntry] = []
        var cursor: String?
        repeat {
            let url = cursor.map { "\(store)?cursor=\(Url.encode($0))" } ?? store
            let res = try await send("GET", url, what: "a listing", ok: [200])
            guard let o = Url.json(res.text) else { throw KeepwellError("http", "Tiamat Drive sent a listing that is not JSON") }
            for x in o["objects"] as? [[String: Any]] ?? [] {
                guard let name = x["name"] as? String, let rev = x["rev"] as? String, let size = Url.number(x["size"]), let at = Url.number(x["modifiedAt"]) else {
                    throw KeepwellError("http", "Tiamat Drive listed an object without its name, revision, size or edit time")
                }
                out.append(StoreEntry(name: name, rev: rev, size: size, modifiedAt: at))
            }
            cursor = o["cursor"] as? String
        } while cursor != nil
        return out
    }

    /// The object, or nil when it is missing.
    public func read(_ name: String) async throws -> StoreFile? {
        let res = try await send("GET", objectUrl(name), what: "a read", ok: [200, 404])
        if res.status == 404 { return nil }
        guard var etag = res.headers["etag"] else { throw KeepwellError("http", "Tiamat Drive answered without a revision") }
        if etag.hasPrefix("W/") { etag.removeFirst(2) }
        let rev = etag.trimmingCharacters(in: CharacterSet(charactersIn: "\""))
        guard let modifiedAt = res.headers["x-modified-at"].flatMap({ Int64($0) }) else { throw KeepwellError("http", "Tiamat Drive answered without an edit time") }
        return StoreFile(bytes: res.body, rev: rev, modifiedAt: modifiedAt)
    }

    /// Writes over `ifRev`, or creates when it is nil; throws `conflict` when the object changed or, for a create,
    /// already exists. Returns the new revision.
    @discardableResult
    public func write(_ name: String, _ bytes: Data, ifRev: String?, modifiedAt: Int64) async throws -> String {
        var headers = ["Content-Type": "application/octet-stream", "X-Modified-At": String(modifiedAt)]
        if let ifRev { headers["If-Match"] = "\"\(ifRev)\"" } else { headers["If-None-Match"] = "*" }
        let res = try await send("PUT", objectUrl(name), headers, bytes, what: "a write", ok: [200, 201, 412])
        if res.status == 412 { throw KeepwellError("conflict", "\(name) changed on another device") }
        guard let rev = Url.json(res.text)?["rev"] as? String else { throw KeepwellError("http", "Tiamat Drive answered a write without a revision") }
        return rev
    }

    /// Deletes the object; one already gone counts as deleted.
    public func remove(_ name: String) async throws {
        _ = try await send("DELETE", objectUrl(name), what: "a delete", ok: [200, 204, 404])
    }

    /// Creates every file whose name is free, in as few batch calls as the server's limits allow. A file too big for
    /// any batch goes alone by a create-only write, where a taken name means it is already there.
    public func batch(_ files: [NewFile]) async throws {
        var group: [NewFile] = []
        var size = Self.batchOverhead
        func entrySize(_ f: NewFile) -> Int { f.name.utf8.count * 3 + ((f.bytes.count + 2) / 3) * 4 + 64 }
        func flush() async throws {
            if group.isEmpty { return }
            let entries: [[String: Any]] = group.map { ["name": $0.name, "modifiedAt": NSNumber(value: $0.modifiedAt), "body": $0.bytes.base64EncodedString()] }
            let body = try JSONSerialization.data(withJSONObject: ["files": entries])
            _ = try await send("POST", "\(store)/batch", ["Content-Type": "application/json"], body, what: "a batch", ok: [200])
            group = []
            size = Self.batchOverhead
        }
        for f in files {
            let n = entrySize(f)
            if Self.batchOverhead + n > Self.batchBytes {
                do {
                    try await write(f.name, f.bytes, ifRev: nil, modifiedAt: f.modifiedAt)
                } catch let e as KeepwellError where e.code == "conflict" {}
                continue
            }
            if group.count == Self.batchFiles || size + n > Self.batchBytes { try await flush() }
            group.append(f)
            size += n
        }
        try await flush()
    }
}
