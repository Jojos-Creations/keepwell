/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import Crypto
import Foundation

/// Where a device keeps its account key and its own private key: the platform's secure store (the iOS Keychain),
/// never ordinary app storage. Keyed by key id, and `device:<device id>` for the device key.
public protocol AccountKeyStore: AnyObject {
    func get(_ id: String) -> Data?
    func set(_ id: String, _ key: Data)
    func delete(_ id: String)
}

/// An ``AccountKeyStore`` in memory only, for tests.
public final class MemoryKeyStore: AccountKeyStore {
    private var map: [String: Data] = [:]
    private let lock = NSLock()

    public init() {}

    public func get(_ id: String) -> Data? {
        lock.lock()
        defer { lock.unlock() }
        return map[id]
    }

    public func set(_ id: String, _ key: Data) {
        lock.lock()
        defer { lock.unlock() }
        map[id] = key
    }

    public func delete(_ id: String) {
        lock.lock()
        defer { lock.unlock() }
        map[id] = nil
    }
}

/// What joining gave this device. The vault key is held in memory only.
public struct Joined: Sendable {
    public let keyId: String
    public let accountKey: Data
    public let vaultKey: Data
}

/// Device ids: 16 characters of base64url, lowercased once, since an id names folders on case-folding stores.
public enum DeviceIds {
    public static func generate() -> String {
        while true {
            let id = Bytes.b64url(Bytes.random(12)).lowercased()
            // SharePoint refuses any name holding `_vti_`.
            if !id.contains("_vti_") { return id }
        }
    }
}

/// Joining an account that another device already set up, by pairing through the folder (SPEC.md "Pairing"). The
/// phone shows the request's code; a paired device approves it; ``check(_:)`` then takes the keys.
public final class Joining {
    private let drive: TiamatDrive
    private let keyStore: AccountKeyStore
    private let memory: CounterMemory
    private let deviceId: String
    private let now: () -> Int64
    private let clear: SealedAccount

    public init(drive: TiamatDrive, keyStore: AccountKeyStore, memory: CounterMemory, deviceId: String, now: @escaping () -> Int64 = Epoch.now) {
        self.drive = drive
        self.keyStore = keyStore
        self.memory = memory
        self.deviceId = deviceId
        self.now = now
        clear = SealedAccount(drive: drive, accountKey: nil, memory: memory, now: now)
    }

    /// Writes a pairing request and returns it. Show its code on this device only; keep it in memory only.
    public func request(deviceName: String) async throws -> PairingRequest {
        let request = try Account.requestPairing(deviceName: deviceName, createdAt: now())
        try await writeRequest(request)
        return request
    }

    /// Writes a pairing request for an invite from another device and returns it. The inviting device grants it on its
    /// own, so nothing is shown; then call ``check(_:)`` every few seconds.
    public func requestInvite(_ invite: Invite, deviceName: String) async throws -> PairingRequest {
        let request = try Account.requestInvite(invite, deviceName: deviceName, createdAt: now())
        try await writeRequest(request)
        return request
    }

    private func writeRequest(_ request: PairingRequest) async throws {
        do {
            try await clear.write(request.path, Bytes.utf8(request.file), ifRev: nil)
        } catch let e as KeepwellError where e.code == "conflict" {
            // An invite's slot comes from its secret alone, so an earlier try may have left its request there.
            if try await clear.read(request.grantPath) != nil { throw KeepwellError("conflict", "this invite was already used by a device") }
            try await clear.write(request.path, Bytes.utf8(request.file), ifRev: try await clear.read(request.path)?.rev)
        }
    }

    /// Nil while no grant has come. Once one has, checks it in the spec's order, keeps the keys, writes this device's
    /// signed roster entry and deletes both pairing files. Throws `expired` after ten minutes, `wrong-code` for a grant
    /// that does not check (left in place, since a forgery may sit beside a real grant still to come).
    public func check(_ request: PairingRequest) async throws -> Joined? {
        guard let grant = try await clear.read(request.grantPath) else {
            if now() <= request.expiresAt { return nil }
            try await clear.remove(request.path)
            throw KeepwellError("expired", "the pairing request expired before another device approved it")
        }
        guard let keys = Account.openGrant(String(decoding: grant.bytes, as: UTF8.self), request: request) else {
            throw KeepwellError("wrong-code", "the pairing grant was not made by a device that read this code")
        }
        let keyId = Account.keyIdOf(keys.accountKey)
        let accountText = try await clear.read(Account.accountFile).map { String(decoding: $0.bytes, as: UTF8.self) }
        guard let accountText, let ids = Account.accountFileIds(accountText), ids.keyId == keyId else {
            throw KeepwellError("wrong-code", "the granted key is not this account key")
        }
        guard Account.accountFileSigned(accountText, key: keys.accountKey) else { throw KeepwellError("changed", "the account file is not signed by the granted key") }
        guard ids.vaultId == Account.vaultIdOf(keys.vaultKey) else { throw KeepwellError("wrong-code", "the granted vault key is not this account's") }
        keyStore.set(keyId, keys.accountKey)
        keyStore.set("device:\(deviceId)", request.keys.rawRepresentation)
        for f in [request.grantPath, request.path] { try await clear.remove(f) }
        let account = SealedAccount(drive: drive, accountKey: keys.accountKey, memory: memory, now: now)
        let path = "devices/\(deviceId).json"
        let name = Account.object(request.file).flatMap { Account.string($0, "deviceName") } ?? ""
        let entry = try Account.rosterEntryOf(key: keys.accountKey, deviceId: deviceId, name: name, pairedAt: now(), pub: Bytes.b64url(request.keys.publicKey.rawRepresentation))
        try await account.write(path, Bytes.utf8(entry), ifRev: try await account.read(path)?.rev)
        return Joined(keyId: keyId, accountKey: keys.accountKey, vaultKey: keys.vaultKey)
    }
}
