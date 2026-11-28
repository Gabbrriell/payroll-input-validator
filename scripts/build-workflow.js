// Builds n8n/workflow.json and inlines src/validate.js into the Validate Code node,
// so the logic the unit tests check is exactly the logic n8n runs.
// Run: npm run build
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const validateSrc = fs.readFileSync(path.join(root, 'src', 'validate.js'), 'utf8');

const PG = { postgres: { id: 'pgdemo0000000001', name: 'Payroll DB (local demo)' } };
const PG_VERSION = 2.6;

const validateCode = `${validateSrc}
// ---- n8n glue ----
const requests = $('Parse CSV').all().map(i => i.json);
const employees = $('Load employees').all().map(i => i.json);
const rules = $('Load country rules').all().map(i => i.json);
const runId = 'run_' + new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);

return validateBatch(requests, employees, rules).map((r, i) => ({
  json: { run_id: runId, ...r, raw_record: requests[i] },
}));
`;

const buildWriteCode = `// Packs the whole run into ONE SQL statement (data-modifying CTEs), so a run either
// lands completely or not at all. No half-written payroll batches.
const rows = $input.all().map(i => i.json);
const runId = rows[0].run_id;

const audit = rows.map(r => ({
  run_id: r.run_id, request_id: r.request_id, source: r.source, outcome: r.outcome,
  reasons: r.reasons, checks: r.checks, raw_record: r.raw_record,
}));
const ready = rows.filter(r => r.outcome === 'ready').map(r => ({
  run_id: r.run_id, request_id: r.request_id, employee_id: r.employee_id, country: r.country,
  change_type: r.change_type, amount: r.amount, currency: r.currency || null,
  effective_date: r.effective_date, payroll_period: r.payroll_period, rules_version: r.rules_version,
}));
const exceptions = rows.filter(r => r.outcome !== 'ready').map(r => ({
  run_id: r.run_id, request_id: r.request_id, outcome: r.outcome, reasons: r.reasons,
  employee_id: r.employee_id, country: r.country, change_type: r.change_type, raw_amount: r.raw_amount,
  currency: r.currency, raw_effective_date: r.raw_effective_date, payroll_period: r.payroll_period,
  rules_version: r.rules_version,
}));
const summary = {
  run_id: runId,
  input_rows: $('Parse CSV').all().length,
  ready: ready.length,
  needs_review: rows.filter(r => r.outcome === 'needs_review').length,
  needs_approval: rows.filter(r => r.outcome === 'needs_approval').length,
};

if (rows.length !== summary.input_rows) {
  throw new Error(\`Validation returned \${rows.length} rows for \${summary.input_rows} inputs\`);
}

const payload = JSON.stringify({ audit, ready, exceptions, summary });
if (payload.includes('$payload$')) throw new Error('Payload contains the SQL quote tag, refusing to write');

const sql = \`WITH p AS (SELECT $payload$\${payload}$payload$::jsonb AS j),
audit AS (
  INSERT INTO audit_log (run_id, request_id, source, outcome, reasons, checks, raw_record)
  SELECT x.run_id, x.request_id, x.source, x.outcome, ARRAY(SELECT jsonb_array_elements_text(x.reasons)), x.checks, x.raw_record
  FROM p, jsonb_to_recordset(p.j->'audit') AS x(run_id text, request_id text, source text, outcome text, reasons jsonb, checks jsonb, raw_record jsonb)
  RETURNING 1),
ready AS (
  INSERT INTO payroll_ready (run_id, request_id, employee_id, country, change_type, amount, currency, effective_date, payroll_period, rules_version)
  SELECT x.* FROM p, jsonb_to_recordset(p.j->'ready') AS x(run_id text, request_id text, employee_id text, country text, change_type text, amount numeric, currency text, effective_date date, payroll_period text, rules_version text)
  RETURNING 1),
exc AS (
  INSERT INTO exception_queue (run_id, request_id, outcome, reasons, employee_id, country, change_type, raw_amount, currency, raw_effective_date, payroll_period, rules_version)
  SELECT x.run_id, x.request_id, x.outcome, ARRAY(SELECT jsonb_array_elements_text(x.reasons)), x.employee_id, x.country, x.change_type, x.raw_amount, x.currency, x.raw_effective_date, x.payroll_period, x.rules_version
  FROM p, jsonb_to_recordset(p.j->'exceptions') AS x(run_id text, request_id text, outcome text, reasons jsonb, employee_id text, country text, change_type text, raw_amount text, currency text, raw_effective_date text, payroll_period text, rules_version text)
  RETURNING 1),
summ AS (
  INSERT INTO run_summary (run_id, input_rows, ready, needs_review, needs_approval)
  SELECT s.run_id, s.input_rows, s.ready, s.needs_review, s.needs_approval
  FROM p, jsonb_to_record(p.j->'summary') AS s(run_id text, input_rows int, ready int, needs_review int, needs_approval int)
  RETURNING 1)
SELECT (SELECT count(*) FROM audit)::int AS audit_written,
       (SELECT count(*) FROM ready)::int AS ready_written,
       (SELECT count(*) FROM exc)::int   AS exceptions_written,
       (SELECT count(*) FROM summ)::int  AS summary_written\`;

return [{ json: { ...summary, sql } }];
`;

