// Pure text extractor for the EDR line on a real Huntress Labs
// Incorporated invoice/receipt PDF -- same template for both, confirmed
// live (Dec 2026): every one carries a "Description / Qty / Unit price /
// Amount" table with one "EDR" row, e.g.
//   EDR
//   Oct 31 - Nov 30, 2026
//   500    A$3.64    A$1,820.00
// for the WHOLE account (Huntress bills the MSP directly, not per
// end-client -- there is no per-client breakdown on the invoice itself,
// unlike the "billing breakdown.csv" export parse-huntress.js reads). By
// request (Dec 2026), used as the real $/endpoint rate whenever a recent
// invoice is available to read it from (see server.js's own
// getLatestHuntressRate()), falling back to a hand-confirmed constant
// (reconcile-huntress.js's own FALLBACK_COST_PER_ENDPOINT) otherwise.
const { PDFParse } = require('pdf-parse');

function extractEdrUnitPrice(text) {
  const m = /EDR[\s\S]{0,200}?(\d+)[\t ]+A?\$?([\d,]+\.\d{2})[\t ]+A?\$?([\d,]+\.\d{2})/.exec(text || '');
  if (!m) return null;
  const quantity = Number(m[1]);
  const unitPrice = Number(m[2].replace(/,/g, ''));
  const amount = Number(m[3].replace(/,/g, ''));
  if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(unitPrice) || unitPrice <= 0) return null;
  return { quantity, unitPrice, amount };
}

async function parseHuntressInvoicePdf(buffer) {
  const parser = new PDFParse({ data: buffer });
  let text;
  try {
    text = (await parser.getText()).text;
  } finally {
    await parser.destroy();
  }
  return extractEdrUnitPrice(text);
}

module.exports = { parseHuntressInvoicePdf, extractEdrUnitPrice };
