/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
package com.jojoscreations.keepwell

import java.security.SecureRandom

internal object Random {
    private val source = SecureRandom()
    fun bytes(n: Int): ByteArray = ByteArray(n).also { source.nextBytes(it) }
}
