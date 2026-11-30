// Activity Log -- admin-only viewer for staff dashboard activity tracked
// by request (Nov 2026): sign-ins, and for every page visit, when it was
// opened, whether/when its own data actually loaded, and when it was
// left (packages/shell/public/app.js's loadPage() + its existing global
// fetch wrap -- entirely generic, no per-page code). Admin-only via
// package.json's own restrictedTo: [] (see registry.js's pageVisibleTo())
// -- the WRITE side (POST /api/activity-log/track) is deliberately NOT
// here; it's registered directly in packages/shell/server.js, open to
// every signed-in user, since anyone needs to be able to log their own
// activity regardless of who can view the log.
const express = require('express');
const { listEvents, listVisits, listDistinctUsers } = require('@dashboard/shell/activity-log-db.js');

const router = express.Router();

// Primary view -- one row per page visit (opened / data loaded / left),
// not the raw event log. See activity-log-db.js's own listVisits().
router.get('/visits', (req, res) => {
  try {
    const { email, pageId, from, to, limit } = req.query;
    res.json({ visits: listVisits({ email, pageId, from, to, limit }) });
  } catch (err) {
    console.error('Activity Log: list visits failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// Raw event log -- secondary, for double-checking a visit row against
// the underlying events (includes 'login', which visits never show).
router.get('/events', (req, res) => {
  try {
    const { email, eventType, pageId, from, to, limit } = req.query;
    res.json({ events: listEvents({ email, eventType, pageId, from, to, limit }) });
  } catch (err) {
    console.error('Activity Log: list events failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

router.get('/users', (req, res) => {
  try {
    res.json({ users: listDistinctUsers() });
  } catch (err) {
    console.error('Activity Log: list users failed:', err.message);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
