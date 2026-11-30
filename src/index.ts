/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */
/**
 * keepwell: keep an app's documents in the user's own Dropbox, Google Drive, OneDrive or always-on home computer, one
 * plain file each, or sealed in Tiamat Drive.
 * It moves named documents, text or bytes, and never reads them, so any app can sync its own shapes through it.
 * @packageDocumentation
 */
export { SYNC_MAX_FILE_NAME, SYNC_README_FILE, createSync } from './engine.js';
export type { Sync, SyncConflict, SyncDoc, SyncOptions, SyncPushDoc, SyncStatus } from './engine.js';
export { dropbox } from './dropbox.js';
export type { DropboxOptions } from './dropbox.js';
export { googleDrive } from './googleDrive.js';
export type { GoogleDriveOptions } from './googleDrive.js';
export { onedrive } from './onedrive.js';
export type { OneDriveLibrary, OneDriveOptions } from './onedrive.js';
export { tiamat } from './tiamat.js';
export type { TiamatOptions } from './tiamat.js';
export { tiamatEvents } from './tiamatEvents.js';
export type { TiamatEvents, TiamatEventsOptions } from './tiamatEvents.js';
export { home } from './home.js';
export type { HomeOptions } from './home.js';
export { createHomeHost, relayFreeInvite } from './homeHost.js';
export { HOME_LOCAL_URL, localHome } from './homeListener.js';
export type { HomeDevice, HomeFiles, HomeHost, HomeHostOptions, HomeMesh, HomeMeshOptions, HomeMeshPeer, HomeMirror, HomeMirrorOptions } from './homeHost.js';
export { DEFAULT_ICE_SERVERS, homeDirectAcceptor, serveHomeMailbox, syncMailbox } from './homeDirect.js';
export type { HomeDirectAcceptorOptions, HomeDirectRtc, HomeMailbox } from './homeDirect.js';
export { connectHomeRelay } from './homeRelay.js';
export { HOME_REQUEST_HEAD_BYTES, homeVersionNotice } from './homeChannel.js';
export type { HomeRelayConnection, HomeRelayOptions } from './homeRelay.js';
export { prfPasskeyLock } from './recoveryCopy.js';
export type { SyncLockedRecoveryCopy, SyncPasskeyLock, SyncPinVault, SyncRecoveryCopy, SyncRecoveryCopyStatus, SyncRecoveryLockKind } from './recoveryCopy.js';
export { memorySyncProvider } from './memory.js';
export { pool } from './pool.js';
export { autoBalance, poolFromSettings, readPoolSettings } from './poolSettings.js';
export type { SyncAutoBalanceOptions, SyncPoolSettings, SyncPoolSettingsDrive } from './poolSettings.js';
export { removeOldCopy } from './moveCleanup.js';
export type { SyncRemoveOldCopyResult } from './moveCleanup.js';
export type { SyncPool, SyncPoolBalanceOptions, SyncPoolBalanceResult, SyncPoolCopies, SyncPoolDrive, SyncPoolDriveStatus, SyncPoolOptions, SyncPoolStatus } from './pool.js';
export type { SyncRequestOptions } from './http.js';
export { SyncError } from './types.js';
export { describeSyncError } from './describe.js';
export { SYNC_FORMATS, SYNC_KEEPWELL_VERSION, syncReads, syncSpeaks } from './formats.js';
export type { SyncFormat, SyncSpeaks } from './formats.js';
export type { SyncErrorCode, SyncKeyChange, SyncShareKey, SyncIdentity, SyncIdentityProvider, SyncKv, SyncOAuth, SyncProvider, SyncRemoteEntry, SyncRemoteFile, SyncStoreLock, SyncStoreLockStatus, SyncTokens } from './types.js';
export { SYNC_FILE_CHUNK_BYTES, fileKeyId, fileVersionInfo, readFileVersion } from './files.js';
export { SYNC_FILES_BIN_DAYS } from './filesList.js';
export type { SyncFilesEntry, SyncFilesList, SyncFilesListing, SyncFilesReseal } from './filesList.js';
export type { SyncFilesKey } from './filesKey.js';
export { SYNC_WEB_ALLOW_MS, answerWebAllow, isWebAllowRequestId, startWebAllow, webAllowBlockedUntil, webAllowRequestId } from './webAllow.js';
export type { SyncWebAllowAnswer, SyncWebAllowAnswerOptions, SyncWebAllowGrant, SyncWebAllowOpened, SyncWebAllowRequest, SyncWebAllowRequestIdResult, SyncWebAllowWaitOptions } from './webAllow.js';
export { SYNC_FILE_KEEP_DAYS, SYNC_FILE_KEEP_OPTIONS } from './fileHistory.js';
export type { SyncFileHistory, SyncFileHistoryVersion, SyncFileKeepOptions, SyncFileSweepResult } from './fileHistory.js';
export type { SyncFileProgress, SyncFileReadOptions, SyncFileRangeSource, SyncFileReader, SyncFileSource, SyncFileUploadOptions, SyncFileVersion, SyncFileVersionEntry } from './files.js';
export { SYNC_MAX_STREAM_NAME } from './streams.js';
export type { SyncChunk, SyncChunkKind, SyncStreamOptions } from './streams.js';
export { SYNC_MAX_ACCOUNT_PATH } from './folder.js';
export { memoryKeyStore } from './account.js';
export type { SyncArea, SyncAreaKey, SyncAreaKeys, SyncAreaReads } from './areas.js';
export type { SyncPlacement, SyncPolicy, SyncPolicyChange } from './policy.js';
export { limitedFiles, placeCopies } from './placement.js';
export type { PlacementChoice, PlacementHolder } from './placement.js';
export type { SyncPeople, SyncPerson, SyncPersonLink } from './people.js';
export type { SyncFounding, SyncMember, SyncMemberOptions, SyncMembership, SyncPairingOptions, SyncRole } from './members.js';
export type { SyncDevice, SyncInvite, SyncKeyStatus, SyncKeyStore, SyncPairingRequest, SyncRetiredKey, SyncRetiredKeys, SyncRevocation, SyncRevokeOptions, SyncVaultStatus } from './account.js';
export { prfBiometricKey } from './biometric.js';
export type { SyncBiometricKey } from './biometric.js';
export { SYNC_PIN_PARAMS } from './vault.js';
export type { SyncArgon2id, SyncPinParams } from './vault.js';
export { createLockedSpace, readLockedCard, rekeyLockedSpace, rewrapLockedSpace, sealLockedSpace, unlockLockedSpace } from './locked.js';
export type { SyncLockedCard, SyncLockedSpace } from './locked.js';
export { automergeStorage } from './automerge.js';
export type { SyncAutomergeOptions, SyncAutomergeStorage, SyncStorageAdapter, SyncStorageKey } from './automerge.js';
export { moveAccount } from './move.js';
export type { SyncMoveOptions, SyncMoveProgress, SyncMoveResult } from './move.js';
export { PIN_LENGTH, pinEntry } from './pinEntry.js';
export type { PinEntry, PinEntryStage, PinEntryState } from './pinEntry.js';
export { box } from './box.js';
export type { Box, BoxFile, BoxOpenAs, BoxOpenOptions, BoxOptions, BoxSaveOptions, BoxSetupOptions, BoxSetupResult, BoxStatus } from './box.js';
export { createSyncSession } from './session.js';
export type { SyncSession, SyncSessionHost, SyncSessionOptions, SyncSessionState, SyncTimers } from './session.js';
export { fileShares, openShareLink } from './shares.js';
export type { SyncFileHead, SyncFileShares, SyncFileSharesOptions, SyncSafetyCode, SyncShare, SyncShareCard, SyncShareReportReason, SyncShareUpload, SyncSharedFile } from './shares.js';
export { SHARE_REPORT_REASONS } from './shares.js';
export { sharingSafetyCode } from './safetyCode.js';
export { sharedCollections } from './sharedCollections.js';
export type {
  SyncCollection,
  SyncCollectionEntry,
  SyncCollectionInviteCard,
  SyncCollectionList,
  SyncCollectionMember,
  SyncCollectionPin,
  SyncCollectionPins,
  SyncCollectionStatus,
  SyncCollections,
  SyncCollectionsOptions,
  SyncSharedLimit,
} from './sharedCollections.js';
export type { CollectionInvite, CollectionKind } from './collections.js';
export type { CollectionRole } from './collectionCheck.js';
export { trustedAccounts } from './trust.js';
export type { SyncTrustAnswer, SyncTrustExchange, SyncTrusted, SyncTrustedAccounts, SyncTrustedAccountsOptions } from './trust.js';
export { directSends } from './sends.js';
export type { SyncDirectSends, SyncDirectSendsOptions, SyncOffer, SyncReceivedFile, SyncSent } from './sends.js';
export { downloadFile } from './download.js';
export type { SyncDownloadOptions, SyncDownloadProgress, SyncFileRoute } from './download.js';
export { nearbyShare, openNearbyLink } from './nearby.js';
export type { SyncNearbyAddress, SyncNearbyAnswer, SyncNearbyFile, SyncNearbyOptions, SyncNearbyShare } from './nearby.js';
export { handoff } from './handoff.js';
export { linkedDevices } from './linked.js';
export type { LinkedDevice, LinkedDevices, LinkedDevicesOptions } from './linked.js';
export type { SyncHandoff, SyncHandoffAttachment, SyncHandoffFile, SyncHandoffItem, SyncHandoffOptions, SyncHandoffPutOptions, SyncHandoffState } from './handoff.js';
