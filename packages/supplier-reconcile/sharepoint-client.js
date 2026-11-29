const axios = require('axios');

// Reuses Invoice Intake's own Entra app-only credentials (Sites.Selected,
// already granted on the "General" site -- see
// packages/invoice-intake/sharepoint-client.js's own comment for how that
// grant was set up) rather than a brand-new Entra app registration: this
// package uploads to a DIFFERENT folder on the exact same SharePoint site
// ("https://ambientitptyltd.sharepoint.com/sites/General"), and a
// Sites.Selected grant is scoped to the whole site, not one folder --
// there's nothing a second app registration would add here except a
// second admin-consent step to go ask for. getToken()/graphGet()/
// resolveDriveId()/ensureFolderPath()/listFolderChildren()/uploadFile()
// below are copied near-verbatim from that file for the same reason
// invoice-intake's own were copied from meeting-prep's -- small enough
// that a shared package would be more ceremony than the code it saves.
const {
  AZURE_INVOICE_INTAKE_SP_CLIENTID: CLIENT_ID,
  AZURE_INVOICE_INTAKE_SP_VALUE: CLIENT_SECRET,
  AZURE_INVOICE_INTAKE_SP_TENANT: TENANT_ID,
  AZURE_INVOICE_INTAKE_SP_SITE_ID: SITE_ID,
} = process.env;

function sharepointReconcileConfigured() {
  return !!(CLIENT_ID && CLIENT_SECRET && TENANT_ID && SITE_ID);
}

let tokenCache = null; // { token, expiresAt }
async function getToken() {
  if (tokenCache && Date.now() < tokenCache.expiresAt) return tokenCache.token;
  const res = await axios.post(
    `https://login.microsoftonline.com/${TENANT_ID}/oauth2/v2.0/token`,
    new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      scope: 'https://graph.microsoft.com/.default',
    }).toString(),
    { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
  );
  tokenCache = { token: res.data.access_token, expiresAt: Date.now() + (res.data.expires_in - 60) * 1000 };
  return tokenCache.token;
}

async function graphGet(token, url) {
  const res = await axios.get(url, { headers: { Authorization: `Bearer ${token}` } });
  return res.data;
}

async function ensureChildFolder(token, driveId, parentItemId, folderName) {
  const res = await axios
    .post(
      `https://graph.microsoft.com/v1.0/drives/${driveId}/items/${parentItemId}/children`,
      { name: folderName, folder: {}, '@microsoft.graph.conflictBehavior': 'fail' },
      { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
    )
    .catch((err) => {
      if (err.response?.status === 409) return null; // real folder-already-exists conflict -- look it up instead of failing
      throw err;
    });
  if (res) return res.data;
  const existing = await graphGet(token, `https://graph.microsoft.com/v1.0/drives/${driveId}/items/${parentItemId}:/${encodeURIComponent(folderName)}`);
  return existing;
}

// Same library resolved by name as invoice-intake's own -- "Documents" is
// this site's default document library's real Graph `name` (displays as
// "Shared Documents" in the UI/webUrl -- a standard SharePoint quirk).
const LIBRARY_NAME = 'Documents';

let driveIdCache = null;
async function resolveDriveId() {
  if (driveIdCache) return driveIdCache;
  const token = await getToken();
  const drives = await graphGet(token, `https://graph.microsoft.com/v1.0/sites/${SITE_ID}/drives?$select=id,name`);
  const drive = drives.value.find((d) => d.name === LIBRARY_NAME);
  if (!drive) throw new Error(`Could not resolve "${LIBRARY_NAME}" library on site id "${SITE_ID}".`);
  driveIdCache = drive.id;
  return driveIdCache;
}

// `folder` is Graph's own facet (an object, present only on folders) --
// included so callers can tell a folder from a file without a second
// round trip or a try/listing-its-children probe (see
// server.js's own listSupplierFiles(), which recurses into arbitrarily
// nested subfolders this way for suppliers filed by Month/Client/etc).
async function listFolderChildren(driveId, relativePath) {
  const token = await getToken();
  let url = `https://graph.microsoft.com/v1.0/drives/${driveId}/root:/${relativePath
    .split('/')
    .map(encodeURIComponent)
    .join('/')}:/children?$select=id,name,size,webUrl,folder&$top=200`;
  const all = [];
  while (url) {
    const data = await graphGet(token, url);
    all.push(...data.value);
    url = data['@odata.nextLink'] || null;
  }
  return all;
}

async function ensureFolderPath(driveId, relativePath) {
  const token = await getToken();
  const rootItem = await graphGet(token, `https://graph.microsoft.com/v1.0/drives/${driveId}/root`);
  let parentId = rootItem.id;
  for (const segment of relativePath.split('/').filter(Boolean)) {
    const folder = await ensureChildFolder(token, driveId, parentId, segment);
    parentId = folder.id;
  }
  return parentId;
}

// Simple-upload PUT -- fine for reconciliation spreadsheets/PDFs,
// comfortably under Graph's 4MB simple-upload ceiling (server.js's own
// multer limit is set well below that). Returns the created driveItem,
// including `webUrl` -- a ready-made browser link to the file, same
// reasoning invoice-intake's own ingest.js captures it for its log page
// rather than reconstructing a URL by hand later.
async function uploadFile(driveId, folderRelativePath, filename, buffer, contentType) {
  const token = await getToken();
  const path = `${folderRelativePath}/${filename}`.split('/').map(encodeURIComponent).join('/');
  const res = await axios.put(`https://graph.microsoft.com/v1.0/drives/${driveId}/root:/${path}:/content`, buffer, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': contentType || 'application/octet-stream' },
    maxBodyLength: Infinity,
  });
  return res.data;
}

