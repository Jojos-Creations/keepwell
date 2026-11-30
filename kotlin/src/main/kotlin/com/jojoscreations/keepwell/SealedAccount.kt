/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
package com.jojoscreations.keepwell

/**
 * What a device remembers of each sealed path: the highest counter it has read or written there. Kept with the
 * sign-in and cleared at sign-out, so a store that hands back an older body is caught.
 */
public interface CounterMemory {
    public fun seen(path: String): Long?
    public fun note(path: String, counter: Long)
    public fun forget(path: String)
}

/** A [CounterMemory] in memory only, for tests. */
public class MemoryCounters : CounterMemory {
    private val map = HashMap<String, Long>()
    override fun seen(path: String): Long? = synchronized(map) { map[path] }
    override fun note(path: String, counter: Long) {
        synchronized(map) { map[path] = maxOf(map[path] ?: 0, counter) }
    }
    override fun forget(path: String) {
        synchronized(map) { map.remove(path) }
    }
}

/** A file read from the account: its bytes, edit time and the store's revision for a later write. */
public class AccountFile(public val bytes: ByteArray, public val modifiedAt: Long, public val rev: String)

/**
 * The whole account on Tiamat Drive as plain paths: `keys/account.json`, `devices/<id>.json`, `player/<file>`. Clear
 * paths go to the store as they are; every other path and body is sealed under the account key, as SPEC.md "Tiamat
 * Drive" says, with the rollback counter checked on read.
 */
public class SealedAccount(
    private val drive: TiamatDrive,
    accountKey: ByteArray?,
    private val memory: CounterMemory,
    private val now: () -> Long = System::currentTimeMillis,
) {
    private companion object {
        // Delete logs keep 90 days, so a counter older than that may belong to a file deleted and made again unseen.
        const val FORGET_AFTER_MS = 90L * 24 * 60 * 60 * 1000
    }

    private val sealed = accountKey?.let(SealedStore::of)

    private fun keys(): SealedStore = sealed ?: throw KeepwellException("not-paired", "this device does not hold the account key")
    private fun nameOf(path: String) = if (SealedStore.isClear(path)) path else keys().sealName(path)

    /** The file at `path`, or null. Throws `unreadable` for a body that does not open and `rolled-back` for an older one. */
    public fun read(path: String): AccountFile? {
        val file = drive.read(nameOf(path)) ?: return null
        if (SealedStore.isClear(path)) return AccountFile(file.bytes, file.modifiedAt, file.rev)
        val opened = keys().openBody(path, file.bytes, file.modifiedAt)
            ?: throw KeepwellException("unreadable", "$path in the store was not sealed with this account key")
        if (SealedStore.isCounted(path)) {
            val seen = memory.seen(path)
            val stale = seen != null && seen < now() - FORGET_AFTER_MS
            if (seen != null && !stale && (opened.counter == null || opened.counter < seen)) {
                throw KeepwellException("rolled-back", "the store handed back an older $path")
            }
            if (opened.counter != null && opened.counter > 0) memory.note(path, opened.counter)
        }
        return AccountFile(opened.bytes, file.modifiedAt, file.rev)
    }

    /** Writes `path` over `ifRev`, or creates it when null; returns the new revision. */
    public fun write(path: String, bytes: ByteArray, ifRev: String?, modifiedAt: Long = now()): String {
        if (SealedStore.isClear(path)) return drive.write(path, bytes, ifRev, modifiedAt)
        val counter = if (SealedStore.isCounted(path)) maxOf((memory.seen(path) ?: 0) + 1, now()) else 0
        val rev = drive.write(keys().sealName(path), keys().sealBody(path, bytes, modifiedAt, counter), ifRev, modifiedAt)
        if (counter > 0) memory.note(path, counter)
        return rev
    }

    /** Creates each file whose path is free, in batches; for stream chunks, whose name is their content. */
    public fun createAll(files: List<Pair<String, ByteArray>>, modifiedAt: Long = now()) {
        drive.batch(files.map { (path, bytes) -> NewFile(nameOf(path), if (SealedStore.isClear(path)) bytes else keys().sealBody(path, bytes, modifiedAt, 0), modifiedAt) })
    }

    public fun remove(path: String) {
        drive.remove(nameOf(path))
        memory.forget(path)
    }

    /** Every path in the account this key opens, with its edit time. Names it does not open, and 0.4 names, are skipped. */
    public fun list(): List<Pair<String, Long>> = drive.list().mapNotNull { e ->
        if (SealedStore.isClear(e.name)) e.name to e.modifiedAt else sealed?.openName(e.name)?.let { it to e.modifiedAt }
    }
}
