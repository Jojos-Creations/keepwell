/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import Crypto
import Foundation

/// The account and vault keys a pairing grant carried.
public struct GrantedKeys: Sendable {
    public let accountKey: Data
    public let vaultKey: Data
}

/// A pairing request this device wrote: the file to write, the code to show, and what to keep in memory until a
/// grant comes.
public struct PairingRequest {
    public let requestId: String
    /// 39 characters of Crockford base32 in groups of four. Show it only on this device's screen.
    public let code: String
    /// The JSON for `pairing/<requestId>.req`.
    public let file: String
    public let secret: Data
    public let keys: Curve25519.KeyAgreement.PrivateKey
    public let createdAt: Int64
    /// The name both pairing files go under: the request id, or an invite's slot.
    public let slot: String

    public init(requestId: String, code: String, file: String, secret: Data, keys: Curve25519.KeyAgreement.PrivateKey, createdAt: Int64, slot: String? = nil) {
        self.requestId = requestId
        self.code = code
        self.file = file
        self.secret = secret
        self.keys = keys
        self.createdAt = createdAt
        self.slot = slot ?? requestId
    }

    public var path: String { "pairing/\(slot).req" }
    public var grantPath: String { "pairing/\(slot).grant" }
    public var expiresAt: Int64 { createdAt + Account.pairingMs }
}

/// An invite code's parts (SPEC.md "Invites"): the account server's one-use join code, the secret the server never
/// sees, and the slot the pairing files go under.
public struct Invite: Sendable {
    public let joinCode: String
    public let secret: Data
    public let slot: String
}

/// A roster entry as read and checked.
public struct RosterEntry: Sendable {
    public let deviceId: String
    public let name: String
    public let pairedAt: Int64
    /// True when signed under the account key.
    public let signed: Bool
    /// The device's public key, only when its own MAC checks.
    public let pub: String?
}

/// The account key's files, as SPEC.md "Account key" and "Pairing" define them, from the side of a device that joins.
public enum Account {
    /// A pairing request is refused by the approver and abandoned by the requester after this long.
    public static let pairingMs: Int64 = 10 * 60_000
    public static let accountFile = "keys/account.json"
    private static let pairingFormat = 2
    private static let requestIdBytes = 8
    private static let secretBytes = 16

    /// The key's public name: the first 16 bytes, in hex, of HKDF over it.
    public static func keyIdOf(_ key: Data) -> String { Bytes.hex(Bytes.hkdf(key, info: "keepwell account v1 id").prefix(16)) }

    public static func vaultIdOf(_ vaultKey: Data) -> String { Bytes.hex(Bytes.hkdf(vaultKey, info: "keepwell vault v1 id").prefix(16)) }

    /// The request id for a raw X25519 public key.
    public static func requestIdOf(_ devicePub: Data) -> String { Bytes.hex(Bytes.sha256(devicePub).prefix(requestIdBytes)) }

    static func object(_ text: String) -> [String: Any]? {
        (try? JSONSerialization.jsonObject(with: Data(text.utf8))) as? [String: Any]
    }

    static func string(_ o: [String: Any], _ k: String) -> String? { o[k] as? String }

    static func integer(_ o: [String: Any], _ k: String) -> Int64? {
        guard let n = o[k] as? NSNumber, !(o[k] is String), !isBool(n) else { return nil }
        let d = n.doubleValue
        guard d == d.rounded(), abs(d) <= 9_007_199_254_740_991 else { return nil }
        return n.int64Value
    }

    // JSON true and false arrive as NSNumber; their type code is "c" on Apple platforms and on Linux alike.
    private static func isBool(_ n: NSNumber) -> Bool { String(cString: n.objCType) == "c" }

    // A JSON value as JavaScript's String() writes it, which is what the TypeScript MAC fields hold.
    private static func field(_ v: Any?) -> String {
        switch v {
        case let s as String: return s
        case is NSNull: return "null"
        case let n as NSNumber where isBool(n): return n.boolValue ? "true" : "false"
        case let n as NSNumber:
            let d = n.doubleValue
            return d == d.rounded() && abs(d) < 1e21 ? String(n.int64Value) : n.stringValue
        default: return "undefined"
        }
    }

