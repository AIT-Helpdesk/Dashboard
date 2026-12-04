// Categorises purely from the filename/path string -- NEVER inspects or
// infers file CONTENTS (spec section 5: "do not claim knowledge of file
// contents without examining them"). First keyword match wins; order
// matters where categories could otherwise overlap (e.g. "quote" alone
// would match both pricing and quotations -- pricing's own keyword list
// is deliberately narrower so quotations wins on a plain "quote").
const CATEGORY_KEYWORDS = [
  { category: 'contracts', keywords: ['contract', 'agreement', 'nda ', 'deed'] },
  { category: 'finance', keywords: ['invoice', 'financ', 'statement', 'ledger', 'payroll', 'budget', 'remittance'] },
  { category: 'quotations', keywords: ['quote', 'quotation'] },
  { category: 'pricing', keywords: ['pricing', 'price list', 'rate card'] },
  { category: 'project_management', keywords: ['project', 'schedule', 'timeline', 'gantt', 'milestone'] },
  { category: 'technical', keywords: ['technical', 'spec', 'drawing', 'cad', 'design', 'engineering'] },
  { category: 'administration', keywords: ['admin', 'hr ', 'policy', 'procedure', 'minutes'] },
];

function categorizeDocument(filenameOrPath) {
  if (!filenameOrPath) return { category: 'other', matchedKeyword: null };
  const lower = ` ${String(filenameOrPath).toLowerCase()} `;
  for (const { category, keywords } of CATEGORY_KEYWORDS) {
    const match = keywords.find((k) => lower.includes(k));
    if (match) return { category, matchedKeyword: match.trim() };
  }
  return { category: 'other', matchedKeyword: null };
}

// One finding per non-"other" category with at least one matched file --
// "other"/unmatched files aren't a notable finding on their own.
function detectDocumentCategories(events) {
  const byCategory = new Map();
  for (const e of events) {
    const path = e.source_relative_url || e.source_file_name || e.object_id;
    if (!path) continue;
    const { category } = categorizeDocument(path);
    if (category === 'other') continue;
    if (!byCategory.has(category)) byCategory.set(category, { files: new Set(), eventIds: [] });
    const entry = byCategory.get(category);
    entry.files.add(e.object_id || path);
    entry.eventIds.push(e.id);
  }

  const findings = [];
  for (const [category, entry] of byCategory) {
    findings.push({
      category: 'document_category',
      title: `Documents categorised as "${category}" -- ${entry.files.size} distinct file(s)`,
      summary: { documentCategory: category, distinctFiles: entry.files.size, eventCount: entry.eventIds.length },
      earliestEventUtc: null,
      latestEventUtc: null,
      eventIds: entry.eventIds,
    });
  }
  return findings;
}

module.exports = { categorizeDocument, detectDocumentCategories };