// Reads a file's own current content back from SharePoint -- used by the
// Foxit reconciliation route (and any supplier-specific one after it) so
// the uploaded file itself stays the one source of truth: nothing parsed
// out of it is ever cached in data.db, a re-check later always reads
// exactly what's in SharePoint right now.
async function downloadFile(driveId, folderRelativePath, filename) {
  const token = await getToken();
  const path = `${folderRelativePath}/${filename}`.split('/').map(encodeURIComponent).join('/');
  const res = await axios.get(`https://graph.microsoft.com/v1.0/drives/${driveId}/root:/${path}:/content`, {
    headers: { Authorization: `Bearer ${token}` },
    responseType: 'arraybuffer',
  });
  return Buffer.from(res.data);
}

// Renames a file in place (same parent folder) -- used to bring an
// already-uploaded file's name in line with the "YYYY-MM " content-match
// convention monthPrefixedFilename() enforces for new uploads (by
// request, Nov 2026: "rename files to match the content if not already
// noted"), without re-uploading its bytes. Returns the updated driveItem
// (its `webUrl` reflects the NEW name).
async function renameFile(driveId, folderRelativePath, oldName, newName) {
  const token = await getToken();
  const path = `${folderRelativePath}/${oldName}`.split('/').map(encodeURIComponent).join('/');
  const res = await axios.patch(
    `https://graph.microsoft.com/v1.0/drives/${driveId}/root:/${path}:`,
    { name: newName },
    { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
  );
  return res.data;
}

// Moves a file to a different folder (optionally renaming it at the same
// time) without re-uploading its bytes -- same single PATCH mechanism
// renameFile() above already uses, just also setting `parentReference`.
// Addressed by the destination folder's own item id (confirmed live: a
// `parentReference.path` string was rejected as "Invalid request" --
// `parentReference.id` is the reliable form), which is exactly what
// ensureFolderPath() already returns, so callers pass that straight
// through rather than this function re-resolving the path itself.
async function moveFile(driveId, sourceFolderRelativePath, filename, destFolderId, newName) {
  const token = await getToken();
  const sourcePath = `${sourceFolderRelativePath}/${filename}`.split('/').map(encodeURIComponent).join('/');
  const res = await axios.patch(
    `https://graph.microsoft.com/v1.0/drives/${driveId}/root:/${sourcePath}:`,
    { parentReference: { id: destFolderId }, name: newName || filename },
    { headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' } }
  );
  return res.data;
}

// Permanently removes a file (sends it to the site's own recycle bin,
// same as a user deleting it in the SharePoint UI -- recoverable there,
// not a hard destroy).
async function deleteFile(driveId, folderRelativePath, filename) {
  const token = await getToken();
  const path = `${folderRelativePath}/${filename}`.split('/').map(encodeURIComponent).join('/');
  await axios.delete(`https://graph.microsoft.com/v1.0/drives/${driveId}/root:/${path}:`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

module.exports = {
  sharepointReconcileConfigured,
  resolveDriveId,
  listFolderChildren,
  ensureFolderPath,
  uploadFile,
  downloadFile,
  renameFile,
  moveFile,
  deleteFile,
};
