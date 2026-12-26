const axios = require('axios');

// Kaseya Quote Manager -- a wholly separate, read-only quoting/ordering
// system from Autotask (quotes, sales orders, purchase orders, plus
// customers/contacts/employees/suppliers/products/warehouses). Confirmed
// live against the real account before this file existed:
//  - Base URL is https://api.kaseyaquotemanager.com/v1 (the vendor's own
//    OpenAPI spec's servers[0].url, +"/v1").
//  - Auth is a plain header literally named `apiKey` (value = the key as
//    typed, not an Authorization: Bearer/Basic header).
//  - Every list endpoint returns a bare JSON array -- no {data:[...]}
//    envelope, and no total-count anywhere (not in the body, not in a
//    response header). Paging only ever stops when a page comes back
//    shorter than the requested pageSize, exactly as the vendor's own docs
//    describe ("continue this process until no more results are
//    returned"). pageSize is capped at 100 by the API itself.
//  - Most list endpoints (confirmed against the real spec: quote,
//    salesorder, purchaseorder, purchaseorderline, salesorderline, brand,
//    customer, contact, customeraddress, product, productsupplier,
//    supplier, warehouse -- NOT employee, quoteline, quotesection,
//    category, productimage) accept a `modifiedAfter` query param that
//    genuinely narrows the result set server-side (confirmed live: an
//    account with ~2,450 quotes total returned only the handful modified
//    after a recent cutoff date). This is what makes an incremental
//    refresh cheap -- see @dashboard/orders-manager's own snapshot cache,
//    which is the reason this was checked at all.
//  - Foreign-key filters exist on some child endpoints too (confirmed:
//    purchaseorderline?purchaseOrderID=, salesorderline?salesOrderID=,
//    quoteline?quoteSectionID=, quotesection?quoteID=, contact?customerID=)
//    -- lets a caller fetch just one parent's own lines on demand instead
//    of ever pulling the whole (much larger) lines table.
const BASE_URL = 'https://api.kaseyaquotemanager.com/v1';
const { QUOTE_MANAGER_API_KEY: API_KEY } = process.env;

// Same "quietly not there" convention every other vendor credential check on
// this dashboard uses (hasHuntressCredentials(), easydmarc-client's own
// hasCredentials(), etc) -- lets a caller show "not configured" instead of a
// confusing live-call failure when the key simply isn't set yet.
function hasCredentials() {
  return !!API_KEY;
}

// Confirmed live: 60 requests/minute, 10,000/day (same numbers the vendor's
// own docs state), and a 429 here comes back with a PLAIN-TEXT body ("API
// calls quota exceeded! maximum admitted 60 per 1m."), not JSON -- confirmed
// live, so err.response.data is already the human-readable string, nothing
// to JSON.parse. A full cold sync of just quote+salesorder+purchaseorder
// (the three largest resources on this account, ~2,100-2,450 rows each) is
// already ~70 requests at pageSize=100 -- over the per-minute cap in one
// shot -- so every request is spaced out client-side rather than fired as
// fast as possible. This single shared queue throttles EVERY caller of this
// module, not just one resource's own fetch loop, since they can run
// concurrently (e.g. quotes + salesorders + purchaseorders all being synced
// in parallel) and the 60/min cap is account-wide, not per-resource.
const MIN_INTERVAL_MS = 1100; // ~54 requests/min -- real headroom under the 60/min cap
let lastRequestAt = 0;
let queue = Promise.resolve();

function throttledSlot() {
  const slot = queue.then(async () => {
    const wait = Math.max(0, lastRequestAt + MIN_INTERVAL_MS - Date.now());
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    lastRequestAt = Date.now();
  });
  // Never let one failed/slow caller wedge the shared queue for everyone
  // after it -- each slot settles (success or failure) independently of
  // whether ITS OWN request later throws.
  queue = slot.catch(() => {});
  return slot;
}

async function get(path, params, attempt = 1) {
  const MAX_ATTEMPTS = 5;
  await throttledSlot();
  try {
    const res = await axios.get(`${BASE_URL}${path}`, { headers: { apiKey: API_KEY }, params });
    return res.data;
  } catch (err) {
    if (err.response?.status === 429 && attempt < MAX_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      return get(path, params, attempt + 1);
    }
    throw err;
  }
}

// Every list endpoint shares this exact page/pageSize contract (confirmed
// live for quote/salesorder/purchaseorder/purchaseorderline/customer).
// `params` can carry `modifiedAfter` and/or a resource-specific filter
// (e.g. `purchaseOrderID`) alongside the paging -- passed straight through.
async function listAll(resource, params = {}) {
  const pageSize = 100;
  let page = 1;
  const all = [];
  for (;;) {
    const data = await get(`/${resource}`, { ...params, page, pageSize });
    all.push(...data);
    if (data.length < pageSize) break;
    page += 1;
  }
  return all;
}

async function getById(resource, id) {
  return get(`/${resource}/${id}`);
}

module.exports = { hasCredentials, get, listAll, getById };
