// Shared Operation-value classifications, confirmed against two real
// Purview exports (not an exhaustive Microsoft-documented list -- the
// real export's own Operation values seen so far: PageViewedExtended,
// FileAccessed, FileAccessedExtended, FilePreviewed, FileDownloaded,
// TeamsSessionStarted, ListViewed, FileSyncUploadedFull,
// AnonymousLinkUsed, UserLoggedIn, PageViewed, FileSyncDownloadedFull,
// SharingLinkUsed, FileModified, FolderCreated). routes/analysis.js's
// own summary cards and every detector below both read from here, so
// the two can never silently drift apart on what counts as a
// "download" vs a "preview."
//
// DOWNLOAD_OPERATIONS deliberately excludes FilePreviewed/FileAccessed/
// FileAccessedExtended -- spec section 6 explicitly forbids treating a
// preview as a download, and FileAccessed* is a broader "the file was
// touched" event, not evidence it left the service.
const DOWNLOAD_OPERATIONS = new Set(['FileDownloaded', 'FileSyncDownloadedFull']);
const PREVIEW_OPERATIONS = new Set(['FilePreviewed']);
const ACCESS_OPERATIONS = new Set(['FileAccessed', 'FileAccessedExtended']);
const SHARING_OPERATIONS = new Set(['AnonymousLinkUsed', 'SharingLinkUsed', 'SharingInvitationCreated', 'AddedToSecureLink', 'SharingSet']);
const SYNC_OPERATIONS = new Set(['FileSyncUploadedFull', 'FileSyncDownloadedFull']);
const TEAMS_OPERATIONS = new Set(['TeamsSessionStarted']);
const AUTH_OPERATIONS = new Set(['UserLoggedIn', 'UserLoginFailed']);

module.exports = {
  DOWNLOAD_OPERATIONS,
  PREVIEW_OPERATIONS,
  ACCESS_OPERATIONS,
  SHARING_OPERATIONS,
  SYNC_OPERATIONS,
  TEAMS_OPERATIONS,
  AUTH_OPERATIONS,
};
