const express = require('express');

// Thin router -- no business logic here, each routes/*.js file owns its
// own slice (investigations CRUD, upload/ingest, analysis/summary/
// events/findings, evidence drill-down). Phase A wires investigations,
// upload, analysis, evidence; narrative/reports/export-log land in
// later phases as their own route files, mounted the same way.
const router = express.Router();

router.use(require('./routes/investigations'));
router.use(require('./routes/upload'));
router.use(require('./routes/analysis'));
router.use(require('./routes/evidence'));
router.use(require('./routes/reports'));

module.exports = router;