    /// True when `keys/account.json` is signed under `key` and names it. A paired device checks this before using
    /// anything in the file, and a device that pairs checks it with the key it receives.
    public static func accountFileSigned(_ text: String, key: Data) -> Bool {
        guard let a = object(text), integer(a, "format") == 1, let keyId = string(a, "keyId"), let vaultId = string(a, "vaultId"),
              let mac = string(a, "mac").flatMap(Bytes.fromB64url), let retiredAny = a["retired"] as? [Any] else { return false }
        let retired = retiredAny.compactMap { $0 as? String }
        guard retired.count == retiredAny.count else { return false }
        var parts: [CustomStringConvertible] = ["account", 1, keyId, vaultId]
        // A missing pin is refused, as keepwell does: only an explicit null means no PIN.
        switch a["pin"] {
        case nil:
            return false
        case is NSNull:
            parts.append(0)
        case let pin as [String: Any]:
            guard let kdf = pin["kdf"] as? [String: Any] else { return false }
            parts.append(1)
            for k in ["alg", "memoryKiB", "iterations", "parallelism", "salt"] { parts.append(field(kdf[k])) }
            for k in ["nonce", "sealed"] { parts.append(field(pin[k])) }
        default:
            return false
        }
        parts.append(retired.count)
        parts.append(contentsOf: retired as [CustomStringConvertible])
        return keyIdOf(key) == keyId && Bytes.hmacValid(key: Bytes.hkdf(key, info: "keepwell account v1 mac"), mac: mac, Bytes.fields(parts))
    }

    /// The key id and vault id `keys/account.json` names, or nil when it is not a version 1 account file.
    public static func accountFileIds(_ text: String) -> (keyId: String, vaultId: String)? {
        guard let a = object(text), integer(a, "format") == 1, let k = string(a, "keyId"), let v = string(a, "vaultId") else { return nil }
        return (k, v)
    }

    private static func macKey(_ secret: Data) -> Data { Bytes.hkdf(secret, info: "keepwell pair v1 mac") }

