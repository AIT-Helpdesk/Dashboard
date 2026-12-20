// Shared, generic rollout-tracker datastore factory -- extracted from
// tc-elite-rollout's own db.js. Originally simple-column only; now also
// carries tc-elite-rollout's own compound-column/stages/detail-sheet
// feature (by request, Oct 2026), ported across rather than left as a
// TC-Elite-only capability -- a compound column here behaves exactly like
// one there: a column whose own master-grid cell is an auto-computed
// rollup over a set of per-row "stages" (its own detail sheet), not a
// directly-editable status. Compound ROWS are a further by-request
// extension, symmetric to compound columns but transposed: a row whose
// own master-grid cell IN EACH STATUS-TYPE SIMPLE COLUMN is an
// auto-computed rollup over a set of its own "sub-rows" (its own detail
// sheet), rather than a directly-editable status. A compound row's cell
// in a TEXT column or a COMPOUND column is untouched by this -- those
// stay exactly as they already work, regardless of the row's own kind
// (see seedNewRow/seedNewColumn below for the exact scope boundary).
// Each generated tracker package calls
// createRolloutTrackerDb(path.join(__dirname, 'data.db')) once, at require
// time, from its own thin server.js -- same "one process-lifetime
// DatabaseSync per page" shape tc-elite-rollout uses.
const { DatabaseSync } = require('node:sqlite');

