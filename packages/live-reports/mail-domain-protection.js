// Mail Domain Protection Monitoring -- live EasyDMARC data for the SAME
// domain Mail Domain Protection DNS Check (email-domain-protection.js)
// already resolved, by request ("get more interesting information for the
// client's Live Reports Mail Domain Protection Monitoring section ... from
// the EasyDMARC api"). Previously a fully manual-entry card (score/dots/
// pass-rates looked up in EasyDMARC by hand and typed in on screen, since
// there was no EasyDMARC API connected to this dashboard yet) -- now a live
// pull via @dashboard/easydmarc-client, confirmed live this session against
// the real account (client_credentials creds already sitting in .env,
// EASYDMARC_API_CLIENT_ID/EASYDMARC_API_SECRET, pointed out directly with
// "I have this in .env ... Have you tried this?").
//
// Deliberately takes a DOMAIN, not a client/site name -- callers resolve
// the domain once (the same way email-domain-protection.js's own
// getStatus()/runDnsChecks() already do) and pass it in here, so the two
// cards can never disagree about which domain each is reporting on.
const easydmarc = require('@dashboard/easydmarc-client');

async function getStatus(domainName) {
  const domain = (domainName || '').trim();
  if (!domain) return { status: 'no-domain' };
  const overview = await easydmarc.getDomainOverview(domain);
  if (!overview) return { status: 'not-tracked', domain };
  // DMARC aggregate (RUA) report data -- a separate, per-domain API call
  // from getDomainOverview() above, by request ("Volume trend over time" /
  // "Top reporters"). Wrapped so a failure here (a newer, less-proven call)
  // never takes down the core card -- aggregate stays undefined and the
  // extra trend/reporters cards simply don't render, same "nothing to
  // show -> omit" reasoning this whole feature already follows.
  let aggregate;
  try {
    aggregate = await easydmarc.getDmarcAggregateOverview(domain);
  } catch (err) {
    console.error('Mail Domain Protection Monitoring: DMARC aggregate report lookup failed:', err.message);
  }
  return {
    status: 'ok',
    domain,
    dmarc: overview.dmarc, // 'valid' | 'warning' | 'no-record'
    spf: overview.spf,
    dkim: overview.dkim,
    bimi: overview.bimi,
    policy: overview.policy, // 'none' | 'quarantine' | 'reject'
    volume: overview.volume,
    spfPassRate: overview.spfPassRate,
    dkimPassRate: overview.dkimPassRate,
    compliance: overview.dmarcCompliance, // { compliant:{trend,value,percentage}, nonCompliant:{...}, overallCompliance }
    volumeByDay: aggregate?.volumeByDay, // [{date, dmarcCapable, nonCompliant, threatUnknown, forwarded}]
    reporters: aggregate?.reporters, // [{name, count}], sorted highest first
  };
}

module.exports = { getStatus };
