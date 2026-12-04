// Resolves a client name to its real SharePoint folder path under
// "Client Docs/Client Job Files", by request. Confirmed via screenshot
// the real bucket folders are exactly: "_ A B C", "_ D E F G",
// "_ H I J K", "_ L M N O", "_ P Q R S", "_ T U V W X Y Z" -- grouped
// letter ranges, underscore+space prefixed, NOT a single first letter.
// Confirmed live (full repo + git-history search) that no client-name-
// to-folder resolver of any kind existed anywhere in this codebase
// before this file -- there was nothing to reuse for the bucket logic
// itself, only for the underlying SharePoint upload plumbing
// (sharepoint-client.js).
const BUCKETS = [
  { letters: 'ABC', folder: '_ A B C' },
  { letters: 'DEFG', folder: '_ D E F G' },
  { letters: 'HIJK', folder: '_ H I J K' },
  { letters: 'LMNO', folder: '_ L M N O' },
  { letters: 'PQRS', folder: '_ P Q R S' },
  { letters: 'TUVWXYZ', folder: '_ T U V W X Y Z' },
];

// Same character set invoice-intake/filename.js's own sanitisePart() and
// supplier-reconcile/server.js's own sanitisePathPart() strip -- copied
// rather than imported (no shared package exists for this, by
// established convention -- see sharepoint-client.js's own comment).
function sanitisePathPart(s) {
  return String(s || '')
    .replace(/[/\\:*?"<>|]/g, '')
    .trim();
}

// Screenshot also shows at least one client ("Ambient IT - Cloud King")
// with its own top-level folder OUTSIDE the letter buckets entirely --
// a real, pre-existing exception, not a bug in the bucket scheme. No
// general rule for when that happens is confirmed, so it's not guessed
// at here -- every client this resolves goes into its real letter
// bucket; a client that's filed outside the bucket scheme on
// SharePoint's own side would need its own override added here once
// that's confirmed, the same way supplier-reconcile's own
// SUPPLIER_FOLDER_NAME_OVERRIDES handles Netsip's one real exception.
function resolveClientFolderPath(clientName) {
  const sanitised = sanitisePathPart(clientName);
  if (!sanitised) throw new Error('A client name is required to resolve its SharePoint folder.');
  const firstLetterMatch = sanitised.match(/[a-zA-Z]/);
  if (!firstLetterMatch) {
    throw new Error(`Could not find a letter in client name "${clientName}" to resolve its SharePoint bucket folder.`);
  }
  const firstLetter = firstLetterMatch[0].toUpperCase();
  const bucket = BUCKETS.find((b) => b.letters.includes(firstLetter));
  if (!bucket) {
    // Unreachable in practice (every A-Z letter is covered by one of the
    // 6 buckets above), but fail loudly rather than silently picking one
    // if the bucket table above is ever edited and a letter falls
    // through the cracks.
    throw new Error(`No configured bucket covers the letter "${firstLetter}" (from client name "${clientName}").`);
  }
  return `Client Docs/Client Job Files/${bucket.folder}/${sanitised}/Purview Exports`;
}

module.exports = { resolveClientFolderPath, sanitisePathPart };
