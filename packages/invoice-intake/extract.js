const axios = require('axios');
const { PDFParse } = require('pdf-parse');
const cheerio = require('cheerio');
const XLSX = require('xlsx');

// Reads supplier/customer/description/date out of one invoice or receipt
// attachment. Two paths converge on the same single Azure OpenAI chat call:
//   - a PDF with real embedded text -> plain text extraction (pdf-parse,
//     same extractPdfText() call as packages/meeting-prep/ingest.js)
//   - a scanned/image-only PDF, or a plain PNG/JPG/JPEG attachment (often a
//     skewed, poorly-lit phone photo) -> render/encode to image(s) and let
//     a VISION-capable chat deployment do OCR and structured extraction in
//     one call, rather than wiring in a separate OCR engine (Tesseract,
//     etc.) -- a vision model reading a messy phone photo directly tends to
//     cope with skew/lighting better than classic OCR + a second text pass,
//     and it's one fewer dependency.
//
// Own dedicated Azure OpenAI resource (AZURE_OPENAI_INVOICE_*), not reused
// from Voice Scheduler or the Report page -- invoices/receipts carry real
// supplier and financial detail, same "own resource, own content-filter/
// abuse-monitoring policy for sensitive content" reasoning packages/report
// already applies to client device/patch data.
const {
  AZURE_OPENAI_INVOICE_KEY,
  AZURE_OPENAI_INVOICE_ENDPOINT,
  AZURE_OPENAI_INVOICE_CHAT_DEPLOYMENT,
} = process.env;

function extractionModelConfigured() {
  return !!(AZURE_OPENAI_INVOICE_KEY && AZURE_OPENAI_INVOICE_ENDPOINT && AZURE_OPENAI_INVOICE_CHAT_DEPLOYMENT);
}

function baseUrl() {
  return AZURE_OPENAI_INVOICE_ENDPOINT.replace(/\/+$/, '');
}

// Pinned, not "latest" -- same reasoning as every other Azure OpenAI caller
// on this dashboard (voice-scheduler/server.js, report/server.js): an
// Azure-side version bump changing the response shape underneath this code
// without anyone touching it here is worse than occasionally bumping this
// constant on purpose. Confirm against the real resource once it exists
// (Phase A) -- adjust if Azure reports DeploymentNotFound against it.
const CHAT_API_VERSION = '2025-03-01-preview';

async function chatJson(messages) {
  const url = `${baseUrl()}/openai/deployments/${AZURE_OPENAI_INVOICE_CHAT_DEPLOYMENT}/chat/completions?api-version=${CHAT_API_VERSION}`;
  const res = await axios.post(
    url,
    { messages, temperature: 0, response_format: { type: 'json_object' } },
    { headers: { 'api-key': AZURE_OPENAI_INVOICE_KEY, 'Content-Type': 'application/json' } }
  );
  const content = res.data.choices?.[0]?.message?.content || '{}';
  return JSON.parse(content);
}

// A real embedded-text PDF (an emailed Xero/MYOB-style invoice, say) comes
// back with thousands of characters; a scanned/image-only PDF comes back
// with little or nothing (pdf-parse finds no text operators to read) -- this
// threshold is just "clearly real text was found", not a precise measure.
const MIN_TEXT_LENGTH_FOR_TEXT_PATH = 40;

async function extractPdfText(buffer) {
  const parser = new PDFParse({ data: buffer });
  try {
    const result = await parser.getText();
    return result.text || '';
  } finally {
    await parser.destroy();
  }
}

// Renders up to the first few pages of a PDF straight to data URLs --
// PDFParse.getScreenshot({ imageDataUrl: true }) does the rasterizing (via
// its own bundled canvas dependency), no separate PDF-to-image library
// needed. Capped at 3 pages: an invoice/receipt is virtually always 1-2
// pages, and sending more just inflates the vision call for no benefit.
const MAX_SCREENSHOT_PAGES = 3;

