INSERT INTO employees (employee_id, full_name, country, status, start_date, annual_salary) VALUES
  ('E1001', 'Oliver Bennett', 'GB', 'active',     '2023-03-01',  52000),
  ('E1002', 'Amelia Clarke',  'GB', 'active',     '2024-01-15',  61000),
  ('E1003', 'Lukas Weber',    'DE', 'active',     '2022-09-01',  68000),
  ('E1004', 'Hannah Schmidt', 'DE', 'active',     '2025-02-01',  55000),
  ('E1005', 'Joao Silva',     'PT', 'active',     '2023-06-01',  38000),
  ('E1006', 'Ines Costa',     'PT', 'terminated', '2021-04-01',  41000),
  ('E1007', 'Rafael Souza',   'BR', 'active',     '2024-05-01', 120000),
  ('E1008', 'Nino Beridze',   'GE', 'active',     '2025-07-01',  30000),
  ('E1009', 'Sophie Turner',  'GB', 'active',     '2022-11-01',  47000);

-- Made-up demo values, not real statutory rules.
INSERT INTO country_rules (country, version, effective_from, currency, cutoff_day, receipt_required_over, salary_change_approval_pct, changed_by, change_note) VALUES
  ('GB', 1, '2025-01-01', 'GBP', 15,  25, 15, 'payroll_ops', 'initial'),
  ('DE', 1, '2025-01-01', 'EUR', 15,  50, 10, 'payroll_ops', 'initial'),
  ('DE', 2, '2026-12-01', 'EUR', 12,  50, 10, 'payroll_ops', 'provider moved DE cut-off earlier from Dec 2026'),
  ('PT', 1, '2025-01-01', 'EUR', 20,  30, 15, 'payroll_ops', 'initial'),
  ('BR', 1, '2025-01-01', 'BRL', 10, 100, 15, 'payroll_ops', 'initial'),
  ('GE', 1, '2025-01-01', 'GEL', 25,  50, 20, 'payroll_ops', 'initial');
