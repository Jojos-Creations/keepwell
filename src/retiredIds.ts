/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
// Key ids a rotation retired, as this process has seen them under a checked account file. A space handle made before
// the rotation still carries the old key, and nothing else tells sealLockedSpace that key is gone.
const retired = new Set<string>();

export const noteRetired = (ids: readonly unknown[] | undefined) => {
  for (const id of ids ?? []) if (typeof id === 'string') retired.add(id);
};

export const isRetired = (keyId: string) => retired.has(keyId);
