// Pure, credential-free parser for a real Exclaimer invoice PDF --
// confirmed live against every real invoice on file (94, Nov 2026),
// spanning every product edition (Pro/Standard/Management Cloud), both
// billing cycles (monthly and a 12-month annual lump sum), and real
// layout quirks that only showed up at that full scale:
//   - Several real invoices omit the account reference line entirely
//     (confirmed live, WeatherpRoof Restorations) -- treated as unknown
//     (null), never required.
//   - A client whose seat count changes mid-subscription gets a true-up
//     invoice with TWO product lines -- a negative/credited reversal of
//     the old count in brackets ("(966.35)"), immediately followed by the
//     new count's own charge -- confirmed live, Aspley Hornets. Line-by-
//     line parsing (below) naturally stops at the FIRST amount line it
//     finds after a client name, rather than one big regex trying to
//     match a single fixed structure that this invoice doesn't have.
//   - The client name itself can wrap across 2 PDF text lines (e.g.
//     "WeatherpRoof" / "Restorations") -- joined with a space.
//
// Client name and the invoice's own stated Net Amount/Months are REQUIRED
// (thrown if missing) -- these are what reconciliation and the Autotask
// match both depend on. Account ref, edition, user count and per-user
// rate are best-effort only (null if this particular invoice's layout
// doesn't have them) -- display/context fields that no real decision
// depends on.
//
// `periodMonthKey` is the invoice's own TRUE period -- its subscription
// START date, never the folder it happens to be filed under (Invoice
// Intake's own filing reflects when the email arrived, not necessarily
// the real billing period) and never the end date either (an annual
// invoice's own end date is a full year away, useless as "which month is
// this"). By request (Nov 2026), after confirming live that two
// same-folder "duplicate" invoices were actually a client switching from
// monthly to annual billing mid-cycle -- the annual invoice's own start
// date is literally the day after the last monthly invoice's own end
// date, so keying by start date naturally separates them into their own
// correct (different) periods instead of needing to be merged/summed.
const { PDFParse } = require('pdf-parse');

const MONTH_ABBR = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
function parseExclaimerDateToMonthKey(dateStr) {
  const m = /^(\d{1,2})\s+(\w{3})\w*\s+(\d{4})$/.exec((dateStr || '').trim());
  if (!m) return null;
  const month = MONTH_ABBR[m[2]];
  return month ? `${m[3]}-${String(month).padStart(2, '0')}` : null;
}

// The leading `(.*?)` picks up a client name that's merged onto the SAME
// line as the amount (confirmed live, "My Pest Tech 1 AUD 19.30 0%") --
// empty in the normal case, where the amount line has nothing else on it.
const AMOUNT_LINE = /^(.*?)\s*(\d+)\s+AUD\s+\(?([\d,]+\.\d{2})\)?\s+\d+%$/;
const ACCOUNT_REF_LINE = /^[A-Za-z0-9]+-[A-Za-z0-9]+$/;

async function parseExclaimerPdf(buffer) {
  const parser = new PDFParse({ data: buffer });
  let text;
  try {
    text = (await parser.getText()).text;
  } finally {
    await parser.destroy();
  }

  const lines = text.split(/\r?\n/).map((l) => l.trim());
  const subIdx = lines.findIndex((l) => /^Subscription for period:/.test(l));
  if (subIdx === -1) {
    throw new Error('No recognizable Exclaimer invoice content -- expected a "Subscription for period:" line.');
  }
  const subscriptionMatch = /Subscription for period:\s*(.+?)\s+to\s+(.+)$/.exec(lines[subIdx]);
  const subscriptionStart = subscriptionMatch ? subscriptionMatch[1].trim() : null;
  const subscriptionEnd = subscriptionMatch ? subscriptionMatch[2].trim() : null;

  // The client name sits in the non-blank line(s) right after
  // "Subscription for period:...", up to whichever comes first: an
  // account-ref-shaped line, or the "{Months} AUD {Amount} {Tax}%" line
  // itself (some real invoices have no account-ref line at all).
  const clientNameParts = [];
  let accountRef = null;
  let months = null;
  let netAmountFromFirstLine = null;
  let i = subIdx + 1;
  for (; i < lines.length; i++) {
    const line = lines[i];
    const amountMatch = AMOUNT_LINE.exec(line);
    if (amountMatch) {
      if (amountMatch[1]) clientNameParts.push(amountMatch[1]);
      months = Number(amountMatch[2]);
      netAmountFromFirstLine = Number(amountMatch[3].replace(/,/g, ''));
      break;
    }
    if (!accountRef && clientNameParts.length > 0 && ACCOUNT_REF_LINE.test(line)) {
      accountRef = line;
      continue;
    }
    if (line) clientNameParts.push(line);
  }
  const clientName = clientNameParts.join(' ').trim();

  // The invoice's own already-computed grand total -- the authoritative
  // real cost for the whole invoice, including any true-up credit/charge
  // pair above (confirmed live: Aspley Hornets' own true-up nets two
  // product lines down to this one correct figure, $138.05, not either
  // line's own amount).
  const totalMatch = /Total Net Amount:\s*AUD\s*([\d,]+\.\d{2})/.exec(text);
  const netAmount = totalMatch ? Number(totalMatch[1].replace(/,/g, '')) : netAmountFromFirstLine;

  if (!clientName || months === null || netAmount === null) {
    throw new Error('No recognizable Exclaimer invoice content -- expected a client name, a "Months AUD Amount Tax%" line, and a Total Net Amount.');
  }

  // Best-effort only -- anchored to the "Tax Rate" column header right
  // before it (a bare "Exclaimer\s+(.+?)" lazily matches the WRONG
  // "Exclaimer" first -- "Address: Exclaimer Ltd" in the header,
  // confirmed live), but never required for a successful parse.
  // Edition text itself never line-wraps in any real sample -- only the
  // "(N users @ rate per user)" parenthetical does -- so this is
  // deliberately NOT dotall/`s`-flagged: `[^\n(]+?` can't cross into a
  // second product line the way a bare `.+?` did on a true-up invoice's
  // two-product-line layout (confirmed live, Aspley Hornets).
  const productMatch = /Tax Rate\s*\r?\n\s*Exclaimer\s+([^\n(]+?)\s*\(+\s*(\d+)\s*\r?\n?\s*users?\s*@\s*([\d.]+)\s*per\s*\r?\n?\s*user\)/i.exec(text);
  const invoiceNumberMatch = /Invoice #:\s*(\S+)/.exec(text);
  const invoiceDateMatch = /Invoice Date:\s*([0-9]{1,2}\s+\w+\s+\d{4})/.exec(text);

  return {
    clientName,
    accountRef,
    edition: productMatch ? productMatch[1].trim() : null,
    users: productMatch ? Number(productMatch[2]) : null,
    ratePerUser: productMatch ? Number(productMatch[3]) : null,
    months,
    netAmount,
    // Some invoices are a 12-month lump sum, not a monthly charge -- by
    // request (Nov 2026), divided down to a comparable monthly figure so
    // every client reconciles on the same basis regardless of billing
    // cycle.
    monthlyEquivalentCost: months > 0 ? netAmount / months : netAmount,
    invoiceNumber: invoiceNumberMatch ? invoiceNumberMatch[1] : null,
    invoiceDate: invoiceDateMatch ? invoiceDateMatch[1] : null,
    subscriptionStart,
    subscriptionEnd,
    periodMonthKey: parseExclaimerDateToMonthKey(subscriptionStart),
  };
}

module.exports = { parseExclaimerPdf };
