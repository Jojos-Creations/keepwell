/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
package com.jojoscreations.keepwell

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put

/** The account and vault keys a pairing grant carried. */
public class GrantedKeys(public val accountKey: ByteArray, public val vaultKey: ByteArray)

/** A pairing request this device wrote: the file to write, the code to show, and what to keep in memory until a grant comes. */
public class PairingRequest(
    public val requestId: String,
    /** 39 characters of Crockford base32 in groups of four. Show it only on this device's screen. */
    public val code: String,
    /** The JSON for `pairing/<requestId>.req`. */
    public val file: String,
    public val secret: ByteArray,
    public val keys: X25519KeyPair,
    public val createdAt: Long,
    /** The name both pairing files go under: the request id, or an invite's slot. */
    public val slot: String = requestId,
) {
    public val path: String get() = "pairing/$slot.req"
    public val grantPath: String get() = "pairing/$slot.grant"
    public val expiresAt: Long get() = createdAt + Account.PAIRING_MS
}

/** An invite code as read: the join code goes to the account server, the secret never leaves this device. */
public class Invite(public val joinCode: String, public val secret: ByteArray, public val slot: String)

/** A roster entry as read and checked. */
public class RosterEntry(
    public val deviceId: String,
    public val name: String,
    public val pairedAt: Long,
    /** True when signed under the account key. */
    public val signed: Boolean,
    /** The device's public key, only when its own MAC checks. */
    public val pub: String?,
)

/** The account key's files, as SPEC.md "Account key" and "Pairing" define them, from the side of a device that joins. */
public object Account {
    /** A pairing request is refused by the approver and abandoned by the requester after this long. */
    public const val PAIRING_MS: Long = 10 * 60_000L
    public const val ACCOUNT_FILE: String = "keys/account.json"
    private const val PAIRING_FORMAT = 2
    private const val REQUEST_ID = 8
    private const val SECRET = 16
    private const val JOIN_CODE = 10
    private val json = Json { ignoreUnknownKeys = true }

    /** The key's public name: the first 16 bytes, in hex, of HKDF over it. */
    public fun keyIdOf(key: ByteArray): String = Bytes.hex(Bytes.hkdf(key, "keepwell account v1 id").copyOfRange(0, 16))

    public fun vaultIdOf(vaultKey: ByteArray): String = Bytes.hex(Bytes.hkdf(vaultKey, "keepwell vault v1 id").copyOfRange(0, 16))

    /** The request id for a raw X25519 public key. */
    public fun requestIdOf(devicePub: ByteArray): String = Bytes.hex(Bytes.sha256(devicePub).copyOfRange(0, REQUEST_ID))

    private fun parse(text: String): JsonObject? = try {
        json.parseToJsonElement(text) as? JsonObject
    } catch (_: Exception) {
        null
    }

