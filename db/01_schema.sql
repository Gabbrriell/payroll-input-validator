-- Reference data
CREATE TABLE employees (
  employee_id    text PRIMARY KEY,
  full_name      text NOT NULL,
  country        text NOT NULL,
  status         text NOT NULL CHECK (status IN ('active', 'terminated')),
  start_date     date NOT NULL,
  annual_salary  numeric(12,2) NOT NULL
);

-- Country rules are versioned with an effective date instead of being edited in place,
-- so you can always see which rules a past run used.
CREATE TABLE country_rules (
  country                     text NOT NULL,
  version                     int  NOT NULL,
  effective_from              date NOT NULL,
  currency                    text NOT NULL,
  cutoff_day                  int  NOT NULL CHECK (cutoff_day BETWEEN 1 AND 28),
  receipt_required_over       numeric(12,2) NOT NULL,
  salary_change_approval_pct  numeric(5,2)  NOT NULL,
  changed_by                  text NOT NULL,
  change_note                 text,
  PRIMARY KEY (country, version)
);

-- Outputs. Every input row lands in exactly one of payroll_ready / exception_queue,
-- and every input row gets an audit_log entry. run_summary is checked against these after each run.
CREATE TABLE payroll_ready (
  run_id          text NOT NULL,
  request_id      text NOT NULL,
  employee_id     text NOT NULL,
  country         text NOT NULL,
  change_type     text NOT NULL,
  amount          numeric(12,2),
  currency        text,
  effective_date  date NOT NULL,
  payroll_period  text NOT NULL,
  rules_version   text NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, request_id)
);

CREATE TABLE exception_queue (
  run_id              text NOT NULL,
  request_id          text NOT NULL,
  outcome             text NOT NULL CHECK (outcome IN ('needs_review', 'needs_approval')),
  reasons             text[] NOT NULL,
  employee_id         text,
  country             text,
  change_type         text,
  raw_amount          text,
  currency            text,
  raw_effective_date  text,
  payroll_period      text,
  rules_version       text,
  resolved            boolean NOT NULL DEFAULT false,
  created_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, request_id)
);

CREATE TABLE audit_log (
  run_id       text NOT NULL,
  request_id   text NOT NULL,
  source       text,
  outcome      text NOT NULL,
  reasons      text[] NOT NULL,
  checks       jsonb NOT NULL,
  raw_record   jsonb NOT NULL,
  logged_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (run_id, request_id)
);

CREATE TABLE run_summary (
  run_id          text PRIMARY KEY,
  input_rows      int NOT NULL,
  ready           int NOT NULL,
  needs_review    int NOT NULL,
  needs_approval  int NOT NULL,
  finished_at     timestamptz NOT NULL DEFAULT now()
);

-- Records are append-only: nothing in the output tables gets silently changed or deleted.
-- The only allowed edit is marking an exception as resolved.
CREATE FUNCTION block_changes() RETURNS trigger AS $$
BEGIN
  IF TG_TABLE_NAME = 'exception_queue' AND TG_OP = 'UPDATE' THEN
    IF (to_jsonb(NEW) - 'resolved') = (to_jsonb(OLD) - 'resolved') THEN
      RETURN NEW;
    END IF;
  END IF;
  RAISE EXCEPTION '% on % is not allowed: records are append-only', TG_OP, TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER no_edit_ready     BEFORE UPDATE OR DELETE ON payroll_ready   FOR EACH ROW EXECUTE FUNCTION block_changes();
CREATE TRIGGER no_edit_exception BEFORE UPDATE OR DELETE ON exception_queue FOR EACH ROW EXECUTE FUNCTION block_changes();
CREATE TRIGGER no_edit_audit     BEFORE UPDATE OR DELETE ON audit_log       FOR EACH ROW EXECUTE FUNCTION block_changes();
CREATE TRIGGER no_edit_summary   BEFORE UPDATE OR DELETE ON run_summary     FOR EACH ROW EXECUTE FUNCTION block_changes();
