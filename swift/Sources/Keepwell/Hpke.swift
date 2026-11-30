/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
import Crypto
import Foundation

/// HPKE (RFC 9180) with DHKEM(X25519, HKDF-SHA256), HKDF-SHA256 and AES-256-GCM, single-shot, as SPEC.md "HPKE" uses
/// it. Only the recipient side is here: a phone opens what a paired device seals to it.
public enum Hpke {
    private static let suite = HPKE.Ciphersuite(kem: .Curve25519_HKDF_SHA256, kdf: .HKDF_SHA256, aead: .AES_GCM_256)

    /// Base mode: the plaintext, or nil when `enc` is not a key or the message does not open.
    public static func openBase(own: Curve25519.KeyAgreement.PrivateKey, enc: Data, info: Data, sealed: Data, aad: Data) -> Data? {
        guard enc.count == 32, var recipient = try? HPKE.Recipient(privateKey: own, ciphersuite: suite, info: info, encapsulatedKey: enc) else { return nil }
        return try? recipient.open(sealed, authenticating: aad)
    }

    /// Auth mode: as ``openBase(own:enc:info:sealed:aad:)``, also proving the message came from the static key `from`.
    public static func openAuth(own: Curve25519.KeyAgreement.PrivateKey, from: Data, enc: Data, info: Data, sealed: Data, aad: Data) -> Data? {
        guard enc.count == 32, let sender = try? Curve25519.KeyAgreement.PublicKey(rawRepresentation: from),
              var recipient = try? HPKE.Recipient(privateKey: own, ciphersuite: suite, info: info, encapsulatedKey: enc, authenticatedBy: sender)
        else { return nil }
        return try? recipient.open(sealed, authenticating: aad)
    }
}