    private fun JsonObject.string(key: String): String? = (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.content
    // A whole number as JavaScript reads it: 1, 1.0 and 1e0 alike, within the integers a double holds exactly.
    private fun JsonObject.number(key: String): Long? {
        val d = (this[key] as? JsonPrimitive)?.takeIf { !it.isString && it.booleanOrNull == null }?.doubleOrNull ?: return null
        return if (d == Math.rint(d) && Math.abs(d) <= 9_007_199_254_740_991.0) d.toLong() else null
    }

    /**
     * A JSON value as JavaScript's String() writes it, which is what the TypeScript MAC fields hold. A whole number
     * prints without a fraction or exponent, as JavaScript prints it below 1e21; any other number keeps its text.
     */
    internal fun jsText(e: JsonElement?): String? = when (e) {
        is JsonNull -> "null"
        is JsonPrimitive -> {
            val d = if (e.isString || e.booleanOrNull != null) null else e.doubleOrNull
            if (d != null && d == Math.rint(d) && Math.abs(d) < 1e21) java.math.BigDecimal(d).toBigInteger().toString() else e.content
        }
        else -> null
    }

    /**
     * True when `keys/account.json` is signed under `key` and names it. A paired device checks this before using
     * anything in the file, and a device that pairs checks it with the key it receives.
     */
    public fun accountFileSigned(text: String, key: ByteArray): Boolean {
        val a = parse(text) ?: return false
        if (a.number("format") != 1L) return false
        val keyId = a.string("keyId") ?: return false
        val vaultId = a.string("vaultId") ?: return false
        val mac = a.string("mac")?.let(Bytes::fromB64url) ?: return false
        val retired = (a["retired"] as? JsonArray)?.map { (it as? JsonPrimitive)?.takeIf { p -> p.isString }?.content ?: return false } ?: return false
        val parts = mutableListOf<Any>("account", 1, keyId, vaultId)
        when (val pin = a["pin"]) {
            // A missing pin is refused, as keepwell does: only an explicit null means no PIN.
            null -> return false
            JsonNull -> parts.add(0)
            is JsonObject -> {
                val kdf = pin["kdf"] as? JsonObject ?: return false
                parts.add(1)
                for (k in listOf("alg", "memoryKiB", "iterations", "parallelism", "salt")) parts.add(jsText(kdf[k]) ?: "undefined")
                for (k in listOf("nonce", "sealed")) parts.add(jsText(pin[k]) ?: "undefined")
            }
            else -> return false
        }
        parts.add(retired.size)
        parts.addAll(retired)
        val expected = Bytes.hmacSha256(Bytes.hkdf(key, "keepwell account v1 mac"), Bytes.fields(*parts.toTypedArray()))
        return keyIdOf(key) == keyId && Bytes.same(expected, mac)
    }

    /** The key id and vault id `keys/account.json` names, or null when it is not a version 1 account file. */
    public fun accountFileIds(text: String): Pair<String, String>? {
        val a = parse(text) ?: return null
        if (a.number("format") != 1L) return null
        return Pair(a.string("keyId") ?: return null, a.string("vaultId") ?: return null)
    }

    private fun macKeyOf(secret: ByteArray) = Bytes.hkdf(secret, "keepwell pair v1 mac")

    /**
     * An invite code's parts (SPEC.md "Invites"), or null for a code that is not one: the account server's join code,
     * the secret, and the slot the pairing files go under.
     */
    public fun parseInvite(code: String): Invite? {
        val clean = code.uppercase().filter { it != '-' && it !in Bytes.JS_SPACES }.replace(Regex("[IL]"), "1").replace('O', '0')
        if (clean.length != JOIN_CODE + 26) return null
        val joinCode = clean.substring(0, JOIN_CODE)
        if (!joinCode.all { it in "0123456789ABCDEFGHJKMNPQRSTVWXYZ" }) return null
        val secret = Base32.decode(clean.substring(JOIN_CODE), SECRET) ?: return null
        return Invite(joinCode, secret, "invite-" + Bytes.hex(Bytes.hkdf(secret, "keepwell invite v1 slot").copyOf(8)))
    }

    /** A pairing request for an invite: no code to show, since the inviting device grants it on its own. */
    public fun requestInvite(invite: Invite, deviceName: String, createdAt: Long, keys: X25519KeyPair = X25519KeyPair.generate()): PairingRequest {
        val r = requestPairing(deviceName, createdAt, keys, invite.secret)
        return PairingRequest(r.requestId, "", r.file, r.secret, r.keys, r.createdAt, invite.slot)
    }

    /**
     * Makes a pairing request: a fresh key pair and secret unless given for the spec vectors. Write [PairingRequest.file]
     * create-only at [PairingRequest.path], show [PairingRequest.code], and keep the rest in memory only.
     */
    public fun requestPairing(
        deviceName: String,
        createdAt: Long,
        keys: X25519KeyPair = X25519KeyPair.generate(),
        secret: ByteArray = Random.bytes(SECRET),
    ): PairingRequest {
        require(secret.size == SECRET) { "a pairing secret is $SECRET bytes" }
        val pub = keys.publicKey
        val requestId = requestIdOf(pub)
        val devicePub = Bytes.b64url(pub)
        val mac = Bytes.hmacSha256(macKeyOf(secret), Bytes.fields("request", requestId, devicePub, deviceName, createdAt))
        val file = buildJsonObject {
            put("format", PAIRING_FORMAT)
            put("requestId", requestId)
            put("devicePub", devicePub)
            put("deviceName", deviceName)
            put("createdAt", createdAt)
            put("mac", Bytes.b64url(mac))
        }.toString()
        val code = Base32.group(Base32.encode(Bytes.fromHex(requestId) + secret))
        return PairingRequest(requestId, code, file, secret, keys, createdAt)
    }

    /**
     * The keys in a grant, or null when the grant was not made by a device that read this request's code. Checked in
     * the spec's order: the MAC first, then the request id, then HPKE, then that each key matches its id. The caller
     * then checks the account key against `keys/account.json` with [accountFileSigned] and its vault id.
     */
    public fun openGrant(text: String, request: PairingRequest): GrantedKeys? {
        val g = parse(text) ?: return null
        if (g.number("format") != PAIRING_FORMAT.toLong() || g.string("requestId") != request.requestId) return null
        val keyId = g.string("keyId") ?: return null
        val vaultId = g.string("vaultId") ?: return null
        val ephemeral = g.string("ephemeral") ?: return null
        val sealed = g.string("sealed") ?: return null
        val mac = g.string("mac")?.let(Bytes::fromB64url) ?: return null
        val expected = Bytes.hmacSha256(macKeyOf(request.secret), Bytes.fields("grant", PAIRING_FORMAT, request.requestId, keyId, vaultId, ephemeral, sealed))
        if (!Bytes.same(expected, mac)) return null
        val enc = Bytes.fromB64url(ephemeral) ?: return null
        val box = Bytes.fromB64url(sealed) ?: return null
        val aad = Bytes.utf8("keepwell pair v2\n${request.requestId}\n$keyId\n$vaultId")
        val raw = Hpke.openBase(request.keys, enc, Bytes.utf8("keepwell pair v2"), box, aad) ?: return null
        if (raw.size != 64) return null
        val key = raw.copyOfRange(0, 32)
        val vaultKey = raw.copyOfRange(32, 64)
        return if (keyIdOf(key) == keyId && vaultIdOf(vaultKey) == vaultId) GrantedKeys(key, vaultKey) else null
    }

    /** This device's `devices/<device>.json`, signed under the account key, with its public key when it has one. */
    public fun rosterEntryOf(key: ByteArray, deviceId: String, name: String, pairedAt: Long, pub: String?): String {
        val mac = Bytes.hmacSha256(Bytes.hkdf(key, "keepwell device v1 mac"), Bytes.fields("device", 1, deviceId, name, pairedAt))
        return buildJsonObject {
            put("format", 1)
            put("deviceId", deviceId)
            put("name", name)
            put("pairedAt", pairedAt)
            put("mac", Bytes.b64url(mac))
            if (pub != null) {
                put("pub", pub)
                put("keyMac", Bytes.b64url(Bytes.hmacSha256(Bytes.hkdf(key, "keepwell device v1 key"), Bytes.fields("device key", 1, deviceId, pub))))
            }
        }.toString()
    }

    /** A roster entry read from `path`, or null when it is not an entry for that path. */
    public fun readRosterEntry(path: String, text: String, key: ByteArray): RosterEntry? {
        val d = parse(text) ?: return null
        val id = d.string("deviceId") ?: return null
        val name = d.string("name") ?: return null
        val pairedAt = d.number("pairedAt") ?: return null
        if (d.number("format") != 1L || path != "devices/$id.json") return null
        val mac = d.string("mac")?.let(Bytes::fromB64url)
        val signed = mac != null && Bytes.same(mac, Bytes.hmacSha256(Bytes.hkdf(key, "keepwell device v1 mac"), Bytes.fields("device", 1, id, name, pairedAt)))
        val pub = d.string("pub")
        val keyMac = d.string("keyMac")?.let(Bytes::fromB64url)
        val keyed = signed && pub != null && keyMac != null &&
            Bytes.same(keyMac, Bytes.hmacSha256(Bytes.hkdf(key, "keepwell device v1 key"), Bytes.fields("device key", 1, id, pub)))
        return RosterEntry(id, name, pairedAt, signed, if (keyed) pub else null)
    }
}