    /// Makes a pairing request: a fresh key pair and secret unless given for the spec vectors. Write
    /// ``PairingRequest/file`` create-only at ``PairingRequest/path``, show ``PairingRequest/code``, and keep the rest
    /// in memory only.
    public static func requestPairing(deviceName: String, createdAt: Int64, keys: Curve25519.KeyAgreement.PrivateKey = .init(), secret: Data? = nil) throws -> PairingRequest {
        let secret = secret ?? Bytes.random(secretBytes)
        guard secret.count == secretBytes else { throw KeepwellError("invalid-secret", "a pairing secret is \(secretBytes) bytes") }
        let pub = keys.publicKey.rawRepresentation
        let requestId = requestIdOf(pub)
        let devicePub = Bytes.b64url(pub)
        let mac = Bytes.hmacSha256(key: macKey(secret), Bytes.fields(["request", requestId, devicePub, deviceName, createdAt]))
        let body: [String: Any] = ["format": pairingFormat, "requestId": requestId, "devicePub": devicePub, "deviceName": deviceName, "createdAt": createdAt, "mac": Bytes.b64url(mac)]
        let file = String(decoding: try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys]), as: UTF8.self)
        let code = Base32.group(Base32.encode(Bytes.fromHex(requestId)! + secret))
        return PairingRequest(requestId: requestId, code: code, file: file, secret: secret, keys: keys, createdAt: createdAt)
    }

    static let joinCodeLength = 10

    /// An invite code's parts, or nil for a code that is not one. Read as typed: any case, dashes and spaces ignored,
    /// I and L read as 1 and O as 0.
    public static func parseInvite(_ code: String) -> Invite? {
        let clean = String(Bytes.typedCode(code).map { c -> Character in
            switch c {
            case "I", "L": return "1"
            case "O": return "0"
            default: return c
            }
        })
        guard clean.count == joinCodeLength + 26 else { return nil }
        let joinCode = String(clean.prefix(joinCodeLength))
        guard joinCode.allSatisfy({ "0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains($0) }),
              let secret = Base32.decode(String(clean.dropFirst(joinCodeLength)), length: secretBytes) else { return nil }
        return Invite(joinCode: joinCode, secret: secret, slot: "invite-" + Bytes.hex(Bytes.hkdf(secret, info: "keepwell invite v1 slot").prefix(8)))
    }

    /// A pairing request for an invite: no code to show, since the inviting device grants it on its own.
    public static func requestInvite(_ invite: Invite, deviceName: String, createdAt: Int64, keys: Curve25519.KeyAgreement.PrivateKey = .init()) throws -> PairingRequest {
        let r = try requestPairing(deviceName: deviceName, createdAt: createdAt, keys: keys, secret: invite.secret)
        return PairingRequest(requestId: r.requestId, code: "", file: r.file, secret: r.secret, keys: r.keys, createdAt: r.createdAt, slot: invite.slot)
    }

    /// The keys in a grant, or nil when the grant was not made by a device that read this request's code. Checked in
    /// the spec's order: the MAC first, then the request id, then HPKE, then that each key matches its id. The caller
    /// then checks the account key against `keys/account.json` with ``accountFileSigned(_:key:)`` and its vault id.
    public static func openGrant(_ text: String, request: PairingRequest) -> GrantedKeys? {
        guard let g = object(text), integer(g, "format") == Int64(pairingFormat), string(g, "requestId") == request.requestId,
              let keyId = string(g, "keyId"), let vaultId = string(g, "vaultId"), let ephemeral = string(g, "ephemeral"),
              let sealed = string(g, "sealed"), let mac = string(g, "mac").flatMap(Bytes.fromB64url) else { return nil }
        let input = Bytes.fields(["grant", pairingFormat, request.requestId, keyId, vaultId, ephemeral, sealed])
        guard Bytes.hmacValid(key: macKey(request.secret), mac: mac, input),
              let enc = Bytes.fromB64url(ephemeral), let box = Bytes.fromB64url(sealed) else { return nil }
        let aad = Bytes.utf8("keepwell pair v2\n\(request.requestId)\n\(keyId)\n\(vaultId)")
        guard let raw = Hpke.openBase(own: request.keys, enc: enc, info: Bytes.utf8("keepwell pair v2"), sealed: box, aad: aad), raw.count == 64 else { return nil }
        let key = Data(raw.prefix(32))
        let vaultKey = Data(raw.suffix(32))
        return keyIdOf(key) == keyId && vaultIdOf(vaultKey) == vaultId ? GrantedKeys(accountKey: key, vaultKey: vaultKey) : nil
    }

    /// This device's `devices/<device>.json`, signed under the account key, with its public key when it has one.
    public static func rosterEntryOf(key: Data, deviceId: String, name: String, pairedAt: Int64, pub: String?) throws -> String {
        let mac = Bytes.hmacSha256(key: Bytes.hkdf(key, info: "keepwell device v1 mac"), Bytes.fields(["device", 1, deviceId, name, pairedAt]))
        var body: [String: Any] = ["format": 1, "deviceId": deviceId, "name": name, "pairedAt": pairedAt, "mac": Bytes.b64url(mac)]
        if let pub {
            body["pub"] = pub
            body["keyMac"] = Bytes.b64url(Bytes.hmacSha256(key: Bytes.hkdf(key, info: "keepwell device v1 key"), Bytes.fields(["device key", 1, deviceId, pub])))
        }
        return String(decoding: try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys]), as: UTF8.self)
    }

    /// A roster entry read from `path`, or nil when it is not an entry for that path.
    public static func readRosterEntry(path: String, _ text: String, key: Data) -> RosterEntry? {
        guard let d = object(text), integer(d, "format") == 1, let id = string(d, "deviceId"), let name = string(d, "name"),
              let pairedAt = integer(d, "pairedAt"), path == "devices/\(id).json" else { return nil }
        let signed = string(d, "mac").flatMap(Bytes.fromB64url).map {
            Bytes.hmacValid(key: Bytes.hkdf(key, info: "keepwell device v1 mac"), mac: $0, Bytes.fields(["device", 1, id, name, pairedAt]))
        } ?? false
        var keyed: String?
        if signed, let pub = string(d, "pub"), let keyMac = string(d, "keyMac").flatMap(Bytes.fromB64url),
           Bytes.hmacValid(key: Bytes.hkdf(key, info: "keepwell device v1 key"), mac: keyMac, Bytes.fields(["device key", 1, id, pub])) {
            keyed = pub
        }
        return RosterEntry(deviceId: id, name: name, pairedAt: pairedAt, signed: signed, pub: keyed)
    }
}
