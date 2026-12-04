// Groups by Operation for anything on the Exchange workload. Neither
// real sample export this was built against contains any Exchange
// activity, so this is unexercised against real data so far -- kept
// deliberately simple (group + count, same shape as every other
// summarizer here) rather than hand-building mailbox-specific logic
// this hasn't been able to verify. Reports what the records show;
// never claims what they can't establish (spec section 4.3: "Distinguish
// recorded events from activities the logs cannot establish").
function summarizeExchangeActivity(events) {
  const exchangeEvents = events.filter((e) => e.workload === 'Exchange');
  if (exchangeEvents.length === 0) return [];

  const byOperation = new Map();
  for (const e of exchangeEvents) {
    if (!byOperation.has(e.operation)) byOperation.set(e.operation, []);
    byOperation.get(e.operation).push(e);
  }

  const findings = [];
  for (const [operation, opEvents] of byOperation) {
    const times = opEvents.map((e) => e.creation_date_utc).filter(Boolean).sort();
    findings.push({
      category: 'exchange_activity',
      title: `Exchange activity -- ${operation} (${opEvents.length} event(s))`,
      summary: { operation, eventCount: opEvents.length },
      earliestEventUtc: times[0] || null,
      latestEventUtc: times[times.length - 1] || null,
      eventIds: opEvents.map((e) => e.id),
    });
  }
  return findings;
}

module.exports = { summarizeExchangeActivity };