async function renderPdfPagesToDataUrls(buffer) {
  const parser = new PDFParse({ data: buffer });
  try {
    const result = await parser.getScreenshot({ imageDataUrl: true, scale: 2, first: MAX_SCREENSHOT_PAGES });
    return (result.pages || []).map((p) => p.dataUrl).filter(Boolean);
  } finally {
    await parser.destroy();
  }
}

// A reconciliation spreadsheet (xlsx/xls/csv) gets the SAME supplier/
// customer extraction as a PDF invoice, by request (Nov 2026) -- "name
// these with Supplier and Client... like you do on the PDF invoice
// intake process" -- read as plain text, same role extractPdfText() plays
// for a PDF's own embedded text (never the vision path below, which
// expects real image bytes). Capped at a generous row count so a large
// export doesn't blow out the prompt -- supplier/customer context is
// almost always obvious from the header rows and a handful of data rows,
// not the whole file.
const SPREADSHEET_EXTENSIONS = new Set(['xlsx', 'xls', 'csv']);
function isSpreadsheetFilename(filename) {
  const ext = (/\.([a-z0-9]+)$/i.exec(filename || '')?.[1] || '').toLowerCase();
  return SPREADSHEET_EXTENSIONS.has(ext);
}
const MAX_SPREADSHEET_ROWS_FOR_EXTRACTION = 60;
function spreadsheetToText(buffer) {
  const workbook = XLSX.read(buffer, { type: 'buffer' });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  const csv = XLSX.utils.sheet_to_csv(sheet);
  return csv.split('\n').slice(0, MAX_SPREADSHEET_ROWS_FOR_EXTRACTION).join('\n');
}

// An attachment's own self-reported Content-Type is NOT trustworthy --
// confirmed live: some phone/email clients send real JPEG/PNG bytes
// labelled generically as application/octet-stream, which the vision
// model's API then rejects outright (it requires a genuine image/* MIME
// type on the data URL, not just valid image bytes). Every attachment
// reaching this function has already been qualified by its file extension
// (ingest.js's QUALIFYING_EXTENSIONS), so derive the MIME type from that
// extension instead of trusting the declared Content-Type.
const IMAGE_MIME_BY_EXTENSION = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg' };
function imageBufferToDataUrl(buffer, filename) {
  const ext = (/\.([a-z0-9]+)$/i.exec(filename || '')?.[1] || '').toLowerCase();
  const mime = IMAGE_MIME_BY_EXTENSION[ext] || 'image/jpeg'; // every qualifying non-PDF attachment is one of the three above
  return `data:${mime};base64,${buffer.toString('base64')}`;
}

// Shared between the normal (attachment) extraction prompt and the email-
// body-as-invoice prompt below -- kept in one place so a rule change (e.g.
// the Exclaimer exception, added by request Oct 2026) never has to be
// edited in two prompts that could otherwise drift apart.
function sharedExtractionRules() {
  return `- "supplier" is who ISSUED this document (who is being paid) -- read it from the document's own letterhead/branding/content, NEVER from an email sender address or forwarder name (accounts systems, bookkeepers, and forwarding services commonly send these on the supplier's behalf). If the issuer's own letterhead shows it is trading under a different name than its registered legal entity (e.g. "Legal Entity Pty Ltd (Operating as X)", "Legal Entity Pty Ltd T/As X", "trading as X"), use ONLY that trading name X as "supplier" -- not the full legal entity name alongside it. null only if genuinely unreadable.
- "customer" is who the document was issued TO (the paying party), if clearly identifiable on the document itself or obvious from the accompanying email subject/body given below.
  EXCEPTION 1: if this document is for registering, purchasing, transferring, or renewing one or more domain names, set "customer" to the domain name itself (e.g. "example.com.au") instead of the paying company name -- the paying company is almost always this MSP itself, which isn't useful here, while the domain name is. If several domains appear, use the main/first one.
  EXCEPTION 2: if the supplier is Exclaimer (an email signature management company), this invoice/statement typically lists one or more "End User" entries (a column or field naming the actual client the licence line is billed for) -- read that End User value directly off the document and use it as "customer" instead of the billed-to company (which is almost always this MSP's own entity, not useful here). If more than one End User line appears, use the first one.
  Otherwise null if not clear.
- "description" is a SHORT (a few words) description of what the document is for, ONLY if something clear and brief is obvious (e.g. from the email subject). null if nothing short and clear comes to mind -- never pad this out or guess at length.
- "documentDate" is the invoice/receipt date actually printed on the document, as YYYY-MM-DD. Set "documentDateConfident": true only when you can read it clearly; set it false (and documentDate can still be your best guess, or null) whenever the date is ambiguous, unclear, or not visibly printed at all -- a calling system will fall back to the email's received date whenever this is false.`;
}

