/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import Crypto
import Foundation

/// keepwell's error codes, the same strings the TypeScript `SyncError` carries.
public struct KeepwellError: Error, Equatable {
    public let code: String
    public let message: String

    public init(_ code: String, _ message: String) {
        self.code = code
        self.message = message
    }
}

/// Encodings and primitives every part of the folder format is built from, as SPEC.md uses them.
public enum Bytes {
    /// Lowercase hex.
    public static func hex<D: DataProtocol>(_ bytes: D) -> String {
        bytes.map { String(format: "%02x", $0) }.joined()
    }

    /// Bytes from hex of either case, or nil on an odd length or a non-hex digit.
    public static func fromHex(_ text: String) -> Data? {
        let chars = Array(text.utf8)
        guard chars.count % 2 == 0, chars.allSatisfy(isHexDigit) else { return nil }
        var out = Data(capacity: chars.count / 2)
        var i = 0
        while i < chars.count {
            guard let byte = UInt8(String(decoding: chars[i ..< i + 2], as: UTF8.self), radix: 16) else { return nil }
            out.append(byte)
            i += 2
        }
        return out
    }

    static func isHexDigit(_ c: UInt8) -> Bool {
        (UInt8(ascii: "0") ... UInt8(ascii: "9")).contains(c) || (UInt8(ascii: "a") ... UInt8(ascii: "f")).contains(c) || (UInt8(ascii: "A") ... UInt8(ascii: "F")).contains(c)
    }

    /// Base64url without padding, as every binary field in a JSON file is written.
    public static func b64url<D: DataProtocol>(_ bytes: D) -> String {
        Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private static let base64Alphabet = Array("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".unicodeScalars)

    /// Bytes from base64url or standard base64, padded or not, or nil for text that is neither. It reads text as
    /// keepwell's TypeScript does (the browser's `atob`): ASCII whitespace is skipped and stray low bits in the last
    /// character are dropped, because codes and tags already in use were written that way.
    public static func fromB64url(_ text: String) -> Data? {
        var s: [Unicode.Scalar] = text.unicodeScalars.compactMap { c -> Unicode.Scalar? in
            switch c {
            case "\t", "\n", "\u{0C}", "\r", " ": return nil
            case "-": return "+"
            case "_": return "/"
            default: return c
            }
        }
        if s.count % 4 == 0 {
            if s.last == "=" { s.removeLast() }
            if s.last == "=" { s.removeLast() }
        }
        guard s.count % 4 != 1, s.allSatisfy({ base64Alphabet.contains($0) }) else { return nil }
        // Clear the low bits a short last group does not use, so Foundation's decoder sees canonical text.
        let unused = s.count % 4 == 2 ? 0x0f : s.count % 4 == 3 ? 0x03 : 0
        if unused != 0, let last = s.last, let i = base64Alphabet.firstIndex(of: last) { s[s.count - 1] = base64Alphabet[i & ~unused] }
        var padded = String(String.UnicodeScalarView(s))
        while padded.unicodeScalars.count % 4 != 0 { padded += "=" }
        return Data(base64Encoded: padded)
    }

    /// Every character JavaScript's `\s` matches, which a pasted code may hold and keepwell's TypeScript drops.
    public static let jsSpaces: Set<Unicode.Scalar> = Set(
        "\t\n\u{0B}\u{0C}\r \u{A0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}\u{2006}\u{2007}\u{2008}\u{2009}\u{200A}\u{2028}\u{2029}\u{202F}\u{205F}\u{3000}\u{FEFF}".unicodeScalars
    )

    /// `code` in upper case with dashes and JavaScript spaces removed, as keepwell's TypeScript reads a typed code.
    static func typedCode(_ code: String) -> String {
        String(String.UnicodeScalarView(code.uppercased().unicodeScalars.filter { $0 != "-" && !jsSpaces.contains($0) }))
    }

    public static func utf8(_ text: String) -> Data { Data(text.utf8) }

    /// MAC input: each field as a 4-byte big-endian length then its UTF-8, so no field's content can move a boundary.
    public static func fields(_ parts: [CustomStringConvertible]) -> Data {
        var out = Data()
        for part in parts {
            let b = Data(part.description.utf8)
            withUnsafeBytes(of: UInt32(b.count).bigEndian) { out.append(contentsOf: $0) }
            out.append(b)
        }
        return out
    }

    public static func sha256<D: DataProtocol>(_ bytes: D) -> Data { Data(SHA256.hash(data: Data(bytes))) }

    public static func hmacSha256<K: DataProtocol, D: DataProtocol>(key: K, _ data: D) -> Data {
        Data(HMAC<SHA256>.authenticationCode(for: Data(data), using: SymmetricKey(data: Data(key))))
    }

    /// True when `mac` is the HMAC-SHA-256 of `data` under `key`, compared in constant time.
    public static func hmacValid<K: DataProtocol>(key: K, mac: Data, _ data: Data) -> Bool {
        HMAC<SHA256>.isValidAuthenticationCode(mac, authenticating: data, using: SymmetricKey(data: Data(key)))
    }

    /// HKDF-SHA-256 (RFC 5869). SPEC.md's default is an empty salt and 32 bytes out.
    public static func hkdf<D: DataProtocol>(_ ikm: D, info: String, salt: Data = Data(), length: Int = 32) -> Data {
        let key = HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: Data(ikm)), salt: salt, info: Data(info.utf8), outputByteCount: length)
        return key.withUnsafeBytes { Data($0) }
    }

    /// AES-256-GCM with a 12-byte nonce; the result is the ciphertext then its 16-byte tag.
    public static func aesGcmSeal(key: Data, nonce: Data, _ plain: Data, aad: Data) throws -> Data {
        let box = try AES.GCM.seal(plain, using: SymmetricKey(data: key), nonce: AES.GCM.Nonce(data: nonce), authenticating: aad)
        return box.ciphertext + box.tag
    }

    /// The plaintext, or nil when the tag does not check.
    public static func aesGcmOpen(key: Data, nonce: Data, _ sealed: Data, aad: Data) -> Data? {
        guard sealed.count >= 16, let n = try? AES.GCM.Nonce(data: nonce) else { return nil }
        let sealed = Data(sealed)
        guard let box = try? AES.GCM.SealedBox(nonce: n, ciphertext: sealed.prefix(sealed.count - 16), tag: sealed.suffix(16)) else { return nil }
        return try? AES.GCM.open(box, using: SymmetricKey(data: key), authenticating: aad)
    }

    static func random(_ count: Int) -> Data {
        var g = SystemRandomNumberGenerator()
        return Data((0 ..< count).map { _ in UInt8.random(in: 0 ... 255, using: &g) })
    }
}
