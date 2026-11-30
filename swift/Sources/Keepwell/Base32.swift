/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import Foundation

/// Crockford's base32 as pairing and recovery codes use it: no I, L, O or U, so a code typed from a screen has no
/// look-alikes.
public enum Base32 {
    private static let alphabet = Array("0123456789ABCDEFGHJKMNPQRSTVWXYZ")

    public static func encode(_ bytes: Data) -> String {
        var bits = 0
        var value = 0
        var out = ""
        for b in bytes {
            value = (value << 8) | Int(b)
            bits += 8
            while bits >= 5 {
                out.append(alphabet[(value >> (bits - 5)) & 31])
                bits -= 5
            }
            value &= (1 << bits) - 1
        }
        if bits > 0 { out.append(alphabet[(value << (5 - bits)) & 31]) }
        return out
    }

    /// Groups of four joined by dashes, as a code is shown.
    public static func group(_ code: String) -> String {
        let chars = Array(code)
        return stride(from: 0, to: chars.count, by: 4).map { String(chars[$0 ..< min($0 + 4, chars.count)]) }.joined(separator: "-")
    }

    /// Reads a code as typed: any case, dashes and spaces ignored, I and L read as 1 and O as 0. Nil when it is not
    /// exactly `length` bytes or its padding bits are not zero, so each byte string has exactly one code.
    public static func decode(_ code: String, length: Int) -> Data? {
        let clean = Bytes.typedCode(code).map { c -> Character in
            switch c {
            case "I", "L": return "1"
            case "O": return "0"
            default: return c
            }
        }
        guard clean.count == (length * 8 + 4) / 5 else { return nil }
        var out = Data(count: length)
        var bits = 0
        var value = 0
        var at = 0
        for ch in clean {
            guard let v = alphabet.firstIndex(of: ch) else { return nil }
            value = ((value << 5) | v) & 0xFFFF
            bits += 5
            if bits >= 8 {
                if at < length {
                    out[at] = UInt8((value >> (bits - 8)) & 255)
                    at += 1
                }
                bits -= 8
            }
        }
        guard value & ((1 << bits) - 1) == 0 else { return nil }
        return out
    }
}
