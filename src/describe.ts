/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/** Short user-facing text for every failure, so apps on one account word them alike. */
import { SyncError, type SyncErrorCode } from './types.js';

const TEXT: Record<SyncErrorCode, string> = {
  'signed-out': "You're signed out. Sign in again to keep syncing.",
  conflict: 'Another device changed this at the same moment. Try again.',
  unauthorized: 'Your sign-in has expired. Sign in again to keep syncing.',
  'sign-in-failed': "Sign-in didn't finish. Try again.",
  'invalid-name': "That name can't be saved. Try a shorter one.",
  unreadable: "Some saved data couldn't be read. It may be damaged, or saved by a newer version of the app.",
  'not-paired': "This device isn't connected to your account. Connect it from another device, or use your recovery code.",
  'not-member': "Your place in this account doesn't allow that. Ask someone who manages the account.",
  'already-set-up': 'Your account is already set up on another device. Connect this device from that one instead.',
  'wrong-code': "That code doesn't match. Check it and try again.",
  expired: 'That code has expired. Start again to get a new one.',
  locked: 'Enter your PIN to continue.',
  quota: 'Your storage is full. Free up space or change your plan to keep syncing.',
  'not-stored': 'No copy of your recovery code is saved.',
  'rolled-back': 'The server sent an older copy of your data than this device already has, so it was not used.',
  'relay-not-allowed': "Your devices can't reach each other directly right now. Allow the Tiamat relay to sync anyway; it can't read your data.",
  moved: 'Your synced data moved to another storage. Sign in there to keep syncing.',
  'not-shared': "This file isn't shared with you anymore, or the link is wrong.",
  'taken-down': 'This shared file was taken down after a copyright complaint.',
  'key-changed': "This person's sharing key changed, so nothing was shared. Check with them before you share again.",
  'update-needed': 'This app is too old to read your synced data. Update the app to keep syncing.',
  http: "Something went wrong on the server. We'll try again soon.",
};
const UPDATE_OTHER = 'Your other device runs an older version of the app. Update the app there, then try again.';
const OFFLINE = "You're offline, or the service can't be reached. Changes will sync when you're back online.";

/**
 * One short sentence, in sentence case and without jargon, to show the user for a failure: a {@link SyncErrorCode},
 * a {@link SyncError}, or anything else a sync call rejected with, which is a network failure passed through from
 * `fetch` and reads as being offline. Every code has its own text, and `update-needed` has one for each side that may be the outdated one; the wording may improve between versions, so do
 * not match on it.
 * @public
 */
export function describeSyncError(error: unknown): string {
  if (error instanceof SyncError && error.outdated === 'other-device') return UPDATE_OTHER;
  const code = error instanceof SyncError ? error.code : error;
  return typeof code === 'string' && Object.hasOwn(TEXT, code) ? TEXT[code as SyncErrorCode] : OFFLINE;
}
