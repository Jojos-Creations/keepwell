/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
package com.jojoscreations.keepwell

/**
 * Where a device keeps its account key and its own private key: the platform's secure store (Android Keystore,
 * iOS Keychain), never ordinary app storage. Keyed by key id, and `device:<device id>` for the device key.
 */
public interface AccountKeyStore {
    public fun get(id: String): ByteArray?
    public fun set(id: String, key: ByteArray)
    public fun delete(id: String)
}

/** An [AccountKeyStore] in memory only, for tests. */
public class MemoryKeyStore : AccountKeyStore {
    private val map = HashMap<String, ByteArray>()
    override fun get(id: String): ByteArray? = synchronized(map) { map[id]?.copyOf() }
    override fun set(id: String, key: ByteArray) {
        synchronized(map) { map[id] = key.copyOf() }
    }
    override fun delete(id: String) {
        synchronized(map) { map.remove(id) }
    }
}

/** What joining gave this device. The vault key is held in memory only. */
public class Joined(public val keyId: String, public val accountKey: ByteArray, public val vaultKey: ByteArray)

/** A device id: 16 characters of base64url, lowercased once, since it names folders on case-folding stores. */
public object DeviceIds {
    public fun generate(): String {
        while (true) {
            val id = Bytes.b64url(Random.bytes(12)).lowercase()
            // SharePoint refuses any name holding `_vti_`.
            if (!id.contains("_vti_")) return id
        }
    }
}

/**
 * Joining an account that another device already set up, by pairing through the folder (SPEC.md "Pairing"). The
 * phone shows the request's code; a paired device approves it; [check] then takes the keys.
 */
public class Joining(
    private val drive: TiamatDrive,
    private val keyStore: AccountKeyStore,
    private val memory: CounterMemory,
    private val deviceId: String,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private val clear = SealedAccount(drive, null, memory, now)

    /** Writes a pairing request and returns it. Show its code on this device only; keep it in memory only. */
    public fun request(deviceName: String): PairingRequest {
        val request = Account.requestPairing(deviceName, now())
        try {
            clear.write(request.path, Bytes.utf8(request.file), null)
        } catch (e: KeepwellException) {
            if (e.code != "conflict") throw e
            // An invite's slot comes from its secret alone, so an earlier try may have left its request there.
            if (clear.read(request.grantPath) != null) throw KeepwellException("conflict", "this invite was already used by a device")
            clear.write(request.path, Bytes.utf8(request.file), clear.read(request.path)?.rev)
        }
        return request
    }

    /**
     * Writes the request an invite asks for (SPEC.md "Invites"); sign in with [Invite.joinCode] first. The inviting
     * device grants it on its own, so nothing is shown; then call [check] every few seconds.
     */
    public fun requestInvite(invite: Invite, deviceName: String): PairingRequest {
        val request = Account.requestInvite(invite, deviceName, now())
        try {
            clear.write(request.path, Bytes.utf8(request.file), null)
        } catch (e: KeepwellException) {
            if (e.code != "conflict") throw e
            // An invite's slot comes from its secret alone, so an earlier try may have left its request there.
            if (clear.read(request.grantPath) != null) throw KeepwellException("conflict", "this invite was already used by a device")
            clear.write(request.path, Bytes.utf8(request.file), clear.read(request.path)?.rev)
        }
        return request
    }

    /**
     * Null while no grant has come. Once one has, checks it in the spec's order, keeps the keys, writes this device's
     * signed roster entry and deletes both pairing files. Throws `expired` after ten minutes, `wrong-code` for a grant
     * that does not check (left in place, since a forgery may sit beside a real grant still to come).
     */
    public fun check(request: PairingRequest): Joined? {
        val grant = clear.read(request.grantPath)
        if (grant == null) {
            if (now() <= request.expiresAt) return null
            clear.remove(request.path)
            throw KeepwellException("expired", "the pairing request expired before another device approved it")
        }
        val keys = Account.openGrant(String(grant.bytes, Charsets.UTF_8), request)
            ?: throw KeepwellException("wrong-code", "the pairing grant was not made by a device that read this code")
        val keyId = Account.keyIdOf(keys.accountKey)
        val accountText = clear.read(Account.ACCOUNT_FILE)?.let { String(it.bytes, Charsets.UTF_8) }
        val ids = accountText?.let(Account::accountFileIds)
        if (ids == null || ids.first != keyId) throw KeepwellException("wrong-code", "the granted key is not this account key")
        if (!Account.accountFileSigned(accountText, keys.accountKey)) throw KeepwellException("changed", "the account file is not signed by the granted key")
        if (ids.second != Account.vaultIdOf(keys.vaultKey)) throw KeepwellException("wrong-code", "the granted vault key is not this account's")
        keyStore.set(keyId, keys.accountKey)
        keyStore.set("device:$deviceId", request.keys.privateKey)
        for (f in listOf(request.grantPath, request.path)) clear.remove(f)
        val account = SealedAccount(drive, keys.accountKey, memory, now)
        val path = "devices/$deviceId.json"
        val entry = Account.rosterEntryOf(keys.accountKey, deviceId, deviceNameOf(request), now(), Bytes.b64url(request.keys.publicKey))
        account.write(path, Bytes.utf8(entry), account.read(path)?.rev)
        return Joined(keyId, keys.accountKey, keys.vaultKey)
    }

    private fun deviceNameOf(request: PairingRequest): String =
        ((kotlinx.serialization.json.Json.parseToJsonElement(request.file) as kotlinx.serialization.json.JsonObject)["deviceName"] as kotlinx.serialization.json.JsonPrimitive).content
}
