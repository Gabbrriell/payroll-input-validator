// Deterministic validation for payroll change requests.
// Pure function: same inputs always give the same outputs. No AI, no network.
// This file is unit tested on its own and also inlined into the n8n Code node
// by scripts/build-workflow.js, so the tested logic and the running logic are the same code.

const MONEY_TYPES = ['salary_change', 'bonus', 'expense_reimbursement', 'allowance'];
const KNOWN_TYPES = [...MONEY_TYPES, 'unpaid_leave'];
const RETRO_LIMIT_DAYS = 60;

function clean(v) {
  return v === undefined || v === null ? '' : String(v).trim();
}

// Only accept amounts we can read without guessing.
// "1,200.50" and "€300" are fine. "85,50" could be 85.50 or 8550 depending on locale, so it goes to review.
function parseAmount(raw) {
  const s = clean(raw).replace(/[€£$]|R\$|GEL|EUR|GBP|BRL|USD/gi, '').replace(/\s/g, '');
  if (s === '') return { ok: false, reason: 'missing_amount' };
  if (/^-?\d+(\.\d+)?$/.test(s)) return { ok: true, value: Number(s) };
  if (/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) return { ok: true, value: Number(s.replace(/,/g, '')) };
  return { ok: false, reason: 'ambiguous_amount_format' };
}

// Only ISO dates (YYYY-MM-DD). "05/06/2026" is 5 June in the UK and May 6 in the US,
// and guessing wrong means paying the wrong month, so it goes to review instead.
function parseDate(raw) {
  const s = clean(raw);
  if (s === '') return { ok: false, reason: 'missing_effective_date' };
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return { ok: false, reason: 'ambiguous_date_format' };
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCMonth() !== +m[2] - 1) return { ok: false, reason: 'invalid_date' };
  return { ok: true, value: s, date: d };
}

function periodStart(period) {
  const m = /^(\d{4})-(\d{2})$/.exec(clean(period));
  return m ? new Date(Date.UTC(+m[1], +m[2] - 1, 1)) : null;
}

// Rules are versioned with effective dates. Use the latest version that was in force
// at the start of the payroll period, not whatever is newest today.
function pickRules(rules, country, start) {
  return rules
    .filter(r => r.country === country && new Date(r.effective_from) <= start)
    .sort((a, b) => new Date(b.effective_from) - new Date(a.effective_from))[0] || null;
}

function validateBatch(requests, employees, rules) {
  const empById = new Map(employees.map(e => [clean(e.employee_id), e]));
  const seen = new Map();

  return requests.map((req, index) => {
    const review = [];   // blocking issues: a human has to look before this reaches payroll
    const approval = []; // valid but needs sign-off
    const checks = [];   // every rule that ran, for the audit trail

    const check = (rule, passed, reason, bucket = review) => {
      checks.push({ rule, passed });
      if (!passed) bucket.push(reason);
      return passed;
    };

    const r = {
      request_id: clean(req.request_id) || `row_${index + 1}`,
      source: clean(req.source),
      received_at: clean(req.received_at),
      employee_id: clean(req.employee_id).toUpperCase(),
      country: clean(req.country).toUpperCase(),
      change_type: clean(req.change_type).toLowerCase().replace(/\s+/g, '_'),
      raw_amount: clean(req.amount),
      currency: clean(req.currency).toUpperCase(),
      raw_effective_date: clean(req.effective_date),
      payroll_period: clean(req.payroll_period),
      receipt_ref: clean(req.receipt_ref),
    };

    // R01 required fields
    check('R01_required_fields', r.employee_id && r.change_type && r.payroll_period, 'missing_required_field');
    check('R01_known_change_type', KNOWN_TYPES.includes(r.change_type), 'unknown_change_type');

    // R02 employee exists and is active
    const emp = empById.get(r.employee_id);
    if (check('R02_employee_exists', !!emp, 'unknown_employee')) {
      check('R02_employee_active', emp.status === 'active', 'employee_not_active');
      // R03 country on the request matches the employment record
      check('R03_country_matches', emp.country === r.country, 'country_mismatch');
    }

    // R04 versioned country rules for this payroll period
    const start = periodStart(r.payroll_period);
    check('R04_valid_period', !!start, 'invalid_payroll_period');
    const rule = start ? pickRules(rules, r.country, start) : null;
    if (start) check('R04_country_rules_found', !!rule, 'no_rules_for_country');

    // R05 effective date
    const date = parseDate(r.raw_effective_date);
    check('R05_effective_date', date.ok, date.reason);
    if (date.ok && start) {
      const daysBack = (start - date.date) / 86400000;
      check('R05_retro_limit', daysBack <= RETRO_LIMIT_DAYS, 'retro_change_over_60_days');
    }

    // R06 amount
    const amount = parseAmount(r.raw_amount);
    if (check('R06_amount_readable', amount.ok, amount.reason)) {
      check('R06_amount_positive', amount.value > 0, 'non_positive_amount');
    }

    if (rule) {
      // R07 currency matches the country's payroll currency (money changes only)
      if (MONEY_TYPES.includes(r.change_type)) {
        check('R07_currency_matches', r.currency === rule.currency, 'currency_mismatch');
      }

      // R08 submission cut-off for this period, using the rule version in force
      const cutoff = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), Number(rule.cutoff_day), 23, 59, 59));
      const received = new Date(r.received_at);
      if (check('R08_received_at_valid', !isNaN(received), 'invalid_received_at')) {
        check('R08_before_cutoff', received <= cutoff, 'received_after_cutoff');
      }

      // R09 receipts for expenses above the country threshold
      if (r.change_type === 'expense_reimbursement' && amount.ok) {
        const needsReceipt = amount.value > Number(rule.receipt_required_over);
        check('R09_receipt_present', !needsReceipt || r.receipt_ref !== '', 'missing_receipt');
      }

      // R10 big salary changes need approval (valid, just not automatic)
      if (r.change_type === 'salary_change' && amount.ok && emp) {
        const pct = Math.abs(amount.value - Number(emp.annual_salary)) / Number(emp.annual_salary) * 100;
        check('R10_salary_change_within_limit', pct <= Number(rule.salary_change_approval_pct),
          `salary_change_${Math.round(pct)}pct_needs_approval`, approval);
      }
    }

    // R11 duplicates inside the same batch: the first one is kept, later copies are flagged, never dropped
    const key = [r.employee_id, r.change_type, amount.ok ? amount.value : r.raw_amount, r.payroll_period].join('|');
    check('R11_not_duplicate', !seen.has(key), `duplicate_of_${seen.get(key)}`);
    if (!seen.has(key)) seen.set(key, r.request_id);

    const outcome = review.length ? 'needs_review' : approval.length ? 'needs_approval' : 'ready';

    return {
      ...r,
      amount: amount.ok ? amount.value : null,
      effective_date: date.ok ? date.value : null,
      rules_version: rule ? `${rule.country}-v${rule.version}` : null,
      outcome,
      reasons: [...review, ...approval],
      checks,
    };
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { validateBatch, parseAmount, parseDate, pickRules };
}
