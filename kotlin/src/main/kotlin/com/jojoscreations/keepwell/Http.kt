/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
package com.jojoscreations.keepwell

import java.io.IOException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URI
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** One HTTP answer: its status, headers by lowercase name, and body. */
public class HttpAnswer(public val status: Int, public val headers: Map<String, String>, public val body: ByteArray) {
    public val text: String get() = String(body, Charsets.UTF_8)
}

/** How keepwell sends a request. Apps can plug in their own client; [UrlConnectionHttp] works on the JVM and Android. */
public fun interface KeepwellHttp {
    public fun send(method: String, url: String, headers: Map<String, String>, body: ByteArray?): HttpAnswer
}

/**
 * [KeepwellHttp] over `HttpURLConnection`, which both the JVM and Android ship, with caching off: a cached store read
 * would hide another device's write. [timeoutMs] bounds connecting and each wait for bytes; [totalMs] bounds the whole
 * request, so a server that sends one byte at a time cannot hold it open. Either throws `SocketTimeoutException`.
 */
public class UrlConnectionHttp(private val timeoutMs: Int = 30_000, private val totalMs: Long = 120_000) : KeepwellHttp {
    override fun send(method: String, url: String, headers: Map<String, String>, body: ByteArray?): HttpAnswer {
        val c = URI(url).toURL().openConnection() as HttpURLConnection
        val timedOut = AtomicBoolean(false)
        // disconnect() from another thread closes the socket, which ends a read blocked inside the connection.
        val deadline = DEADLINES.schedule({
            timedOut.set(true)
            c.disconnect()
        }, totalMs, TimeUnit.MILLISECONDS)
        try {
            c.requestMethod = method
            c.connectTimeout = timeoutMs
            c.readTimeout = timeoutMs
            c.useCaches = false
            c.instanceFollowRedirects = false
            for ((k, v) in headers) c.setRequestProperty(k, v)
            if (body != null) {
                // Buffered, not streamed: a streamed body makes a 401 throw HttpRetryException instead of returning it.
                c.doOutput = true
                c.outputStream.use { it.write(body) }
            }
            val status = c.responseCode
            val stream = if (status >= 400) c.errorStream else c.inputStream
            val bytes = stream?.use { it.readBytes() } ?: ByteArray(0)
            val out = mutableMapOf<String, String>()
            for ((k, v) in c.headerFields) if (k != null && v.isNotEmpty()) out[k.lowercase()] = v.first()
            if (timedOut.get()) throw SocketTimeoutException("$url took longer than $totalMs ms")
            return HttpAnswer(status, out, bytes)
        } catch (e: IOException) {
            if (timedOut.get() && e !is SocketTimeoutException) throw SocketTimeoutException("$url took longer than $totalMs ms").apply { initCause(e) }
            throw e
        } finally {
            deadline.cancel(false)
            c.disconnect()
        }
    }

    private companion object {
        val DEADLINES: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "keepwell-http-deadline").apply { isDaemon = true }
        }
    }
}
