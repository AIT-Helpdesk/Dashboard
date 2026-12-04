const { AUTH_OPERATIONS } = require('./operations');

// Groups sign-in events by originating IP -- reports the IP, operations
// seen, and user agents seen, nothing more. Deliberately does NOT
// attempt to classify an IP as "Microsoft service infrastructure" vs.
// "client-originating" -- spec section 4.4 asks for that distinction,
// but doing it correctly needs a real IP-range lookup against
// Microsoft's own published service tags, which this doesn't have
// access to; guessing it from the IP's shape alone would be exactly the
// kind of invented fact this whole feature exists to avoid. An IP
// change ALONE is never reported as suspicious (spec section 4.4) --
// this only reports the neutral fact that these IPs were seen.
function summarizeAuthDevices(events) {
  const authEvents = events.filter((e) => AUTH_OPERATIONS.has(e.operation));
  if (authEvents.length === 0) return [];

  const byIp = new Map();
  for (const e of authEvents) {
    const ip = e.client_ip || 'unknown';
    if (!byIp.has(ip)) byIp.set(ip, []);
    byIp.get(ip).push(e);
  }

  const findings = [];
  for (const [ip, ipEvents] of byIp) {
    const times = ipEvents.map((e) => e.creation_date_utc).filter(Boolean).sort();
    findings.push({
      category: 'auth_device',
      title: `Sign-in activity from ${ip} -- ${ipEvents.length} event(s)`,
      summary: {
        clientIp: ip,
        eventCount: ipEvents.length,
        operations: [...new Set(ipEvents.map((e) => e.operation))],
        userAgents: [...new Set(ipEvents.map((e) => e.user_agent).filter(Boolean))],
      },
      earliestEventUtc: times[0] || null,
      latestEventUtc: times[times.length - 1] || null,
      eventIds: ipEvents.map((e) => e.id),
    });
  }
  return findings;
}

module.exports = { summarizeAuthDevices };
