const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { validateBatch, parseAmount, parseDate } = require('../src/validate');

// Same reference data as db/02_seed.sql
const employees = [
  { employee_id: 'E1001', country: 'GB', status: 'active', annual_salary: 52000 },
  { employee_id: 'E1002', country: 'GB', status: 'active', annual_salary: 61000 },
  { employee_id: 'E1003', country: 'DE', status: 'active', annual_salary: 68000 },
  { employee_id: 'E1004', country: 'DE', status: 'active', annual_salary: 55000 },
  { employee_id: 'E1005', country: 'PT', status: 'active', annual_salary: 38000 },
  { employee_id: 'E1006', country: 'PT', status: 'terminated', annual_salary: 41000 },
  { employee_id: 'E1007', country: 'BR', status: 'active', annual_salary: 120000 },
  { employee_id: 'E1008', country: 'GE', status: 'active', annual_salary: 30000 },
  { employee_id: 'E1009', country: 'GB', status: 'active', annual_salary: 47000 },
];
const rules = [
  { country: 'GB', version: 1, effective_from: '2025-01-01', currency: 'GBP', cutoff_day: 15, receipt_required_over: 25, salary_change_approval_pct: 15 },
  { country: 'DE', version: 1, effective_from: '2025-01-01', currency: 'EUR', cutoff_day: 15, receipt_required_over: 50, salary_change_approval_pct: 10 },
  { country: 'DE', version: 2, effective_from: '2026-12-01', currency: 'EUR', cutoff_day: 12, receipt_required_over: 50, salary_change_approval_pct: 10 },
  { country: 'PT', version: 1, effective_from: '2025-01-01', currency: 'EUR', cutoff_day: 20, receipt_required_over: 30, salary_change_approval_pct: 15 },
  { country: 'BR', version: 1, effective_from: '2025-01-01', currency: 'BRL', cutoff_day: 10, receipt_required_over: 100, salary_change_approval_pct: 15 },
  { country: 'GE', version: 1, effective_from: '2025-01-01', currency: 'GEL', cutoff_day: 25, receipt_required_over: 50, salary_change_approval_pct: 20 },
];

function readCsv(file) {
  const rows = [];
  let row = [], field = '', quoted = false;
  const text = fs.readFileSync(file, 'utf8');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (c !== '\r') field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  const [header, ...data] = rows;
  return data.map(r => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ''])));
}

const requests = readCsv(path.join(__dirname, '..', 'data', 'payroll_changes.csv'));
const results = validateBatch(requests, employees, rules);
const byId = Object.fromEntries(results.map(r => [r.request_id, r]));

test('every input row comes out the other end', () => {
  assert.strictEqual(results.length, requests.length);
  assert.strictEqual(new Set(results.map(r => r.request_id)).size, requests.length);
});

test('expected outcome for each sample request', () => {
  const expected = {
    'REQ-001': ['ready'],
    'REQ-002': ['ready'],
    'REQ-003': ['ready'],
    'REQ-004': ['needs_approval', 'salary_change_34pct_needs_approval'],
    'REQ-005': ['needs_review', 'missing_receipt'],
    'REQ-006': ['needs_review', 'unknown_employee'],
    'REQ-007': ['needs_review', 'employee_not_active'],
    'REQ-008': ['needs_review', 'country_mismatch'],
    'REQ-009': ['needs_review', 'currency_mismatch'],
    'REQ-010': ['needs_review', 'ambiguous_date_format'],
    'REQ-011': ['needs_review', 'received_after_cutoff'],
    'REQ-012': ['needs_review', 'duplicate_of_REQ-001'],
    'REQ-013': ['needs_review', 'missing_effective_date'],
    'REQ-014': ['needs_review', 'non_positive_amount'],
    'REQ-015': ['ready'],
    'REQ-016': ['needs_review', 'retro_change_over_60_days'],
    'REQ-017': ['ready'],
    'REQ-018': ['needs_review', 'ambiguous_amount_format'],
    'REQ-019': ['ready'],
    'REQ-020': ['ready'],
  };
  for (const [id, [outcome, ...reasons]] of Object.entries(expected)) {
    assert.strictEqual(byId[id].outcome, outcome, `${id} outcome (reasons: ${byId[id].reasons})`);
    assert.deepStrictEqual(byId[id].reasons, reasons, `${id} reasons`);
  }
});

test('DE cut-off uses the rule version in force for the period', () => {
  assert.strictEqual(byId['REQ-011'].rules_version, 'DE-v2');
  const novRun = validateBatch([{ ...requests[10], received_at: '2026-11-14T10:00:00Z', payroll_period: '2026-11', effective_date: '2026-11-01' }], employees, rules);
  assert.strictEqual(novRun[0].rules_version, 'DE-v1');
  assert.strictEqual(novRun[0].outcome, 'ready');
});

test('messy input gets normalized, not rejected', () => {
  const r = byId['REQ-019'];
  assert.strictEqual(r.employee_id, 'E1009');
  assert.strictEqual(r.change_type, 'bonus');
  assert.strictEqual(r.currency, 'GBP');
});

test('amounts are only accepted when there is no guessing involved', () => {
  assert.deepStrictEqual(parseAmount('1,500.00'), { ok: true, value: 1500 });
  assert.deepStrictEqual(parseAmount('R$ 2500'), { ok: true, value: 2500 });
  assert.deepStrictEqual(parseAmount('€85.50'), { ok: true, value: 85.5 });
  assert.strictEqual(parseAmount('85,50').ok, false);
  assert.strictEqual(parseAmount('1.500,00').ok, false);
  assert.strictEqual(parseAmount('').reason, 'missing_amount');
});

test('dates are only accepted in ISO format', () => {
  assert.strictEqual(parseDate('2026-12-01').ok, true);
  assert.strictEqual(parseDate('05/12/2026').reason, 'ambiguous_date_format');
  assert.strictEqual(parseDate('2026-02-30').reason, 'invalid_date');
});

test('every rule result is recorded for the audit trail', () => {
  for (const r of results) assert.ok(r.checks.length >= 5, `${r.request_id} has ${r.checks.length} checks`);
});