function createRolloutTrackerDb(dbPath) {
  const db = new DatabaseSync(dbPath);

  // WAL, not the default rollback journal -- same reasoning as
  // tc-elite-rollout/db.js: concurrent staff edits are the whole point,
  // and WAL lets readers and a writer proceed without readers blocking on
  // a writer's lock.
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');

  // Generalised rows/columns (not clients/columns) -- `rowNoun` (e.g.
  // "Client", "Project", "Site") only ever affects display copy in
  // rollout-tracker-client.js; the schema itself stays generic. `kind` and
  // `stages`/`stage_status` mirror tc-elite-rollout/db.js's own
  // clients/columns/stages shape exactly, just renamed to the generic
  // rows/columns terms this engine already uses everywhere else.
  db.exec(`
    CREATE TABLE IF NOT EXISTS rows (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      -- 'compound' means this row has its own "sub-rows" (see sub_rows
      -- below) -- the row-level mirror of a compound COLUMN's own
      -- stages, by request ("Need Compound Rows as well as Compound
      -- Columns"). Only ever changes what a STATUS-TYPE SIMPLE column's
      -- cell means for this one row (derived rollup instead of a direct
      -- status, exactly like a compound column's cell for every row) --
      -- a text column's cell and a compound column's cell for this row
      -- are untouched either way.
      kind TEXT NOT NULL DEFAULT 'simple' CHECK (kind IN ('simple','compound')),
      created_at TEXT NOT NULL,
      created_by_email TEXT NOT NULL,
      created_by_name TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS columns (
      id INTEGER PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      label TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'simple' CHECK (kind IN ('simple','compound')),
      -- Only meaningful for kind='simple' (a compound column's own cell is
      -- always a derived rollup display, never directly typed -- always
      -- stored as 'status' for those, just ignored). 'text' makes a
      -- SIMPLE column's own master-grid cell a free-text field instead of
      -- a status dropdown, by request ("Add column on the main page
      -- should have Text column capability like the compound pages") --
      -- the master-grid equivalent of a compound column's own text-type
      -- stage. Its own cell_status row still needs a real 'status' value
      -- (NOT NULL, see below) even though it's never shown or read for a
      -- text column -- always written as the 'not_done' placeholder,
      -- same reasoning as a text-type stage's stage_status row, except
      -- that table's own 'status' column is nullable and this one isn't
      -- (changing cell_status's NOT NULL would need a full table rebuild,
      -- not a plain ALTER TABLE ADD COLUMN -- not worth it for a column
      -- whose value is never actually read).
      cell_type TEXT NOT NULL DEFAULT 'status' CHECK (cell_type IN ('status','text')),
      sort_order INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      created_by_email TEXT NOT NULL,
      created_by_name TEXT NOT NULL
    );

    -- Only meaningful for kind='compound' columns. type='status' feeds the
    -- parent column's rollup (see recomputeRollup() below); type='text' is
    -- a free-text field (e.g. tc-elite-rollout's AutoElevate "Domain"/
    -- "WHO") that's purely informational and never part of the rollup.
    CREATE TABLE IF NOT EXISTS stages (
      id INTEGER PRIMARY KEY,
      column_id INTEGER NOT NULL REFERENCES columns(id),
      key TEXT NOT NULL,
      label TEXT NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('status','text')),
      sort_order INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      created_by_email TEXT NOT NULL,
      created_by_name TEXT NOT NULL,
      UNIQUE(column_id, key)
    );

    -- Only meaningful for a compound ROW (rows.kind='compound') -- the
    -- row-level mirror of 'stages' above, transposed: scoped to one
    -- PARENT ROW rather than one column, and un-typed (a sub-row is a
    -- full mini-row, not a single typed cell -- it only ever gets values
    -- for STATUS-TYPE SIMPLE columns, see sub_row_status below, so there
    -- is no 'text' vs 'status' split to make here the way stages.type
    -- makes one).
    CREATE TABLE IF NOT EXISTS sub_rows (
      id INTEGER PRIMARY KEY,
      parent_row_id INTEGER NOT NULL REFERENCES rows(id),
      key TEXT NOT NULL,
      label TEXT NOT NULL,
      sort_order INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      created_by_email TEXT NOT NULL,
      created_by_name TEXT NOT NULL,
      UNIQUE(parent_row_id, key)
    );

    CREATE TABLE IF NOT EXISTS cell_status (
      row_id INTEGER NOT NULL REFERENCES rows(id),
      column_id INTEGER NOT NULL REFERENCES columns(id),
      status TEXT NOT NULL CHECK (status IN ('not_done','started','done','na','cancelled','issue','note')),
      reason TEXT,
      updated_at TEXT NOT NULL,
      updated_by_email TEXT NOT NULL,
      updated_by_name TEXT NOT NULL,
      PRIMARY KEY (row_id, column_id)
    );

    -- Current status per (row, stage) -- only for stages of compound
    -- columns. type='text' stages store their value here too, reusing the
    -- reason column as the free-text field (status left NULL for those),
    -- same convention tc-elite-rollout/db.js uses.
    CREATE TABLE IF NOT EXISTS stage_status (
      row_id INTEGER NOT NULL REFERENCES rows(id),
      stage_id INTEGER NOT NULL REFERENCES stages(id),
      status TEXT CHECK (status IN ('not_done','started','done','na','cancelled','issue','note')),
      reason TEXT,
      updated_at TEXT NOT NULL,
      updated_by_email TEXT NOT NULL,
      updated_by_name TEXT NOT NULL,
      PRIMARY KEY (row_id, stage_id)
    );

    -- Current status per (sub-row, column) -- only for sub-rows of
    -- compound rows, and only ever for STATUS-TYPE SIMPLE columns (see
    -- sub_rows' own comment above for why there's no text-vs-status split
    -- here the way stage_status has) -- so, unlike stage_status, 'status'
    -- here is never meaningfully null and stays NOT NULL.
    CREATE TABLE IF NOT EXISTS sub_row_status (
      sub_row_id INTEGER NOT NULL REFERENCES sub_rows(id),
      column_id INTEGER NOT NULL REFERENCES columns(id),
      status TEXT NOT NULL CHECK (status IN ('not_done','started','done','na','cancelled','issue','note')),
      reason TEXT,
      updated_at TEXT NOT NULL,
      updated_by_email TEXT NOT NULL,
      updated_by_name TEXT NOT NULL,
      PRIMARY KEY (sub_row_id, column_id)
    );

    -- Free-text "columns" a Tracker Manager can add directly inside ONE
    -- compound row's own detail sheet -- by request ("allow independent
    -- adding of text columns to the subsheet, not other columns"), the
    -- row-level mirror of 'stages', but scoped the OTHER way: 'stages' is
    -- scoped to one compound COLUMN and shared by every row; this is
    -- scoped to one compound ROW and shared by every one of ITS sub-rows,
    -- never the main grid or any other row's own sub-table. Text-only (no
    -- 'type' to pick -- status stays owned by the main grid's own
    -- status-type simple columns, which is what feeds this row's rollup).
    CREATE TABLE IF NOT EXISTS sub_row_columns (
      id INTEGER PRIMARY KEY,
      parent_row_id INTEGER NOT NULL REFERENCES rows(id),
      key TEXT NOT NULL,
      label TEXT NOT NULL,
      sort_order INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      created_by_email TEXT NOT NULL,
      created_by_name TEXT NOT NULL,
      UNIQUE(parent_row_id, key)
    );

    -- Current free-text value per (sub-row, sub_row_column) -- the
    -- sub_row_columns mirror of sub_row_status, but text-only throughout
    -- (unlike stage_status, there's no 'status' value ever stored here at
    -- all, just the value itself -- nothing feeds a rollup from this).
    CREATE TABLE IF NOT EXISTS sub_row_column_value (
      sub_row_id INTEGER NOT NULL REFERENCES sub_rows(id),
      sub_row_column_id INTEGER NOT NULL REFERENCES sub_row_columns(id),
      value TEXT,
      updated_at TEXT NOT NULL,
      updated_by_email TEXT NOT NULL,
      updated_by_name TEXT NOT NULL,
      PRIMARY KEY (sub_row_id, sub_row_column_id)
    );

    CREATE TABLE IF NOT EXISTS audit_log (
      id INTEGER PRIMARY KEY,
      changed_at TEXT NOT NULL,
      changed_by_email TEXT NOT NULL,
      changed_by_name TEXT NOT NULL,
      row_id INTEGER,
      column_id INTEGER,
      stage_id INTEGER,
      old_status TEXT,
      new_status TEXT,
      old_reason TEXT,
      new_reason TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_audit_cell ON audit_log(row_id, column_id, changed_at);

    -- Generic per-tracker key/value settings (by request, Nov 2026 --
    -- "Sort alphabetically" is the first one), rather than a single
    -- hardcoded boolean column -- a future per-tracker setting is a new
    -- key, never a schema change. A brand-new table, so (unlike rows/
    -- columns/audit_log above) it needs no ALTER-TABLE migration below --
    -- CREATE TABLE IF NOT EXISTS already handles a pre-existing data.db
    -- that predates this table just fine.
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  // Migrations for a tracker's data.db created before each of these
  // features shipped -- CREATE TABLE IF NOT EXISTS above doesn't touch an
  // already-existing table, so a column added to an existing table (never
  // a brand-new table, which CREATE TABLE IF NOT EXISTS already handles on
  // its own) needs an explicit ALTER TABLE the first time this runs
  // against one of those older files. Same idempotent "check
  // sqlite_master's own stored CREATE statement" guard tc-elite-rollout/
  // db.js's own migrateAddCancelledStatus()/migrateAddIssueStatus() use --
  // cheap and accurate without a separate migrations table, and a no-op on
  // every run after the first. The two audit_log ones must run BEFORE
  // their own index is created below -- confirmed the hard way (against a
  // copy of the real update-break-glass-accounts-mfa-tracker/data.db): an
  // index on a column that doesn't exist on the table yet fails outright.
  function migrateAddColumnKind() {
    const current = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'columns'`).get();
    if (!current || current.sql.includes('kind')) return;
    db.exec(`ALTER TABLE columns ADD COLUMN kind TEXT NOT NULL DEFAULT 'simple' CHECK (kind IN ('simple','compound'))`);
  }
  migrateAddColumnKind();

  function migrateAddCellType() {
    const current = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'columns'`).get();
    if (!current || current.sql.includes('cell_type')) return;
    db.exec(`ALTER TABLE columns ADD COLUMN cell_type TEXT NOT NULL DEFAULT 'status' CHECK (cell_type IN ('status','text'))`);
  }
  migrateAddCellType();

  function migrateAddRowKind() {
    const current = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'rows'`).get();
    if (!current || current.sql.includes('kind')) return;
    db.exec(`ALTER TABLE rows ADD COLUMN kind TEXT NOT NULL DEFAULT 'simple' CHECK (kind IN ('simple','compound'))`);
  }
  migrateAddRowKind();

  function migrateAddAuditStageId() {
    const current = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'audit_log'`).get();
    if (!current || current.sql.includes('stage_id')) return;
    db.exec('ALTER TABLE audit_log ADD COLUMN stage_id INTEGER');
  }
  migrateAddAuditStageId();

  function migrateAddAuditSubRowId() {
    const current = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'audit_log'`).get();
    if (!current || current.sql.includes('sub_row_id')) return;
    db.exec('ALTER TABLE audit_log ADD COLUMN sub_row_id INTEGER');
  }
  migrateAddAuditSubRowId();

  function migrateAddAuditSubRowColumnId() {
    const current = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'audit_log'`).get();
    if (!current || current.sql.includes('sub_row_column_id')) return;
    db.exec('ALTER TABLE audit_log ADD COLUMN sub_row_column_id INTEGER');
  }
  migrateAddAuditSubRowColumnId();

  // Text rows (by request, Nov 2026 -- "a plain text row, where we just
  // type in the label ourselves") -- a new column, not a new `kind` value:
  // widening the existing `kind IN ('simple','compound')` CHECK would need
  // a full SQLite table-rebuild (ALTER TABLE can't touch an existing
  // CHECK), which isn't worth the risk to every tracker's live data.db for
  // what's really an orthogonal flag. A text row stays kind='simple' with
  // is_text_row=1 -- it never gets any cell_status seeded (see
  // seedNewRow/seedNewColumn below), so every bulk/single cell-edit path
  // already skips it for free via their existing `if (!existing) continue`
  // guards, no further special-casing needed there.
  function migrateAddRowIsTextRow() {
    const current = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'rows'`).get();
    if (!current || current.sql.includes('is_text_row')) return;
    db.exec('ALTER TABLE rows ADD COLUMN is_text_row INTEGER NOT NULL DEFAULT 0');
  }
  migrateAddRowIsTextRow();

  // Manual row order (by request, Nov 2026 -- the "Sort alphabetically"
  // toggle) -- rows never had their own sort_order before this; getGrid()
  // always sorted by name. Used ONLY for manual order -- alphabetical mode
  // is computed at read time in getGrid(), never persisted into this
  // column, so toggling the setting is non-destructive either way.
  // Backfilled from each tracker's CURRENT alphabetical order (not
  // insertion order) the first time this runs against an older data.db --
  // so the first time anyone unticks "Sort alphabetically" on an existing
  // tracker, they see the exact order they already had, not something
  // scrambled.
  function migrateAddRowSortOrder() {
    const current = db.prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'rows'`).get();
    if (!current || current.sql.includes('sort_order')) return;
    db.exec('ALTER TABLE rows ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0');
    const existingRows = db.prepare('SELECT id FROM rows ORDER BY name COLLATE NOCASE').all();
    const stmt = db.prepare('UPDATE rows SET sort_order = ? WHERE id = ?');
    existingRows.forEach((row, index) => stmt.run(index, row.id));
  }
  migrateAddRowSortOrder();

  db.exec('CREATE INDEX IF NOT EXISTS idx_audit_stage_cell ON audit_log(row_id, stage_id, changed_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_audit_subrow_cell ON audit_log(sub_row_id, column_id, changed_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_audit_subrowcol_cell ON audit_log(sub_row_id, sub_row_column_id, changed_at)');

  function nowIso() {
    return new Date().toISOString();
  }

  // Generic get/set for the settings table above -- values are always
  // stored as strings (JSON.stringify/parse round-trip handles booleans/
  // numbers/objects alike), kept generic rather than typed per-key so a
  // future per-tracker setting is just a new key, not a new function.
  function getSetting(key, defaultValue) {
    const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
    if (!row) return defaultValue;
    try {
      return JSON.parse(row.value);
    } catch {
      return defaultValue;
    }
  }
  function setSetting(key, value) {
    db.prepare(
      `INSERT INTO settings (key, value) VALUES ($key, $value)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    ).run({ $key: key, $value: JSON.stringify(value) });
  }

  // One-time repair, run on every open (cheap -- bounded by however many
  // text rows x simple columns exist) rather than gated behind a schema
  // check: a text row created before this file's seedNewRow/seedNewColumn
  // got their isTextRow branches (an early version of this feature
  // shipped with "a text row gets NO cell at all", confirmed live on
  // training-test-tracker-tracker's own "Text Row Test" row) has zero
  // cell_status rows for any simple column -- this backfills exactly
  // what seedNewRow would have inserted for it at creation time, had the
  // current logic existed then. Naturally idempotent: a text row already
  // fully seeded (by the current addRow, or by a previous run of this
  // same backfill) has nothing left to insert, so this is a no-op for it.
  function backfillTextRowCells() {
    const textRows = db.prepare('SELECT id FROM rows WHERE is_text_row = 1').all();
    if (textRows.length === 0) return;
    const simpleColumns = db.prepare(`SELECT id FROM columns WHERE kind = 'simple'`).all();
    if (simpleColumns.length === 0) return;
    const systemActor = { email: 'system@dashboard', name: 'System (text row backfill)' };
    db.exec('BEGIN');
    try {
      for (const row of textRows) {
        for (const col of simpleColumns) {
          const existing = db.prepare('SELECT 1 FROM cell_status WHERE row_id = ? AND column_id = ?').get(row.id, col.id);
          if (existing) continue;
          db.prepare(
            `INSERT INTO cell_status (row_id, column_id, status, updated_at, updated_by_email, updated_by_name)
             VALUES ($rowId, $columnId, 'not_done', $updatedAt, $email, $name)`
          ).run({ $rowId: row.id, $columnId: col.id, $updatedAt: nowIso(), $email: systemActor.email, $name: systemActor.name });
          recordAudit({ rowId: row.id, columnId: col.id, newStatus: 'not_done', actor: systemActor });
        }
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
  backfillTextRowCells();

  // Same slugify/uniqueKey pure helpers rollout-tracker-server.js already
  // has of its own (for column keys) -- duplicated here rather than
  // shared, same "small pure helper, independent copy per file" convention
  // this dashboard already follows elsewhere (e.g. tc-elite-rollout/
  // server.js and this engine's own server.js each keep their own copy).
  // Needed here so addColumn()/addStage()/addSubRow() below can derive a
  // stage's/sub-row's key without the caller having to do it.
  function slugify(label) {
    return label
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '');
  }
  function uniqueKey(baseKey, existingKeys) {
    if (!existingKeys.has(baseKey)) return baseKey;
    let n = 2;
    while (existingKeys.has(`${baseKey}_${n}`)) n++;
    return `${baseKey}_${n}`;
  }

  // `actor` is always { email, name } -- req.session.user, same shape
  // every page on this dashboard already reads it in (requireAuth
  // guarantees a signed-in session before any generated tracker's router
  // ever runs).
  function recordAudit({
    rowId = null,
    columnId = null,
    stageId = null,
    subRowId = null,
    subRowColumnId = null,
    oldStatus = null,
    newStatus = null,
    oldReason = null,
    newReason = null,
    actor,
  }) {
    db.prepare(
      `INSERT INTO audit_log (changed_at, changed_by_email, changed_by_name, row_id, column_id, stage_id, sub_row_id, sub_row_column_id, old_status, new_status, old_reason, new_reason)
       VALUES ($changedAt, $email, $name, $rowId, $columnId, $stageId, $subRowId, $subRowColumnId, $oldStatus, $newStatus, $oldReason, $newReason)`
    ).run({
      $changedAt: nowIso(),
      $email: actor.email,
      $name: actor.name,
      $rowId: rowId,
      $columnId: columnId,
      $stageId: stageId,
      $subRowId: subRowId,
      $subRowColumnId: subRowColumnId,
      $oldStatus: oldStatus,
      $newStatus: newStatus,
      $oldReason: oldReason,
      $newReason: newReason,
    });
  }

  // The rollup rule -- identical to tc-elite-rollout/db.js's own
  // computeRollupStatus(), plus 'note' (this engine's 7th status, which
  // tc-elite-rollout doesn't have): over a compound column's status-type
  // stages only (text-type stages never participate) --
  //   all na (or zero status-type stages at all) -> na
  //   ignoring any na/cancelled stages, all remaining done -> done
  //   none of the remaining started/done -> not_done
  //   otherwise -> started
  // 'cancelled' is ignored the same way 'na' is, except when EVERY
  // ignored stage is specifically 'cancelled' (not a mix with 'na', and
  // not zero stages) -- then the rollup is 'cancelled' itself. 'issue' is
  // never ignored and wins first (a single flagged problem shouldn't get
  // diluted into a generic "started" reading); 'note' is checked right
  // after issue, same reasoning but one notch lower -- an annotation
  // still deserves its own visible rollup rather than disappearing into
  // "started". Reused as-is (just given a plain array of statuses) for a
  // compound ROW's own rollup too (see recomputeRowRollup below) -- same
  // rule, just fed from sub-rows instead of stages.
  function computeRollupStatus(stageStatuses) {
    if (stageStatuses.length === 0) return 'na';
    const relevant = stageStatuses.filter((s) => s !== 'na' && s !== 'cancelled');
    if (relevant.length === 0) {
      if (stageStatuses.every((s) => s === 'cancelled')) return 'cancelled';
      return 'na';
    }
    if (relevant.some((s) => s === 'issue')) return 'issue';
    if (relevant.some((s) => s === 'note')) return 'note';
    if (relevant.every((s) => s === 'done')) return 'done';
    if (relevant.every((s) => s === 'not_done')) return 'not_done';
    return 'started';
  }

  // Recomputes and (if changed) persists a row's cell_status for a
  // compound column, from its current stage_status rows. Called after
  // every stage_status write. Writes its own audit_log entry (row_id +
  // column_id, no stage_id -- same shape an ordinary simple-cell edit
  // writes, so getCellHistory below picks it up identically) only when the
  // rollup actually changes, attributed to whoever triggered the
  // underlying stage edit.
  function recomputeRollup(rowId, columnId, actor) {
    const stageRows = db
      .prepare(
        `SELECT ss.status FROM stage_status ss
         JOIN stages s ON s.id = ss.stage_id
         WHERE ss.row_id = ? AND s.column_id = ? AND s.type = 'status'`
      )
      .all(rowId, columnId);
    const newStatus = computeRollupStatus(stageRows.map((r) => r.status));

    const existing = db.prepare('SELECT status FROM cell_status WHERE row_id = ? AND column_id = ?').get(rowId, columnId);
    const oldStatus = existing ? existing.status : null;
    if (oldStatus === newStatus) return; // no real change -- don't pollute the audit log

    db.prepare(
      `INSERT INTO cell_status (row_id, column_id, status, reason, updated_at, updated_by_email, updated_by_name)
       VALUES ($rowId, $columnId, $status, NULL, $updatedAt, $email, $name)
       ON CONFLICT(row_id, column_id) DO UPDATE SET
         status = excluded.status, reason = NULL, updated_at = excluded.updated_at,
         updated_by_email = excluded.updated_by_email, updated_by_name = excluded.updated_by_name`
    ).run({ $rowId: rowId, $columnId: columnId, $status: newStatus, $updatedAt: nowIso(), $email: actor.email, $name: actor.name });

    recordAudit({ rowId, columnId, oldStatus, newStatus, actor });
  }

  // The row-level mirror of recomputeRollup() above, for a compound ROW:
  // recomputes and (if changed) persists cell_status for THIS row, in ONE
  // status-type-simple column, from its own sub_row_status rows (every
  // sub-row's value in that one column) -- writes to the exact same
  // cell_status table a plain simple row's directly-set cell lives in, so
  // getGrid()/getCellHistory() need no special-casing to show it; a
  // compound column's cell (recomputeRollup above) and a compound row's
  // cell (this) simply write to the same place from two different
  // directions, and a cell is never both at once (a compound column's
  // cell is never a status-type-simple column in the first place).
  function recomputeRowRollup(rowId, columnId, actor) {
    const subRowRows = db
      .prepare(
        `SELECT srs.status FROM sub_row_status srs
         JOIN sub_rows sr ON sr.id = srs.sub_row_id
         WHERE sr.parent_row_id = ? AND srs.column_id = ?`
      )
      .all(rowId, columnId);
    const newStatus = computeRollupStatus(subRowRows.map((r) => r.status));

    const existing = db.prepare('SELECT status FROM cell_status WHERE row_id = ? AND column_id = ?').get(rowId, columnId);
    const oldStatus = existing ? existing.status : null;
    if (oldStatus === newStatus) return;

    db.prepare(
      `INSERT INTO cell_status (row_id, column_id, status, reason, updated_at, updated_by_email, updated_by_name)
       VALUES ($rowId, $columnId, $status, NULL, $updatedAt, $email, $name)
       ON CONFLICT(row_id, column_id) DO UPDATE SET
         status = excluded.status, reason = NULL, updated_at = excluded.updated_at,
         updated_by_email = excluded.updated_by_email, updated_by_name = excluded.updated_by_name`
    ).run({ $rowId: rowId, $columnId: columnId, $status: newStatus, $updatedAt: nowIso(), $email: actor.email, $name: actor.name });

    recordAudit({ rowId, columnId, oldStatus, newStatus, actor });
  }

  // Every stage (status OR text type) always gets a stage_status row the
  // moment both the stage and the row exist -- same confirmed-necessary
  // reasoning as tc-elite-rollout/db.js's own seedOneStageStatus(): a
  // text-type stage that never got an initial row would 404 the first
  // time anyone tried to fill it in, since PATCH .../stages/:id is an
  // UPDATE, not an upsert.
  function seedOneStageStatus(rowId, stage, actor) {
    const status = stage.type === 'status' ? 'not_done' : null;
    db.prepare(
      `INSERT INTO stage_status (row_id, stage_id, status, updated_at, updated_by_email, updated_by_name)
       VALUES ($rowId, $stageId, $status, $updatedAt, $email, $name)`
    ).run({ $rowId: rowId, $stageId: stage.id, $status: status, $updatedAt: nowIso(), $email: actor.email, $name: actor.name });
    recordAudit({ rowId, stageId: stage.id, newStatus: status, actor });
  }

  // The sub-row mirror of seedOneStageStatus above -- every sub-row always
  // gets a sub_row_status row, for every status-type-simple column, the
  // moment both exist, same "an UPDATE-only PATCH route would otherwise
  // 404 on first use" reasoning.
  function seedOneSubRowStatus(subRowId, columnId, actor) {
    db.prepare(
      `INSERT INTO sub_row_status (sub_row_id, column_id, status, updated_at, updated_by_email, updated_by_name)
       VALUES ($subRowId, $columnId, 'not_done', $updatedAt, $email, $name)`
    ).run({ $subRowId: subRowId, $columnId: columnId, $updatedAt: nowIso(), $email: actor.email, $name: actor.name });
    recordAudit({ subRowId, columnId, newStatus: 'not_done', actor });
  }

  // The sub_row_columns mirror of seedOneSubRowStatus above -- every
  // sub-row always gets a sub_row_column_value row (blank), for every
  // sub_row_column of its OWN parent row, the moment both exist, same "an
  // UPDATE-only PATCH would otherwise 404 on first use" reasoning. Never
  // writes a status -- this table has none.
  function seedOneSubRowColumnValue(subRowId, subRowColumnId, actor) {
    db.prepare(
      `INSERT INTO sub_row_column_value (sub_row_id, sub_row_column_id, value, updated_at, updated_by_email, updated_by_name)
       VALUES ($subRowId, $subRowColumnId, NULL, $updatedAt, $email, $name)`
    ).run({ $subRowId: subRowId, $subRowColumnId: subRowColumnId, $updatedAt: nowIso(), $email: actor.email, $name: actor.name });
    recordAudit({ subRowId, subRowColumnId, actor });
  }

  // Seeds every EXISTING column for one newly-added row -- mirrors
  // tc-elite-rollout's own seedNewClient(), extended for both compound
  // columns AND compound rows. `kind` is this NEW row's own kind;
  // `subRows` is this new row's own just-created sub-rows (empty for a
  // simple row, or a compound row with none typed in yet). Per column:
  //   - a COMPOUND column: seed its stages (unaffected by this row's own
  //     kind -- a compound row still has a perfectly normal relationship
  //     with every compound column, via its own real row id) and derive
  //     cell_status via recomputeRollup(), same as before this row even
  //     existed.
  //   - a status-type SIMPLE column, when THIS row is compound: seed this
  //     row's own sub-rows into that column and derive cell_status via
  //     recomputeRowRollup() instead of hardcoding not_done -- keeps this
  //     in sync with the one real rollup rule, including the
  //     zero-sub-rows-yet edge case correctly landing on 'na'.
  //   - everything else (a text column regardless of row kind, or a
  //     status-type simple column for a plain simple row): the original
  //     direct not_done insert.
  // A TEXT row (isTextRow -- by request, "I expected to be able to enter
  // Text in that row for each column") gets that same direct not_done
  // insert for EVERY SIMPLE column, regardless of that column's OWN
  // cell_type -- a text row overrides a simple column's cell to mean
  // "free text for this row" the same way a text-type COLUMN overrides it
  // for every row, just the transposed case (see masterCellHtml's own
  // isTextRow branch in rollout-tracker-client.js, and the PATCH
  // /cells/:rowId/:columnId text-edit branch in rollout-tracker-server.js,
  // which both key off row.isTextRow the same way they already key off
  // col.cellType === 'text'). A COMPOUND column is skipped for a text row
  // -- there's no sensible per-row text to show in place of a column-wide
  // stage-derived rollup, so it stays blank/non-interactive there
  // instead, same as before.
  // Runs inside a transaction so a half-seeded row is never left behind by
  // a crash partway through.
  function seedNewRow(rowId, kind, subRows, actor, isTextRow = false) {
    db.exec('BEGIN');
    try {
      const columns = db.prepare('SELECT id, kind, cell_type FROM columns').all();
      for (const col of columns) {
        if (isTextRow) {
          if (col.kind === 'compound') continue;
          db.prepare(
            `INSERT INTO cell_status (row_id, column_id, status, updated_at, updated_by_email, updated_by_name)
             VALUES ($rowId, $columnId, 'not_done', $updatedAt, $email, $name)`
          ).run({ $rowId: rowId, $columnId: col.id, $updatedAt: nowIso(), $email: actor.email, $name: actor.name });
          recordAudit({ rowId, columnId: col.id, newStatus: 'not_done', actor });
          continue;
        }
        if (col.kind === 'compound') {
          const stages = db.prepare('SELECT id, type FROM stages WHERE column_id = ?').all(col.id);
          for (const stage of stages) seedOneStageStatus(rowId, stage, actor);
          recomputeRollup(rowId, col.id, actor);
          continue;
        }
        if (col.cell_type === 'status' && kind === 'compound') {
          for (const subRow of subRows) seedOneSubRowStatus(subRow.id, col.id, actor);
          recomputeRowRollup(rowId, col.id, actor);
          continue;
        }
        db.prepare(
          `INSERT INTO cell_status (row_id, column_id, status, updated_at, updated_by_email, updated_by_name)
           VALUES ($rowId, $columnId, 'not_done', $updatedAt, $email, $name)`
        ).run({ $rowId: rowId, $columnId: col.id, $updatedAt: nowIso(), $email: actor.email, $name: actor.name });
        recordAudit({ rowId, columnId: col.id, newStatus: 'not_done', actor });
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // Seeds every EXISTING row for one newly-added column -- the
  // column-based mirror of seedNewRow() above, extended the same way.
  // `stages` is this new column's own just-created stages (meaningful
  // only for kind='compound'). Per row:
  //   - a COMPOUND column: seed `stages` for this row and derive
  //     cell_status via recomputeRollup() (unaffected by this row's own
  //     kind), exactly as before.
  //   - a status-type SIMPLE column, for a COMPOUND row: seed this row's
  //     own EXISTING sub-rows into the new column and derive cell_status
  //     via recomputeRowRollup(), same reasoning as seedNewRow's own
  //     mirrored branch.
  //   - everything else: the original direct not_done insert.
  // A TEXT row (is_text_row=1), same mirrored reasoning as seedNewRow's
  // own isTextRow branch: gets the direct not_done insert for this new
  // column too when it's SIMPLE (regardless of its own cellType -- a
  // text row's cell is free text everywhere a simple column exists,
  // including ones added after the row itself), skipped entirely when
  // the new column is COMPOUND (nothing sensible to seed there).
  function seedNewColumn(columnId, kind, cellType, stages, actor) {
    db.exec('BEGIN');
    try {
      const rows = db.prepare('SELECT id, kind, is_text_row FROM rows').all();
      for (const row of rows) {
        if (row.is_text_row) {
          if (kind === 'compound') continue;
          db.prepare(
            `INSERT INTO cell_status (row_id, column_id, status, updated_at, updated_by_email, updated_by_name)
             VALUES ($rowId, $columnId, 'not_done', $updatedAt, $email, $name)`
          ).run({ $rowId: row.id, $columnId: columnId, $updatedAt: nowIso(), $email: actor.email, $name: actor.name });
          recordAudit({ rowId: row.id, columnId, newStatus: 'not_done', actor });
          continue;
        }
        if (kind === 'compound') {
          for (const stage of stages) seedOneStageStatus(row.id, stage, actor);
          recomputeRollup(row.id, columnId, actor);
          continue;
        }
        if (cellType === 'status' && row.kind === 'compound') {
          const subRows = db.prepare('SELECT id FROM sub_rows WHERE parent_row_id = ?').all(row.id);
          for (const subRow of subRows) seedOneSubRowStatus(subRow.id, columnId, actor);
          recomputeRowRollup(row.id, columnId, actor);
          continue;
        }
        db.prepare(
          `INSERT INTO cell_status (row_id, column_id, status, updated_at, updated_by_email, updated_by_name)
           VALUES ($rowId, $columnId, 'not_done', $updatedAt, $email, $name)`
        ).run({ $rowId: row.id, $columnId: columnId, $updatedAt: nowIso(), $email: actor.email, $name: actor.name });
        recordAudit({ rowId: row.id, columnId, newStatus: 'not_done', actor });
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // Seeds one newly-added stage (added to an already-existing compound
  // column) across every existing row, then recomputes each row's rollup
  // for that column if it's a status-type stage -- a freshly added status
  // stage can change what "all done" means for rows that were previously
  // fully done on that column; a text stage never affects the rollup.
  function seedNewStage(stage, columnId, actor) {
    db.exec('BEGIN');
    try {
      const rows = db.prepare('SELECT id FROM rows').all();
      for (const row of rows) {
        seedOneStageStatus(row.id, stage, actor);
        if (stage.type === 'status') recomputeRollup(row.id, columnId, actor);
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // The sub-row mirror of seedNewStage above -- seeds one newly-added
  // sub-row (added to an already-existing compound row) across every
  // EXISTING status-type-simple column, then recomputes that row's own
  // rollup for each of those columns -- a freshly added sub-row can
  // change what "all done" means for a column that was previously fully
  // done on this row.
  function seedNewSubRow(subRowId, rowId, actor) {
    db.exec('BEGIN');
    try {
      const columns = db.prepare(`SELECT id FROM columns WHERE kind = 'simple' AND cell_type = 'status'`).all();
      for (const col of columns) {
        seedOneSubRowStatus(subRowId, col.id, actor);
        recomputeRowRollup(rowId, col.id, actor);
      }
      // This row's own sub_row_columns (text-only, scoped to this one
      // row's detail sheet -- see sub_row_columns' own schema comment) --
      // no rollup implications, just a blank value seeded.
      const subRowColumns = db.prepare('SELECT id FROM sub_row_columns WHERE parent_row_id = ?').all(rowId);
      for (const src of subRowColumns) seedOneSubRowColumnValue(subRowId, src.id, actor);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // Adds one row -- kind 'simple' (the pre-existing behaviour) or
  // 'compound' (an initial sub-row label list, by request -- "Need
  // Compound Rows as well as Compound Columns", same "typed in right on
  // the Add form" shape a compound column's own initial stage list
  // already uses). Name required, unique. Seeds every existing column
  // (skipped entirely for a text row -- see seedNewRow's own isTextRow
  // branch). `isTextRow` (by request, Nov 2026) forces `kind` to 'simple'
  // and gets no sub-rows, regardless of what's passed in -- a text row is
  // always just a label, never compound. sort_order: a text row goes
  // ABOVE every existing row (MIN - 1, lands at the top without
  // renumbering anything else, even in manual-order mode); a normal/
  // compound row is simply appended (MAX + 1), same "new stuff goes at
  // the end unless told otherwise" convention columns/stages/sub_rows
  // already use for their own sort_order. Returns the new row id, or null
  // if the name is already taken (caller returns 409).
  function addRow(name, kind, subRowLabels, actor, isTextRow = false) {
    const existing = db.prepare('SELECT id FROM rows WHERE name = ?').get(name);
    if (existing) return null;
    const effectiveKind = isTextRow ? 'simple' : kind;
    const sortRow = db.prepare('SELECT COALESCE(MIN(sort_order), 0) AS minSort, COALESCE(MAX(sort_order), -1) AS maxSort FROM rows').get();
    const sortOrderForNewRow = isTextRow ? sortRow.minSort - 1 : sortRow.maxSort + 1;
    const info = db
      .prepare(
        `INSERT INTO rows (name, kind, is_text_row, sort_order, created_at, created_by_email, created_by_name)
         VALUES ($name, $kind, $isTextRow, $sortOrder, $createdAt, $email, $name2)`
      )
      .run({
        $name: name,
        $kind: effectiveKind,
        $isTextRow: isTextRow ? 1 : 0,
        $sortOrder: sortOrderForNewRow,
        $createdAt: nowIso(),
        $email: actor.email,
        $name2: actor.name,
      });
    const rowId = Number(info.lastInsertRowid);

    const createdSubRows = []; // { id } for every sub-row just created
    if (!isTextRow && effectiveKind === 'compound' && Array.isArray(subRowLabels)) {
      const existingKeys = new Set();
      let sortOrder = 0;
      for (const label of subRowLabels) {
        if (!label || !String(label).trim()) continue;
        const key = uniqueKey(slugify(label), existingKeys);
        existingKeys.add(key);
        const subRowInfo = db
          .prepare(
            `INSERT INTO sub_rows (parent_row_id, key, label, sort_order, created_at, created_by_email, created_by_name)
             VALUES ($rowId, $key, $label, $sortOrder, $createdAt, $email, $name)`
          )
          .run({ $rowId: rowId, $key: key, $label: String(label).trim(), $sortOrder: sortOrder++, $createdAt: nowIso(), $email: actor.email, $name: actor.name });
        const subRowId = Number(subRowInfo.lastInsertRowid);
        recordAudit({ rowId, subRowId, actor });
        createdSubRows.push({ id: subRowId });
      }
    }

    seedNewRow(rowId, effectiveKind, createdSubRows, actor, isTextRow);
    return rowId;
  }

  // Adds one column -- kind 'simple' (no stages; cellType 'status' for an
  // ordinary status-dropdown cell, or 'text' for a plain free-text cell,
  // by request -- the master-grid equivalent of a compound column's own
  // text-type stage) or kind 'compound' (an initial stage list, each
  // { label, type: 'status'|'text' }, same shape tc-elite-rollout's own
  // POST /columns accepts -- cellType is irrelevant for these, always
  // stored as 'status'). `key` is the caller's already-derived unique
  // column key (rollout-tracker-server.js's own uniqueKey(slugify(label),
  // ...), same convention as before this change); each stage's own key is
  // derived here instead, scoped to "unique within this column" rather
  // than dashboard-wide. Seeds every existing row. Returns the new column
  // id.
  function addColumn(label, key, kind, cellType, stagesInput, actor) {
    const sortRow = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS maxSort FROM columns').get();
    const sortOrder = sortRow.maxSort + 1;
    const resolvedCellType = kind === 'simple' && cellType === 'text' ? 'text' : 'status';
    const info = db
      .prepare(
        `INSERT INTO columns (key, label, kind, cell_type, sort_order, created_at, created_by_email, created_by_name)
         VALUES ($key, $label, $kind, $cellType, $sortOrder, $createdAt, $email, $name)`
      )
      .run({ $key: key, $label: label, $kind: kind, $cellType: resolvedCellType, $sortOrder: sortOrder, $createdAt: nowIso(), $email: actor.email, $name: actor.name });
    const columnId = Number(info.lastInsertRowid);
    recordAudit({ columnId, newStatus: null, actor });

    const createdStages = []; // { id, type } for every stage just created, status AND text
    if (kind === 'compound' && Array.isArray(stagesInput)) {
      const existingStageKeys = new Set();
      let stageSort = 0;
      for (const s of stagesInput) {
        if (!s.label || !String(s.label).trim()) continue;
        const type = s.type === 'text' ? 'text' : 'status';
        const stageKey = uniqueKey(slugify(s.label), existingStageKeys);
        existingStageKeys.add(stageKey);
        const stageInfo = db
          .prepare(
            `INSERT INTO stages (column_id, key, label, type, sort_order, created_at, created_by_email, created_by_name)
             VALUES ($columnId, $key, $label, $type, $sortOrder, $createdAt, $email, $name)`
          )
          .run({ $columnId: columnId, $key: stageKey, $label: s.label.trim(), $type: type, $sortOrder: stageSort++, $createdAt: nowIso(), $email: actor.email, $name: actor.name });
        const stageId = Number(stageInfo.lastInsertRowid);
        recordAudit({ columnId, stageId, actor });
        createdStages.push({ id: stageId, type });
      }
    }

    seedNewColumn(columnId, kind, resolvedCellType, createdStages, actor);
    return columnId;
  }

  // Adds one stage to an already-existing compound column -- the "Add
  // Stage" action on a detail sheet. Seeds it across every existing row
  // and recomputes rollups per seedNewStage() above. Returns { id, key }.
  function addStage(columnId, label, type, actor) {
    const stageType = type === 'text' ? 'text' : 'status';
    const existingKeys = new Set(db.prepare('SELECT key FROM stages WHERE column_id = ?').all(columnId).map((r) => r.key));
    const key = uniqueKey(slugify(label), existingKeys);
    const maxSort = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM stages WHERE column_id = ?').get(columnId).m;
    const info = db
      .prepare(
        `INSERT INTO stages (column_id, key, label, type, sort_order, created_at, created_by_email, created_by_name)
         VALUES ($columnId, $key, $label, $type, $sortOrder, $createdAt, $email, $name)`
      )
      .run({ $columnId: columnId, $key: key, $label: label.trim(), $type: stageType, $sortOrder: maxSort + 1, $createdAt: nowIso(), $email: actor.email, $name: actor.name });
    const stageId = Number(info.lastInsertRowid);
    recordAudit({ columnId, stageId, actor });
    seedNewStage({ id: stageId, type: stageType }, columnId, actor);
    return { id: stageId, key };
  }

  // The sub-row mirror of addStage above -- adds one sub-row to an
  // already-existing compound row (the "Add Sub-Row" action on that row's
  // own detail sheet). Seeds it across every existing status-type-simple
  // column and recomputes rollups per seedNewSubRow() above. Returns
  // { id, key }.
  function addSubRow(rowId, label, actor) {
    const existingKeys = new Set(db.prepare('SELECT key FROM sub_rows WHERE parent_row_id = ?').all(rowId).map((r) => r.key));
    const key = uniqueKey(slugify(label), existingKeys);
    const maxSort = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM sub_rows WHERE parent_row_id = ?').get(rowId).m;
    const info = db
      .prepare(
        `INSERT INTO sub_rows (parent_row_id, key, label, sort_order, created_at, created_by_email, created_by_name)
         VALUES ($rowId, $key, $label, $sortOrder, $createdAt, $email, $name)`
      )
      .run({ $rowId: rowId, $key: key, $label: label.trim(), $sortOrder: maxSort + 1, $createdAt: nowIso(), $email: actor.email, $name: actor.name });
    const subRowId = Number(info.lastInsertRowid);
    recordAudit({ rowId, subRowId, actor });
    seedNewSubRow(subRowId, rowId, actor);
    return { id: subRowId, key };
  }

  // Adds one text-only "sub-row column" to an already-existing compound
  // row -- the "Add Column" action on that row's own detail sheet, by
  // request ("allow independent adding of text columns to the subsheet,
  // not other columns"). Scoped to just this one row (see sub_row_columns'
  // own schema comment) -- never touches the main grid, other rows, or
  // any status logic. Seeds a blank value across every existing sub-row.
  // Returns { id, key }.
  function addSubRowColumn(rowId, label, actor) {
    const existingKeys = new Set(db.prepare('SELECT key FROM sub_row_columns WHERE parent_row_id = ?').all(rowId).map((r) => r.key));
    const key = uniqueKey(slugify(label), existingKeys);
    const maxSort = db.prepare('SELECT COALESCE(MAX(sort_order), -1) AS m FROM sub_row_columns WHERE parent_row_id = ?').get(rowId).m;
    const info = db
      .prepare(
        `INSERT INTO sub_row_columns (parent_row_id, key, label, sort_order, created_at, created_by_email, created_by_name)
         VALUES ($rowId, $key, $label, $sortOrder, $createdAt, $email, $name)`
      )
      .run({ $rowId: rowId, $key: key, $label: label.trim(), $sortOrder: maxSort + 1, $createdAt: nowIso(), $email: actor.email, $name: actor.name });
    const subRowColumnId = Number(info.lastInsertRowid);
    recordAudit({ rowId, subRowColumnId, actor });
    db.exec('BEGIN');
    try {
      const subRows = db.prepare('SELECT id FROM sub_rows WHERE parent_row_id = ?').all(rowId);
      for (const sr of subRows) seedOneSubRowColumnValue(sr.id, subRowColumnId, actor);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return { id: subRowColumnId, key };
  }

  // Re-numbers every column's sort_order to match `orderedColumnIds`'
  // own position (0, 1, 2, ...) -- by request ("Dragging a column left or
  // right... Each column will need to be numbered to retain order after
  // refresh"). The caller (rollout-tracker-server.js's own PUT
  // /columns/order) already validates this is exactly the current set of
  // column ids, just reordered -- this function trusts that and just
  // writes the new positions, wrapped in one transaction so a half-
  // renumbered table is never left behind by a crash partway through.
  // Unaffected by kind -- a compound column reorders exactly like a
  // simple one, only its master cell's editability differs.
  function reorderColumns(orderedColumnIds) {
    db.exec('BEGIN');
    try {
      orderedColumnIds.forEach((columnId, index) => {
        db.prepare('UPDATE columns SET sort_order = ? WHERE id = ?').run(index, columnId);
      });
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // The row-level mirror of reorderColumns() above -- by request ("we can
  // drag them into any order manually"). Only meaningful while the
  // tracker's own "Sort alphabetically" setting is off (getGrid() ignores
  // sort_order entirely while it's on), but this function itself doesn't
  // need to know or care about that setting -- it just writes positions,
  // same "trust the caller already validated the id set" convention
  // reorderColumns() already follows (rollout-tracker-server.js's own PUT
  // /rows/order does that validation).
  function reorderRows(orderedRowIds) {
    db.exec('BEGIN');
    try {
      orderedRowIds.forEach((rowId, index) => {
        db.prepare('UPDATE rows SET sort_order = ? WHERE id = ?').run(index, rowId);
      });
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // Re-numbers one compound column's own stages to match
  // `orderedStageIds`' position -- the detail-sheet mirror of
  // reorderColumns() above ("move the columns on a compound tab like they
  // can on the main table"). The caller (rollout-tracker-server.js's own
  // PUT /columns/:columnId/stages/order) already validates this is
  // exactly the current set of that column's own stage ids, just
  // reordered.
  function reorderStages(orderedStageIds) {
    db.exec('BEGIN');
    try {
      orderedStageIds.forEach((stageId, index) => {
        db.prepare('UPDATE stages SET sort_order = ? WHERE id = ?').run(index, stageId);
      });
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // Single-cell edit -- a SIMPLE column only (the caller/server.js is
  // responsible for rejecting a compound column's cell, AND a status-type
  // simple column's cell on a COMPOUND row, before reaching here, same
  // "never trust the client alone" rule every other admin-gated action on
  // this dashboard follows). Returns the { status, reason } written, or
  // null if no such row/column cell exists (caller returns 404).
  function setCell(rowId, columnId, status, reason, actor) {
    const existing = db.prepare('SELECT status, reason FROM cell_status WHERE row_id = ? AND column_id = ?').get(rowId, columnId);
    if (!existing) return null;
    db.prepare(
      `UPDATE cell_status SET status = $status, reason = $reason, updated_at = $updatedAt, updated_by_email = $email, updated_by_name = $name
       WHERE row_id = $rowId AND column_id = $columnId`
    ).run({ $status: status, $reason: reason, $updatedAt: nowIso(), $email: actor.email, $name: actor.name, $rowId: rowId, $columnId: columnId });
    recordAudit({ rowId, columnId, oldStatus: existing.status, newStatus: status, oldReason: existing.reason, newReason: reason, actor });
    return { status, reason };
  }

  // Updates one stage's value (a status for type='status' stages, or free
  // text in `reason` for type='text' stages -- the caller/server.js has
  // already shaped status/reason correctly per the stage's own type,
  // same convention setCell() above is trusted with). Triggers a rollup
  // recompute for the parent column afterward when it's a status-type
  // stage. Returns the { status, reason } written, or null if no such
  // row/stage cell exists (caller returns 404); undefined if the stage
  // itself doesn't exist (caller returns 404 too, with a different
  // message).
  function setStage(rowId, stageId, status, reason, actor) {
    const stage = db.prepare('SELECT * FROM stages WHERE id = ?').get(stageId);
    if (!stage) return undefined;
    const existing = db.prepare('SELECT * FROM stage_status WHERE row_id = ? AND stage_id = ?').get(rowId, stageId);
    if (!existing) return null;
    db.prepare(
      `UPDATE stage_status SET status = $status, reason = $reason, updated_at = $updatedAt, updated_by_email = $email, updated_by_name = $name
       WHERE row_id = $rowId AND stage_id = $stageId`
    ).run({ $status: status, $reason: reason, $updatedAt: nowIso(), $email: actor.email, $name: actor.name, $rowId: rowId, $stageId: stageId });
    recordAudit({ rowId, stageId, oldStatus: existing.status, newStatus: status, oldReason: existing.reason, newReason: reason, actor });
    if (stage.type === 'status') recomputeRollup(rowId, stage.column_id, actor);
    return { status, reason };
  }

  // The sub-row mirror of setStage above -- updates one sub-row's status
  // for one status-type-simple column (the caller/server.js has already
  // confirmed both exist and the column is the right kind/cellType, same
  // "never trust the client alone" convention). Triggers a rollup
  // recompute for the parent row afterward. Returns the { status, reason }
  // written, or null if no such sub-row/column cell exists (caller returns
  // 404); undefined if the sub-row itself doesn't exist.
  function setSubRowCell(subRowId, columnId, status, reason, actor) {
    const subRow = db.prepare('SELECT * FROM sub_rows WHERE id = ?').get(subRowId);
    if (!subRow) return undefined;
    const existing = db.prepare('SELECT * FROM sub_row_status WHERE sub_row_id = ? AND column_id = ?').get(subRowId, columnId);
    if (!existing) return null;
    db.prepare(
      `UPDATE sub_row_status SET status = $status, reason = $reason, updated_at = $updatedAt, updated_by_email = $email, updated_by_name = $name
       WHERE sub_row_id = $subRowId AND column_id = $columnId`
    ).run({ $status: status, $reason: reason, $updatedAt: nowIso(), $email: actor.email, $name: actor.name, $subRowId: subRowId, $columnId: columnId });
    recordAudit({ subRowId, columnId, oldStatus: existing.status, newStatus: status, oldReason: existing.reason, newReason: reason, actor });
    recomputeRowRollup(subRow.parent_row_id, columnId, actor);
    return { status, reason };
  }

  // The sub_row_columns mirror of setSubRowCell above -- updates one
  // sub-row's free-text value for one of its own row's sub_row_columns.
  // No rollup to recompute -- purely informational, same as a text-type
  // stage's own value. Returns { value } written, or null if no such
  // sub-row/sub-row-column value exists (caller returns 404); undefined
  // if the sub-row itself doesn't exist.
  function setSubRowColumnValue(subRowId, subRowColumnId, value, actor) {
    const subRow = db.prepare('SELECT * FROM sub_rows WHERE id = ?').get(subRowId);
    if (!subRow) return undefined;
    const existing = db.prepare('SELECT * FROM sub_row_column_value WHERE sub_row_id = ? AND sub_row_column_id = ?').get(subRowId, subRowColumnId);
    if (!existing) return null;
    db.prepare(
      `UPDATE sub_row_column_value SET value = $value, updated_at = $updatedAt, updated_by_email = $email, updated_by_name = $name
       WHERE sub_row_id = $subRowId AND sub_row_column_id = $subRowColumnId`
    ).run({ $value: value, $updatedAt: nowIso(), $email: actor.email, $name: actor.name, $subRowId: subRowId, $subRowColumnId: subRowColumnId });
    recordAudit({ subRowId, subRowColumnId, oldReason: existing.value, newReason: value, actor });
    return { value };
  }

  // Sets every SIMPLE STATUS column's cell for one row to the same
  // status/reason -- mirrors tc-elite-rollout's own bulkSetCells().
  // Compound columns are skipped entirely -- their cell_status is never
  // directly settable, only ever derived from their own stages (see
  // bulkSetStages() below for the detail-sheet equivalent). Text columns
  // are skipped too -- a status value doesn't apply to a free-text field
  // (same reasoning compound columns are excluded for). The
  // caller/server.js rejects this whole action up front for a COMPOUND
  // row (every column it could touch here is derived for that row, see
  // bulkSetSubRow below for its own detail-sheet equivalent) -- this
  // function trusts that and is never actually called for one. Returns
  // the affected column ids.
  function bulkSetRow(rowId, status, reason, actor) {
    const columns = db.prepare(`SELECT id FROM columns WHERE kind = 'simple' AND cell_type = 'status'`).all();
    db.exec('BEGIN');
    try {
      for (const col of columns) {
        const existing = db.prepare('SELECT status, reason FROM cell_status WHERE row_id = ? AND column_id = ?').get(rowId, col.id);
        if (!existing) continue;
        db.prepare(
          `UPDATE cell_status SET status = $status, reason = $reason, updated_at = $updatedAt, updated_by_email = $email, updated_by_name = $name
           WHERE row_id = $rowId AND column_id = $columnId`
        ).run({ $status: status, $reason: reason, $updatedAt: nowIso(), $email: actor.email, $name: actor.name, $rowId: rowId, $columnId: col.id });
        recordAudit({ rowId, columnId: col.id, oldStatus: existing.status, newStatus: status, oldReason: existing.reason, newReason: reason, actor });
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return columns.map((c) => c.id);
  }

  // Sets one column's cell for a set of rows (or every row, if `rowIds` is
  // null) to the same status/reason -- mirrors tc-elite-rollout's own
  // bulkSetColumnCells(). Caller/server.js rejects a compound column
  // before reaching here, same as setCell() above. For a STATUS-type
  // column specifically, any COMPOUND row among the targeted set is
  // silently skipped (its cell is derived from its own sub-rows, never
  // directly settable) -- same exclusion bulkSetRow() above already
  // applies the other way around -- and, same reasoning, any TEXT row is
  // skipped too: for a status-type column, a text row's own cell is its
  // free-text field (see seedNewRow's own isTextRow comment), not a real
  // status, so a bulk status-set must never land there. A TEXT column
  // stays settable regardless of a row's own kind (text cells are
  // untouched by compound rows, see seedNewRow's own comment, AND a text
  // row's own free-text cell in a text column is exactly what this bulk
  // action is supposed to overwrite -- no exclusion needed there either).
  // Returns the affected row ids (every id the caller asked for, whether
  // or not it was actually skipped -- same "report what was targeted"
  // shape this function already had).
  function bulkSetColumn(columnId, status, reason, actor, rowIds = null) {
    const column = db.prepare('SELECT cell_type FROM columns WHERE id = ?').get(columnId);
    const compoundRowIds =
      column.cell_type === 'status'
        ? new Set(db.prepare(`SELECT id FROM rows WHERE kind = 'compound' OR is_text_row = 1`).all().map((r) => r.id))
        : new Set();
    const rows = rowIds ? rowIds.map((id) => ({ id })) : db.prepare('SELECT id FROM rows').all();
    db.exec('BEGIN');
    try {
      for (const row of rows) {
        if (compoundRowIds.has(row.id)) continue;
        const existing = db.prepare('SELECT status, reason FROM cell_status WHERE row_id = ? AND column_id = ?').get(row.id, columnId);
        if (!existing) continue;
        db.prepare(
          `UPDATE cell_status SET status = $status, reason = $reason, updated_at = $updatedAt, updated_by_email = $email, updated_by_name = $name
           WHERE row_id = $rowId AND column_id = $columnId`
        ).run({ $status: status, $reason: reason, $updatedAt: nowIso(), $email: actor.email, $name: actor.name, $rowId: row.id, $columnId: columnId });
        recordAudit({ rowId: row.id, columnId, oldStatus: existing.status, newStatus: status, oldReason: existing.reason, newReason: reason, actor });
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    return rows.map((r) => r.id);
  }

  // Sets every STATUS-type stage's stage_status for one row, within one
  // compound column, to the same status/reason -- the detail-sheet
  // equivalent of bulkSetRow() above. text-type stages are skipped (they
  // hold free text, not a status). Recomputes the column's rollup for
  // this row afterward. Returns the affected stage ids.
  function bulkSetStages(rowId, columnId, status, reason, actor) {
    const stages = db.prepare(`SELECT id FROM stages WHERE column_id = ? AND type = 'status'`).all(columnId);
    db.exec('BEGIN');
    try {
      for (const stage of stages) {
        const existing = db.prepare('SELECT status, reason FROM stage_status WHERE row_id = ? AND stage_id = ?').get(rowId, stage.id);
        if (!existing) continue;
        db.prepare(
          `UPDATE stage_status SET status = $status, reason = $reason, updated_at = $updatedAt, updated_by_email = $email, updated_by_name = $name
           WHERE row_id = $rowId AND stage_id = $stageId`
        ).run({ $status: status, $reason: reason, $updatedAt: nowIso(), $email: actor.email, $name: actor.name, $rowId: rowId, $stageId: stage.id });
        recordAudit({ rowId, stageId: stage.id, oldStatus: existing.status, newStatus: status, oldReason: existing.reason, newReason: reason, actor });
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    recomputeRollup(rowId, columnId, actor);
    return stages.map((s) => s.id);
  }

  // Sets one stage's stage_status for a set of rows to the same value in
  // one go -- the column-based mirror of bulkSetStages() above (which
  // sets a whole row within one detail sheet). DOES support text-type
  // stages (setting every row's free-text field to the same string) --
  // server.js shapes status/reason correctly per stage.type first, same
  // convention PATCH .../stages/:rowId/:stageId already uses. Recomputes
  // the rollup for every affected row afterward, only if it's a
  // status-type stage. Returns the affected row ids.
  function bulkSetStageColumn(stageId, status, reason, actor, rowIds = null) {
    const stage = db.prepare('SELECT * FROM stages WHERE id = ?').get(stageId);
    const rows = rowIds ? rowIds.map((id) => ({ id })) : db.prepare('SELECT id FROM rows').all();
    db.exec('BEGIN');
    try {
      for (const row of rows) {
        const existing = db.prepare('SELECT status, reason FROM stage_status WHERE row_id = ? AND stage_id = ?').get(row.id, stageId);
        if (!existing) continue;
        db.prepare(
          `UPDATE stage_status SET status = $status, reason = $reason, updated_at = $updatedAt, updated_by_email = $email, updated_by_name = $name
           WHERE row_id = $rowId AND stage_id = $stageId`
        ).run({ $status: status, $reason: reason, $updatedAt: nowIso(), $email: actor.email, $name: actor.name, $rowId: row.id, $stageId: stageId });
        recordAudit({ rowId: row.id, stageId, oldStatus: existing.status, newStatus: status, oldReason: existing.reason, newReason: reason, actor });
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    if (stage.type === 'status') {
      for (const row of rows) recomputeRollup(row.id, stage.column_id, actor);
    }
    return rows.map((r) => r.id);
  }

  // The sub-row mirror of bulkSetStages above -- sets every STATUS-TYPE
  // SIMPLE column's sub_row_status for one sub-row, within one compound
  // row, to the same status/reason -- the detail-sheet "Set [sub-row]"
  // action. Recomputes this row's own rollup for every affected column
  // afterward. Returns the affected column ids.
  function bulkSetSubRow(subRowId, status, reason, actor) {
    const subRow = db.prepare('SELECT * FROM sub_rows WHERE id = ?').get(subRowId);
    const columns = db.prepare(`SELECT id FROM columns WHERE kind = 'simple' AND cell_type = 'status'`).all();
    db.exec('BEGIN');
    try {
      for (const col of columns) {
        const existing = db.prepare('SELECT status, reason FROM sub_row_status WHERE sub_row_id = ? AND column_id = ?').get(subRowId, col.id);
        if (!existing) continue;
        db.prepare(
          `UPDATE sub_row_status SET status = $status, reason = $reason, updated_at = $updatedAt, updated_by_email = $email, updated_by_name = $name
           WHERE sub_row_id = $subRowId AND column_id = $columnId`
        ).run({ $status: status, $reason: reason, $updatedAt: nowIso(), $email: actor.email, $name: actor.name, $subRowId: subRowId, $columnId: col.id });
        recordAudit({ subRowId, columnId: col.id, oldStatus: existing.status, newStatus: status, oldReason: existing.reason, newReason: reason, actor });
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    for (const col of columns) recomputeRowRollup(subRow.parent_row_id, col.id, actor);
    return columns.map((c) => c.id);
  }

  // The sub-row mirror of bulkSetStageColumn above -- sets one
  // STATUS-TYPE SIMPLE column's sub_row_status for a set of sub-rows (or
  // every sub-row of this one compound row, if `subRowIds` is null) to
  // the same value in one go -- the detail-sheet "Set [column]" action.
  // Always status (unlike bulkSetStageColumn, which also supports
  // text-type stages) -- a sub-row never targets a text column at all
  // (see sub_rows' own schema comment). Recomputes this row's own rollup
  // for that column afterward. Returns the affected sub-row ids.
  function bulkSetColumnAcrossSubRows(rowId, columnId, status, reason, actor, subRowIds = null) {
    const subRows = subRowIds ? subRowIds.map((id) => ({ id })) : db.prepare('SELECT id FROM sub_rows WHERE parent_row_id = ?').all(rowId);
    db.exec('BEGIN');
    try {
      for (const subRow of subRows) {
        const existing = db.prepare('SELECT status, reason FROM sub_row_status WHERE sub_row_id = ? AND column_id = ?').get(subRow.id, columnId);
        if (!existing) continue;
        db.prepare(
          `UPDATE sub_row_status SET status = $status, reason = $reason, updated_at = $updatedAt, updated_by_email = $email, updated_by_name = $name
           WHERE sub_row_id = $subRowId AND column_id = $columnId`
        ).run({ $status: status, $reason: reason, $updatedAt: nowIso(), $email: actor.email, $name: actor.name, $subRowId: subRow.id, $columnId: columnId });
        recordAudit({ subRowId: subRow.id, columnId, oldStatus: existing.status, newStatus: status, oldReason: existing.reason, newReason: reason, actor });
      }
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    recomputeRowRollup(rowId, columnId, actor);
    return subRows.map((s) => s.id);
  }

  // Renames a row -- mirrors tc-elite-rollout's own renameClient(). Dedupe
  // check (excluding self) is the caller's job, same convention as
  // tc-elite-rollout/server.js's own PATCH /clients/:clientId/name.
  function renameRow(rowId, newName, actor) {
    const row = db.prepare('SELECT name FROM rows WHERE id = ?').get(rowId);
    if (!row) return null;
    db.prepare('UPDATE rows SET name = $name WHERE id = $id').run({ $name: newName, $id: rowId });
    recordAudit({ rowId, oldStatus: row.name, newStatus: newName, actor });
    return newName;
  }

  // The column-level mirror of renameRow() above -- by request ("need
  // the capability to edit a column name"). No duplicate-label check
  // needed, unlike renameRow()'s dedupe (rows.name is UNIQUE; columns.key
  // is the only unique identifier a column has -- columns.label never has
  // been, and still isn't, required to be). Returns the new label, or
  // null if no such column exists (caller returns 404).
  function renameColumn(columnId, newLabel, actor) {
    const column = db.prepare('SELECT label FROM columns WHERE id = ?').get(columnId);
    if (!column) return null;
    db.prepare('UPDATE columns SET label = $label WHERE id = $id').run({ $label: newLabel, $id: columnId });
    recordAudit({ columnId, oldStatus: column.label, newStatus: newLabel, actor });
    return newLabel;
  }

  // The sub-sheet mirror of renameRow() above -- renames one SUB-ROW
  // within a compound row's own detail sheet (by request: name-edit
  // capability on rows, not columns -- a sub-row plays the "row" role on
  // that sheet, same as a master-grid row, so it gets the same ungated
  // rename; stages and sub_row_columns play the "column" role there and,
  // matching the main table (tc-elite-rollout, which has no rename for
  // either), get no rename at all). No duplicate-label check -- same as
  // renameColumn above, sub_rows.key (not label) is the only thing
  // addSubRow() already de-dupes.
  function renameSubRow(subRowId, newName, actor) {
    const subRow = db.prepare('SELECT label FROM sub_rows WHERE id = ?').get(subRowId);
    if (!subRow) return null;
    db.prepare('UPDATE sub_rows SET label = $label WHERE id = $id').run({ $label: newName, $id: subRowId });
    recordAudit({ subRowId, oldStatus: subRow.label, newStatus: newName, actor });
    return newName;
  }

  // Hard delete -- same reasoning as tc-elite-rollout's own deleteClient():
  // for removing a mistaken/test row, not recording a real one's removal.
  // Purges stage_status rows (a row with any compound-column stages would
  // otherwise leave orphaned stage_status rows behind referencing a
  // now-gone row_id) AND, for a compound row, every one of its own
  // sub_rows + their sub_row_status + audit entries (same orphan
  // reasoning, one level down).
  function deleteRow(rowId) {
    db.exec('BEGIN');
    try {
      const subRowIds = db.prepare('SELECT id FROM sub_rows WHERE parent_row_id = ?').all(rowId).map((r) => r.id);
      for (const subRowId of subRowIds) {
        db.prepare('DELETE FROM audit_log WHERE sub_row_id = ?').run(subRowId);
        db.prepare('DELETE FROM sub_row_status WHERE sub_row_id = ?').run(subRowId);
      }
      db.prepare('DELETE FROM sub_rows WHERE parent_row_id = ?').run(rowId);
      db.prepare('DELETE FROM audit_log WHERE row_id = ?').run(rowId);
      db.prepare('DELETE FROM stage_status WHERE row_id = ?').run(rowId);
      db.prepare('DELETE FROM cell_status WHERE row_id = ?').run(rowId);
      db.prepare('DELETE FROM rows WHERE id = ?').run(rowId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // The column-level mirror of deleteRow() above -- by request ("Delete
  // Column" capability, gated separately via TRACKER_DELETE_ROW_COLUMN,
  // see rollout-tracker-permissions.js). Purges every stage of this
  // column (for a compound column) + their own stage_status + audit
  // entries first (same orphan reasoning deleteRow applies to sub_rows,
  // one level down), then this column's own cell_status/audit entries,
  // then the column itself. Audit rows for a stage can carry only
  // stage_id with no column_id (see seedOneStageStatus's own recordAudit
  // call) -- deleted via the stage_id loop below, not caught by the
  // `WHERE column_id = ?` delete that follows.
  function deleteColumn(columnId) {
    db.exec('BEGIN');
    try {
      const stageIds = db.prepare('SELECT id FROM stages WHERE column_id = ?').all(columnId).map((s) => s.id);
      for (const stageId of stageIds) {
        db.prepare('DELETE FROM audit_log WHERE stage_id = ?').run(stageId);
        db.prepare('DELETE FROM stage_status WHERE stage_id = ?').run(stageId);
      }
      db.prepare('DELETE FROM stages WHERE column_id = ?').run(columnId);
      db.prepare('DELETE FROM audit_log WHERE column_id = ?').run(columnId);
      db.prepare('DELETE FROM cell_status WHERE column_id = ?').run(columnId);
      db.prepare('DELETE FROM columns WHERE id = ?').run(columnId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // The sub-sheet mirror of deleteColumn() above, scoped one level down --
  // deletes one STAGE from a compound column's own detail sheet (by
  // request, same TRACKER_DELETE_ROW_COLUMN gate everywhere a delete
  // button appears, see rollout-tracker-server.js/
  // rollout-tracker-permissions.js -- previously a stage could only ever
  // be added, never removed). Purges its own stage_status + audit entries
  // first (same orphan reasoning deleteColumn already applies to a
  // column's own stages), then recomputes every row's rollup for the
  // parent column if it was a status-type stage -- a text-type stage never
  // fed a rollup, so removing one can never change one, same exemption
  // tc-elite-rollout's own deleteStage() documents.
  function deleteStage(stageId, actor) {
    const stage = db.prepare('SELECT * FROM stages WHERE id = ?').get(stageId);
    if (!stage) return;
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM audit_log WHERE stage_id = ?').run(stageId);
      db.prepare('DELETE FROM stage_status WHERE stage_id = ?').run(stageId);
      db.prepare('DELETE FROM stages WHERE id = ?').run(stageId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    if (stage.type === 'status') {
      const rows = db.prepare('SELECT id FROM rows').all();
      for (const r of rows) recomputeRollup(r.id, stage.column_id, actor);
    }
  }

  // The sub-sheet mirror of deleteRow() above, scoped one level down --
  // deletes one SUB-ROW from a compound row's own detail sheet. Purges its
  // own sub_row_status + sub_row_column_value + audit entries first (same
  // orphan reasoning), then recomputes the parent row's rollup for every
  // status-type-simple column (the full set a sub-row can carry a value
  // in -- same set getRowDetail() itself reads).
  function deleteSubRow(subRowId, actor) {
    const subRow = db.prepare('SELECT * FROM sub_rows WHERE id = ?').get(subRowId);
    if (!subRow) return;
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM audit_log WHERE sub_row_id = ?').run(subRowId);
      db.prepare('DELETE FROM sub_row_status WHERE sub_row_id = ?').run(subRowId);
      db.prepare('DELETE FROM sub_row_column_value WHERE sub_row_id = ?').run(subRowId);
      db.prepare('DELETE FROM sub_rows WHERE id = ?').run(subRowId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    const columns = db.prepare(`SELECT id FROM columns WHERE kind = 'simple' AND cell_type = 'status'`).all();
    for (const c of columns) recomputeRowRollup(subRow.parent_row_id, c.id, actor);
  }

  // The text-only mirror of deleteSubRow() above -- deletes one
  // SUB-ROW-COLUMN (a compound row's own extra text field, see
  // addSubRowColumn's own comment). No rollup to recompute afterward -- a
  // sub_row_column never feeds one, same as a text-type stage.
  function deleteSubRowColumn(subRowColumnId) {
    const subRowColumn = db.prepare('SELECT id FROM sub_row_columns WHERE id = ?').get(subRowColumnId);
    if (!subRowColumn) return;
    db.exec('BEGIN');
    try {
      db.prepare('DELETE FROM audit_log WHERE sub_row_column_id = ?').run(subRowColumnId);
      db.prepare('DELETE FROM sub_row_column_value WHERE sub_row_column_id = ?').run(subRowColumnId);
      db.prepare('DELETE FROM sub_row_columns WHERE id = ?').run(subRowColumnId);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }

  // Per-row "last action" -- by request ("add a column... show the User
  // first name and a date of the last action performed on any column for
  // that row. Do not include initial creation. Leave those untouched
  // entries blank"), later extended by request ("Subrow edits should count
  // too") to also cover a compound row's own sub-row detail sheet. Covers
  // FOUR cell shapes: a direct column cell and a compound-column stage
  // cell (both carry row_id directly), plus a sub-row's status cell and a
  // sub-row's own sub_row_column text cell (both carry sub_row_id instead
  // of row_id -- attributed back to the parent row via sub_rows.
  // parent_row_id, in the LEFT JOIN below). Deliberately NOT a plain
  // row-level event with no cell at all -- a row/sub-row RENAME (row_id or
  // sub_row_id alone, no column_id/stage_id/sub_row_column_id), or a
  // sub-row/sub_row_column being CREATED (row_id + sub_row_id, or
  // row_id + sub_row_column_id, with no column_id/stage_id of its own) --
  // same "a label changing isn't a column value changing" reasoning a
  // plain row rename was already excluded under before sub-rows were in
  // scope at all.
  //
  // "Initial creation" is excluded per CELL, not via a single flag --
  // there's no entity_type marker to key off (unlike tc-elite-rollout's own
  // audit_log), and a text-type column/stage/sub_row_column's own
  // `old_status` is always null on every edit (the value lives in
  // `reason`), so an `old_status IS NULL` check can't tell a text cell's
  // creation from a later real edit. The reliable, type-agnostic rule:
  // every cell (one row_id + column_id, one row_id + stage_id, one
  // sub_row_id + column_id, or one sub_row_id + sub_row_column_id pair)
  // gets exactly one audit_log row at creation time, always written before
  // any real edit can reach it (see seedOneStageStatus/seedOneSubRowStatus/
  // seedOneSubRowColumnValue/seedNewRow/seedNewColumn above) -- so the
  // chronologically-FIRST audit_log row for a given cell is always that
  // seed event. The CASE expression below builds one text key per cell
  // shape (prefixed so a column id and a stage id, or a direct row_id and
  // a sub_row_id, can never collide with each other); ROW_NUMBER()
  // partitioned on that key (ordered by changed_at, id as a tiebreaker for
  // same-millisecond seed rows written in one transaction) finds the seed
  // row. Dropping seq=1 per cell, then taking the most recent survivor per
  // ATTRIBUTED row (a sub-row's edits roll up to its own parent_row_id),
  // is "last action excluding creation" -- a row with nothing left after
  // that drop (never genuinely touched since creation, on its own cells OR
  // any of its sub-rows' cells) correctly has no entry at all, which
  // callers read as blank.
  function getLastActionPerRow() {
    // Text-field changes never count as a "Last Action" (by request, Dec
    // 2026) -- only a STATUS change should move a row to the top/bottom
    // of a "most recently touched" sort. A cell is text (and excluded)
    // when: a plain column cell whose own column.cell_type = 'text', OR
    // ANY simple column cell on a text ROW (row.is_text_row overrides
    // every simple column's cell to free text for that row, regardless
    // of the column's own cell_type -- see seedNewRow's own isTextRow
    // comment above), OR a compound column's stage whose stage.type =
    // 'text'. A sub-row's OWN column cell ('subcol') is always status --
    // seedOneSubRowStatus only ever seeds status-type-simple columns, so
    // it needs no filter. A sub-row's free-text sub_row_column
    // ('subtext') is always text, so it's dropped from the CTE entirely
    // rather than filtered -- there's no status-type case to keep.
    const sql = `
      WITH cell_audit AS (
        SELECT
          COALESCE(a.row_id, sr.parent_row_id) AS attributed_row_id,
          a.changed_at,
          a.changed_by_name,
          a.id,
          ROW_NUMBER() OVER (
            PARTITION BY
              CASE
                WHEN a.row_id IS NOT NULL AND a.column_id IS NOT NULL THEN 'col:' || a.row_id || ':' || a.column_id
                WHEN a.row_id IS NOT NULL AND a.stage_id IS NOT NULL THEN 'stage:' || a.row_id || ':' || a.stage_id
                WHEN a.sub_row_id IS NOT NULL AND a.column_id IS NOT NULL THEN 'subcol:' || a.sub_row_id || ':' || a.column_id
              END
            ORDER BY a.changed_at ASC, a.id ASC
          ) AS seq
        FROM audit_log a
        LEFT JOIN sub_rows sr ON sr.id = a.sub_row_id
        LEFT JOIN rows r ON r.id = a.row_id
        LEFT JOIN columns c ON c.id = a.column_id
        LEFT JOIN stages st ON st.id = a.stage_id
        WHERE
          (a.row_id IS NOT NULL AND a.column_id IS NOT NULL AND c.cell_type = 'status' AND COALESCE(r.is_text_row, 0) = 0)
          OR (a.row_id IS NOT NULL AND a.stage_id IS NOT NULL AND st.type = 'status')
          OR (a.sub_row_id IS NOT NULL AND a.column_id IS NOT NULL)
      ),
      non_creation AS (
        SELECT
          attributed_row_id,
          changed_at,
          changed_by_name,
          ROW_NUMBER() OVER (PARTITION BY attributed_row_id ORDER BY changed_at DESC, id DESC) AS rn
        FROM cell_audit
        WHERE seq > 1
      )
      SELECT attributed_row_id AS row_id, changed_at, changed_by_name FROM non_creation WHERE rn = 1
    `;
    const map = new Map();
    for (const r of db.prepare(sql).all()) {
      map.set(r.row_id, { changedAt: r.changed_at, changedByName: r.changed_by_name });
    }
    return map;
  }

  // The master grid -- every row x every column's current status, shaped
  // the same way tc-elite-rollout/server.js's own GET / already shapes
  // its response (columns[] carrying `kind`/`cellType`, rows[] now also
  // carrying `kind` -- a compound row's cell in a status-type simple
  // column is just its current rollup, same shape as a plain simple row's
  // directly-set cell). `sortAlphabetically` (by request, Nov 2026 --
  // the "Sort alphabetically" toggle) picks the row ORDER BY here, not a
  // re-sort downstream -- same place `columns` is already ordered by its
  // own sort_order. Ticked (the default, matching this function's
  // original always-alphabetical behaviour): text rows grouped at top
  // (`is_text_row DESC` puts 1s first), alphabetical within each group.
  // Unticked: manual order (`sort_order`), text rows wherever they've
  // been dragged -- no forced grouping in manual mode.
  function getGrid({ sortAlphabetically = true } = {}) {
    const columns = db.prepare('SELECT * FROM columns ORDER BY sort_order, id').all();
    const rowOrderSql = sortAlphabetically ? 'is_text_row DESC, name COLLATE NOCASE' : 'sort_order, id';
    const rowRows = db.prepare(`SELECT * FROM rows ORDER BY ${rowOrderSql}`).all();
    const cellRows = db.prepare('SELECT * FROM cell_status').all();
    const cellsByRow = new Map();
    for (const cell of cellRows) {
      if (!cellsByRow.has(cell.row_id)) cellsByRow.set(cell.row_id, {});
      cellsByRow.get(cell.row_id)[cell.column_id] = { status: cell.status, reason: cell.reason };
    }
    const lastActionByRow = getLastActionPerRow();
    const rows = rowRows.map((r) => ({
      id: r.id,
      name: r.name,
      kind: r.kind,
      isTextRow: !!r.is_text_row,
      cells: cellsByRow.get(r.id) || {},
      lastAction: lastActionByRow.get(r.id) || null,
    }));
    return { columns: columns.map((c) => ({ id: c.id, key: c.key, label: c.label, kind: c.kind, cellType: c.cell_type })), rows, totalRows: rows.length };
  }

  // One compound column's own detail grid -- every row x every stage of
  // that one column, unfiltered (rollout-tracker-server.js's own GET
  // .../columns/:columnId/detail applies the same "what's waiting to be
  // done" default filter the master grid uses, scoped to this column's
  // own status-type stages). Returns null if the column doesn't exist or
  // isn't compound (caller returns 404/400).
  function getColumnDetail(columnId) {
    const column = db.prepare('SELECT * FROM columns WHERE id = ?').get(columnId);
    if (!column || column.kind !== 'compound') return null;
    const stages = db.prepare('SELECT * FROM stages WHERE column_id = ? ORDER BY sort_order, id').all(columnId);
    const rowRows = db.prepare('SELECT id, name FROM rows ORDER BY name COLLATE NOCASE').all();
    const stageStatusRows = db.prepare(`SELECT ss.* FROM stage_status ss JOIN stages s ON s.id = ss.stage_id WHERE s.column_id = ?`).all(columnId);

    const cellsByRow = new Map();
    for (const row of stageStatusRows) {
      if (!cellsByRow.has(row.row_id)) cellsByRow.set(row.row_id, {});
      cellsByRow.get(row.row_id)[row.stage_id] = { status: row.status, reason: row.reason };
    }
    const rows = rowRows.map((r) => ({ id: r.id, name: r.name, cells: cellsByRow.get(r.id) || {} }));

    return {
      column: { id: column.id, key: column.key, label: column.label },
      stages: stages.map((s) => ({ id: s.id, key: s.key, label: s.label, type: s.type })),
      rows,
      totalRows: rows.length,
    };
  }

  // The row-level mirror of getColumnDetail above -- one compound row's
  // own detail grid: every sub-row x every STATUS-TYPE SIMPLE column
  // (text and compound columns are out of scope here -- see sub_rows'
  // own schema comment), unfiltered (rollout-tracker-server.js's own GET
  // .../rows/:rowId/detail applies the same default filter, scoped to
  // this row's own sub-rows). Returns null if the row doesn't exist or
  // isn't compound (caller returns 404/400).
  function getRowDetail(rowId) {
    const row = db.prepare('SELECT * FROM rows WHERE id = ?').get(rowId);
    if (!row || row.kind !== 'compound') return null;
    const columns = db.prepare(`SELECT * FROM columns WHERE kind = 'simple' AND cell_type = 'status' ORDER BY sort_order, id`).all();
    const subRowRows = db.prepare('SELECT * FROM sub_rows WHERE parent_row_id = ? ORDER BY sort_order, id').all(rowId);
    const subRowStatusRows = db.prepare(`SELECT srs.* FROM sub_row_status srs JOIN sub_rows sr ON sr.id = srs.sub_row_id WHERE sr.parent_row_id = ?`).all(rowId);
    // This row's own sub_row_columns (text-only, see their schema
    // comment) -- never filtered/hidden (purely informational, same rule
    // every other text field on this dashboard follows), and kept in a
    // SEPARATE textCells map per sub-row rather than merged into `cells`
    // -- sub_row_columns.id and columns.id are independent sequences and
    // can collide numerically, so mixing them into one keyed-by-id map
    // would risk one silently overwriting the other.
    const subRowColumns = db.prepare('SELECT * FROM sub_row_columns WHERE parent_row_id = ? ORDER BY sort_order, id').all(rowId);
    const subRowColumnValueRows = db
      .prepare(`SELECT v.* FROM sub_row_column_value v JOIN sub_rows sr ON sr.id = v.sub_row_id WHERE sr.parent_row_id = ?`)
      .all(rowId);

    const cellsBySubRow = new Map();
    for (const r of subRowStatusRows) {
      if (!cellsBySubRow.has(r.sub_row_id)) cellsBySubRow.set(r.sub_row_id, {});
      cellsBySubRow.get(r.sub_row_id)[r.column_id] = { status: r.status, reason: r.reason };
    }
    const textCellsBySubRow = new Map();
    for (const r of subRowColumnValueRows) {
      if (!textCellsBySubRow.has(r.sub_row_id)) textCellsBySubRow.set(r.sub_row_id, {});
      textCellsBySubRow.get(r.sub_row_id)[r.sub_row_column_id] = { value: r.value };
    }
    const subRows = subRowRows.map((sr) => ({
      id: sr.id,
      key: sr.key,
      label: sr.label,
      cells: cellsBySubRow.get(sr.id) || {},
      textCells: textCellsBySubRow.get(sr.id) || {},
    }));

    return {
      row: { id: row.id, name: row.name },
      columns: columns.map((c) => ({ id: c.id, key: c.key, label: c.label })),
      subRowColumns: subRowColumns.map((c) => ({ id: c.id, key: c.key, label: c.label })),
      subRows,
      totalSubRows: subRows.length,
    };
  }

  // Last 200 audit rows for one cell, most recent first -- mirrors
  // tc-elite-rollout's own GET /cells/:clientId/:columnId/history.
  function getCellHistory(rowId, columnId) {
    return db.prepare('SELECT * FROM audit_log WHERE row_id = ? AND column_id = ? ORDER BY changed_at DESC LIMIT 200').all(rowId, columnId);
  }

  // Same, for one stage of a compound column's detail sheet.
  function getStageHistory(rowId, stageId) {
    return db.prepare('SELECT * FROM audit_log WHERE row_id = ? AND stage_id = ? ORDER BY changed_at DESC LIMIT 200').all(rowId, stageId);
  }

  // Same, for one sub-row/column cell of a compound row's detail sheet.
  function getSubRowHistory(subRowId, columnId) {
    return db.prepare('SELECT * FROM audit_log WHERE sub_row_id = ? AND column_id = ? ORDER BY changed_at DESC LIMIT 200').all(subRowId, columnId);
  }

  // Same, for one sub-row's value in one of its row's own sub_row_columns.
  function getSubRowColumnHistory(subRowId, subRowColumnId) {
    return db
      .prepare('SELECT * FROM audit_log WHERE sub_row_id = ? AND sub_row_column_id = ? ORDER BY changed_at DESC LIMIT 200')
      .all(subRowId, subRowColumnId);
  }

  return {
    db,
    nowIso,
    recordAudit,
    computeRollupStatus,
    recomputeRollup,
    recomputeRowRollup,
    getSetting,
    setSetting,
    seedNewRow,
    seedNewColumn,
    seedNewStage,
    seedNewSubRow,
    addRow,
    addColumn,
    addStage,
    addSubRow,
    addSubRowColumn,
    reorderColumns,
    reorderRows,
    reorderStages,
    setCell,
    setStage,
    setSubRowCell,
    setSubRowColumnValue,
    bulkSetRow,
    bulkSetColumn,
    bulkSetStages,
    bulkSetStageColumn,
    bulkSetSubRow,
    bulkSetColumnAcrossSubRows,
    renameRow,
    renameColumn,
    renameSubRow,
    deleteRow,
    deleteColumn,
    deleteStage,
    deleteSubRow,
    deleteSubRowColumn,
    getGrid,
    getColumnDetail,
    getRowDetail,
    getCellHistory,
    getStageHistory,
    getSubRowHistory,
    getSubRowColumnHistory,
  };
}

module.exports = { createRolloutTrackerDb };