const reconcileCode = `// Re-reads the database and checks nothing was dropped or double-counted.
// If anything is off, the run fails loudly (hook an n8n Error Workflow here for Slack/email alerts).
const expected = $('Build atomic write').first().json;
const db = $input.first().json;
const problems = [];

if (db.audit_rows !== expected.input_rows) problems.push(\`audit_log has \${db.audit_rows} rows, expected \${expected.input_rows}\`);
if (db.ready_rows + db.exception_rows !== expected.input_rows) problems.push(\`ready + exceptions = \${db.ready_rows + db.exception_rows}, expected \${expected.input_rows}\`);
if (db.ready_rows !== expected.ready) problems.push(\`payroll_ready has \${db.ready_rows}, expected \${expected.ready}\`);
if (db.overlap_rows !== 0) problems.push(\`\${db.overlap_rows} requests are in both payroll_ready and exception_queue\`);
if (db.summary_rows !== 1) problems.push('run_summary missing');

if (problems.length) throw new Error('Reconciliation failed for ' + expected.run_id + ': ' + problems.join('; '));

return [{ json: {
  run_id: expected.run_id,
  status: 'reconciled',
  input_rows: expected.input_rows,
  ready: expected.ready,
  needs_review: expected.needs_review,
  needs_approval: expected.needs_approval,
} }];
`;

const pgQuery = (name, query, position, extra = {}) => ({
  parameters: { operation: 'executeQuery', query, options: {} },
  name,
  type: 'n8n-nodes-base.postgres',
  typeVersion: PG_VERSION,
  position,
  credentials: PG,
  ...extra,
});

const code = (name, jsCode, position) => ({
  parameters: { jsCode },
  name,
  type: 'n8n-nodes-base.code',
  typeVersion: 2,
  position,
});

const nodes = [
  { parameters: {}, name: 'Run manually', type: 'n8n-nodes-base.manualTrigger', typeVersion: 1, position: [0, 300] },
  {
    parameters: { fileSelector: '/data/payroll_changes.csv', options: {} },
    name: 'Read CSV file', type: 'n8n-nodes-base.readWriteFile', typeVersion: 1, position: [220, 300],
  },
  { parameters: { options: {} }, name: 'Parse CSV', type: 'n8n-nodes-base.extractFromFile', typeVersion: 1, position: [440, 300] },
  pgQuery('Load employees', 'SELECT employee_id, country, status, annual_salary::float AS annual_salary FROM employees', [660, 300], { executeOnce: true }),
  pgQuery('Load country rules',
    "SELECT country, version, to_char(effective_from, 'YYYY-MM-DD') AS effective_from, currency, cutoff_day, receipt_required_over::float AS receipt_required_over, salary_change_approval_pct::float AS salary_change_approval_pct FROM country_rules",
    [880, 300], { executeOnce: true }),
  code('Validate (rules, no AI)', validateCode, [1100, 300]),
  code('Build atomic write', buildWriteCode, [1320, 300]),
  pgQuery('Write run (one transaction)', '={{ $json.sql }}', [1540, 300]),
  pgQuery('Read back from DB',
    `=SELECT
  (SELECT count(*) FROM audit_log       WHERE run_id = '{{ $('Build atomic write').first().json.run_id }}')::int AS audit_rows,
  (SELECT count(*) FROM payroll_ready   WHERE run_id = '{{ $('Build atomic write').first().json.run_id }}')::int AS ready_rows,
  (SELECT count(*) FROM exception_queue WHERE run_id = '{{ $('Build atomic write').first().json.run_id }}')::int AS exception_rows,
  (SELECT count(*) FROM run_summary     WHERE run_id = '{{ $('Build atomic write').first().json.run_id }}')::int AS summary_rows,
  (SELECT count(*) FROM payroll_ready r JOIN exception_queue e USING (run_id, request_id)
     WHERE r.run_id = '{{ $('Build atomic write').first().json.run_id }}')::int AS overlap_rows`,
    [1760, 300]),
  code('Reconcile', reconcileCode, [1980, 300]),
];

const connections = {};
for (let i = 0; i < nodes.length - 1; i++) {
  connections[nodes[i].name] = { main: [[{ node: nodes[i + 1].name, type: 'main', index: 0 }]] };
}

const workflow = {
  id: 'payrollvalidate1',
  name: 'Payroll input validator',
  active: false,
  nodes,
  connections,
  settings: { executionOrder: 'v1' },
  pinData: {},
  tags: [],
};

fs.mkdirSync(path.join(root, 'n8n'), { recursive: true });
fs.writeFileSync(path.join(root, 'n8n', 'workflow.json'), JSON.stringify(workflow, null, 2) + '\n');
console.log('wrote n8n/workflow.json');
