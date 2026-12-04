const axios = require('axios');

// Microsoft 365 Audit Analysis's own SharePoint plumbing -- copied near
// verbatim from @dashboard/invoice-intake/sharepoint-client.js (no shared
// package exists for this, by deliberate house convention -- each
// package keeps its own copy). Reuses the SAME app-only credentials and
// SharePoint site as invoice-intake AND supplier-reconcile (confirmed
// live: supplier-reconcile's own sharepoint-client.js already points at
// these exact AZURE_INVOICE_INTAKE_SP_* env vars for its own "Supplier
// Docs" top-level folder) -- "Client Docs" is just another top-level
// folder on that same site/library, not a separate Entra app
// registration.
const {
  AZURE_INVOICE_INTAKE_SP_CLIENTID: CLIENT_ID,
  AZURE_INVOICE_INTAKE_SP_VALUE: CLIENT_SECRET,
  AZURE_INVOICE_INTAKE_SP_TENANT: TENANT_ID,
  AZURE_INVOICE_INTAKE_SP_SITE_ID: SITE_ID,
} = process.env;

function sharepointConfigured() {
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

// Same "Documents" library both invoice-intake and supplier-reconcile
// already resolve on this site (the default document library's Graph
// API `name` is "Documents" even though it shows as "Shared Documents"
// in the UI -- a standard SharePoint quirk, confirmed by both existing
// packages' own comments).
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

// Simple-upload PUT -- fine for CSV exports, comfortably under Graph's
// 4MB simple-upload ceiling for the vast majority of real Purview
// exports (same assumption invoice-intake's own uploadFile() makes for
// invoices/receipts; this package's own multer limit is 15MB per file,
// see routes/upload.js -- a resumable upload session isn't implemented
// here, so a file between 4MB and 15MB would fail the SharePoint PUT
// even though multer accepted it. Flagged, not silently handled, since
// it's unconfirmed whether a real Purview export ever gets that large).
// '@microsoft.graph.conflictBehavior' isn't set -- upload.js's own
// filename-collision handling (timestamp-suffixed, see its own comment)
// guarantees this exact name doesn't already exist at the destination.
async function uploadFile(driveId, folderRelativePath, filename, buffer, contentType) {
  const token = await getToken();
  const path = `${folderRelativePath}/${filename}`.split('/').map(encodeURIComponent).join('/');
  const res = await axios.put(`https://graph.microsoft.com/v1.0/drives/${driveId}/root:/${path}:/content`, buffer, {
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': contentType || 'application/octet-stream' },
    maxBodyLength: Infinity,
  });
  return res.data;
}

module.exports = {
  sharepointConfigured,
  resolveDriveId,
  ensureFolderPath,
  uploadFile,
};