function systemPrompt() {
  return `You are reading one invoice or receipt document (a PDF or a photo of a paper receipt -- photos are often skewed, poorly lit, or held in someone's hand) for an MSP's bookkeeping intake pipeline. Extract exactly this JSON shape and nothing else, no markdown fencing:

{"supplier": "..." or null, "customer": "..." or null, "description": "..." or null, "documentDate": "YYYY-MM-DD" or null, "documentDateConfident": true or false}

Rules:
${sharedExtractionRules()}
- Respond with ONLY the JSON object.`;
}

// Some suppliers send the actual invoice/receipt as the email's own body
// (HTML or plain text), with no PDF/image attached at all -- by request
// (Oct 2026), ingest.js falls back to this path only when a message has no
// qualifying attachment. The extra "isInvoice" gate (absent from the normal
// attachment prompt, where ingest.js has already qualified the attachment
// by extension before ever reaching extraction) exists because EVERY
// attachment-less email reaches this prompt, most of which are not invoices
// at all -- a plain notification, a reply thread, a marketing email -- and
// this must say so rather than inventing content.
function emailBodySystemPrompt() {
  return `You are looking at the BODY TEXT of an email (not any attachment) for an MSP's bookkeeping intake pipeline, deciding whether the email itself IS an invoice or receipt -- some suppliers send the invoice as the email body/HTML directly, with no PDF attached -- rather than a plain notification, reply thread, marketing message, or an email that merely links/refers to an invoice elsewhere. Extract exactly this JSON shape and nothing else, no markdown fencing:

{"isInvoice": true or false, "supplier": "..." or null, "customer": "..." or null, "description": "..." or null, "documentDate": "YYYY-MM-DD" or null, "documentDateConfident": true or false}

Set "isInvoice" to true ONLY when the email body itself contains real invoice/receipt content -- a billed amount, itemised charges, or a receipt confirmation for a specific purchase. Set it false for a payment reminder with no itemised content, a "your invoice is ready, click here to view it" notification with nothing itemised in the email itself, or anything unrelated -- when false, every other field can be null.

Rules (when isInvoice is true):
${sharedExtractionRules()}
- Respond with ONLY the JSON object.`;
}

function userContextText({ emailSubject, emailBodyPreview, documentText }) {
  const lines = [
    `Email subject: ${emailSubject || '(none)'}`,
    `Email body preview: ${(emailBodyPreview || '(none)').slice(0, 500)}`,
  ];
  if (documentText) lines.push('', 'Document text:', documentText.slice(0, 8000));
  return lines.join('\n');
}

