/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import Foundation

/// Document, stream and app folder names, as SPEC.md "File names" and "Account folder" define them.
public enum Names {
    /// The longest file name a document may take, in characters after encoding.
    public static let maxFileName = 235
    /// The longest folder name a stream may take, in characters after encoding.
    public static let maxStreamName = 128

    private static let plain = Set("abcdefghijklmnopqrstuvwxyz0123456789-!~'()".utf8)
    private static let reservedFolders: Set<String> = ["tombstones", "keys", "pairing", "devices", "streams", "members", "areas", "moved", "pool", "files", "files-list", "forms"]

    private static func isDeviceName(_ s: String) -> Bool {
        let lower = s.lowercased()
        if ["con", "prn", "aux", "nul"].contains(lower) { return true }
        let chars = Array(lower)
        return chars.count == 4 && (lower.hasPrefix("com") || lower.hasPrefix("lpt")) && chars[3].isASCII && chars[3].isNumber
    }

    /// The file name for a document or stream name, with no length check. Every UTF-8 byte but lowercase letters,
    /// digits and `- ! ~ ' ( )` is percent-encoded, which is steps 1 and 2 of the spec in one pass.
    public static func fileOf(_ name: String) -> String {
        var out = ""
        for b in name.utf8 {
            if plain.contains(b) { out.append(Character(UnicodeScalar(b))) } else { out += String(format: "%%%02X", b) }
        }
        if isDeviceName(out) || out.lowercased() == "forms", let first = out.utf8.first {
            return String(format: "%%%02X", first) + out.dropFirst()
        }
        return out
    }

    /// A document's file name, refusing an empty name and one longer than ``maxFileName`` once encoded.
    public static func documentFileOf(_ name: String) throws -> String {
        if name.isEmpty { throw KeepwellError("invalid-name", "a document needs a name") }
        let file = fileOf(name)
        if file.count > maxFileName { throw KeepwellError("invalid-name", "the name is \(file.count) characters once encoded, over \(maxFileName)") }
        return file
    }

    /// The name a file name stands for, or nil when it is not valid percent-encoded UTF-8.
    public static func nameOf(_ file: String) -> String? {
        var bytes = [UInt8]()
        let chars = Array(file.utf8)
        var i = 0
        while i < chars.count {
            if chars[i] == UInt8(ascii: "%") {
                // UInt8(_:radix:) takes a sign, which decodeURIComponent refuses.
                guard i + 2 < chars.count, chars[i + 1 ... i + 2].allSatisfy(Bytes.isHexDigit),
                      let v = UInt8(String(decoding: chars[i + 1 ... i + 2], as: UTF8.self), radix: 16) else { return nil }
                bytes.append(v)
                i += 3
            } else {
                bytes.append(chars[i])
                i += 1
            }
        }
        return String(validatingUTF8CString: bytes)
    }

    /// True for a name an app folder may take.
    public static func isAppFolder(_ name: String) -> Bool {
        let chars = Array(name.utf8)
        guard (1 ... 63).contains(chars.count), chars[0] != UInt8(ascii: "-") else { return false }
        let allowed = Set("abcdefghijklmnopqrstuvwxyz0123456789-".utf8)
        guard chars.allSatisfy({ allowed.contains($0) }) else { return false }
        return !reservedFolders.contains(name) && !isDeviceName(name)
    }

    /// `streams/<stream>/` for a stream name, refusing an empty one and one over ``maxStreamName`` once encoded.
    public static func streamFolder(_ stream: String) throws -> String {
        if stream.isEmpty { throw KeepwellError("invalid-name", "a stream needs a name") }
        let file = fileOf(stream)
        if file.count > maxStreamName { throw KeepwellError("invalid-name", "the stream name is \(file.count) characters as a folder name, over \(maxStreamName)") }
        return "streams/\(file)/"
    }
}

extension String {
    /// A string from UTF-8 bytes, or nil when they are not valid UTF-8.
    init?(validatingUTF8CString bytes: [UInt8]) {
        guard let s = String(bytes: bytes, encoding: .utf8) else { return nil }
        self = s
    }
}
