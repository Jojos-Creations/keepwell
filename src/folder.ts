/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** The app subfolder a provider keeps its files in, when several apps share one account folder. */
import { SyncError } from './types.js';

// One lowercase path segment: the same on every provider, and safe from Dropbox's case folding.
const FOLDER = /^[a-z0-9][a-z0-9-]{0,62}$/;
// The account-level folders SPEC.md reserves, which an app folder of the same name would collide with, then the names
// OneDrive and SharePoint refuse: Windows device names, and `forms` at the root of a library.
export const RESERVED_FOLDERS: readonly string[] = ['tombstones', 'keys', 'pairing', 'devices', 'streams', 'members', 'areas', 'moved', 'pool', 'files', 'files-list', 'share-keys', 'forms'];
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/;

/**
 * The longest path the account folder itself may have, in characters, counted as OneDrive counts toward its 400 (the
 * library's site path included). Every limit on names inside it is set so a full path fits.
 * @public
 */
export const SYNC_MAX_ACCOUNT_PATH = 100;

export function checkFolder(folder: string | undefined): string | undefined {
  if (folder !== undefined && !FOLDER.test(folder)) throw new SyncError('invalid-name', `app folder ${JSON.stringify(folder)} must be lowercase letters, digits and dashes`);
  if (folder !== undefined && (RESERVED_FOLDERS.includes(folder) || DEVICE_NAME.test(folder))) throw new SyncError('invalid-name', `app folder ${JSON.stringify(folder)} is reserved`);
  return folder;
}