// Graph's message.body comes back as raw HTML (contentType: 'html') for
// virtually every real-world email -- stripped to plain text before either
// going to the model (cleaner signal than raw markup) or into the quick
// fallback PDF (email-pdf.js). Table cells (<td>/<th>) get a " | "
// separator rather than running straight into the next cell with no gap at
// all (cheerio's own .text() otherwise concatenates "End UserLicenceAmount"
// into one unreadable word) -- this matters for the Exclaimer "End User"
// column case specifically, on the rare chance that invoice arrives as the
// email body itself rather than a PDF attachment. <br>/<p>/<tr>/<div>
// closes become newlines, same reasoning as packages/m365-environment/
// server.js's own cellText() helper (which solves the identical problem
// for <br> inside one cell, not between cells).
function htmlToPlainText(html) {
  if (!html) return '';
  const withBreaks = html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<\/(p|tr|div|li)>/gi, '\n');
  const $ = cheerio.load(`<div>${withBreaks}</div>`);
  return $('div')
    .text()
    .replace(/\r/g, '')
    .replace(/ \| \s*\n/g, '\n') // trailing cell separator right before a row-end newline reads oddly otherwise
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function extractDocument({ buffer, contentType, filename, emailSubject, emailBodyPreview }) {
  if (!extractionModelConfigured()) {
    throw new Error('Azure OpenAI (invoice extraction) is not configured -- see .env.example (AZURE_OPENAI_INVOICE_*).');
  }

  const isPdf = /\.pdf$/i.test(filename) || contentType === 'application/pdf';
  const isSpreadsheet = isSpreadsheetFilename(filename);
  let textContent = '';
  if (isPdf) {
    try {
      textContent = await extractPdfText(buffer);
    } catch {
      textContent = ''; // a malformed/scanned PDF can fail text extraction outright -- falls through to the vision path below
    }
  } else if (isSpreadsheet) {
    textContent = spreadsheetToText(buffer);
  }

  const useTextPath = (isPdf || isSpreadsheet) && textContent.trim().length >= MIN_TEXT_LENGTH_FOR_TEXT_PATH;

  let userContent;
  if (useTextPath) {
    userContent = userContextText({ emailSubject, emailBodyPreview, documentText: textContent });
  } else if (isSpreadsheet) {
    // Never the vision path below -- a spreadsheet's bytes are not an
    // image, and there's nothing else left to try for one that came back
    // unreadable/empty.
    throw new Error('Could not read any rows from this spreadsheet for extraction.');
  } else {
    const dataUrls = isPdf ? await renderPdfPagesToDataUrls(buffer) : [imageBufferToDataUrl(buffer, filename)];
    if (dataUrls.length === 0) throw new Error('Could not render any page/image for the vision extraction path.');
    userContent = [
      { type: 'text', text: userContextText({ emailSubject, emailBodyPreview, documentText: '' }) },
      ...dataUrls.map((url) => ({ type: 'image_url', image_url: { url } })),
    ];
  }

  const messages = [
    { role: 'system', content: systemPrompt() },
    { role: 'user', content: userContent },
  ];

  const result = await chatJson(messages);
  return {
    supplier: result.supplier || null,
    customer: result.customer || null,
    description: result.description || null,
    documentDate: result.documentDate || null,
    documentDateConfident: !!result.documentDateConfident,
  };
}

// The email-body-as-invoice fallback (ingest.js, by request Oct 2026).
// Text-only -- no vision path needed, since there's no image/PDF to
// render, just the body text itself.
async function extractFromEmailBody({ bodyText, emailSubject }) {
  if (!extractionModelConfigured()) {
    throw new Error('Azure OpenAI (invoice extraction) is not configured -- see .env.example (AZURE_OPENAI_INVOICE_*).');
  }
  const messages = [
    { role: 'system', content: emailBodySystemPrompt() },
    { role: 'user', content: `Email subject: ${emailSubject || '(none)'}\n\nEmail body:\n${(bodyText || '').slice(0, 8000)}` },
  ];
  const result = await chatJson(messages);
  return {
    isInvoice: !!result.isInvoice,
    supplier: result.supplier || null,
    customer: result.customer || null,
    description: result.description || null,
    documentDate: result.documentDate || null,
    documentDateConfident: !!result.documentDateConfident,
  };
}

module.exports = {
  extractionModelConfigured,
  extractDocument,
  extractFromEmailBody,
  htmlToPlainText,
  extractPdfText,
  renderPdfPagesToDataUrls,
};
