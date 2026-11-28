# payroll-input-validator

Payroll change requests come in from everywhere: a ticket here, an email there, an export from some payroll platform. Half of them are missing something or written slightly differently. This is an n8n + Postgres workflow that takes a pile of those requests and sorts them into "safe to send to payroll" and "a human needs to look at this", with a reason for every one.

I wanted to build something where getting it right matters more than going fast. If an automation messes up here, someone gets paid the wrong amount, and that's a much worse day than a slow report.

There's no AI in this one, on purpose. Cut-off dates, currencies, receipt limits and approval thresholds are all predictable, and I'd rather have those as rules anyone can read and audit than hand them to a model. I wrote a bit at the bottom about where I think an LLM would actually help.

## How it works

```
CSV of change requests
  -> load employees + versioned country rules from Postgres
  -> run every request through 11 rule checks (src/validate.js)
  -> one atomic write: payroll_ready / exception_queue / audit_log / run_summary
  -> read the counts back from the DB and reconcile against the input
  -> fail loudly if a single row is missing or double-counted
```

Every request ends up in one of three places:

| Outcome | Meaning |
|---|---|
| `ready` | passed every check, goes to `payroll_ready` |
| `needs_approval` | valid, but someone has to sign off (e.g. a big raise) |
| `needs_review` | something's wrong or unclear, a person has to check it |

## What happened with the sample data

`data/payroll_changes.csv` has 20 requests. A few are clean. Most are broken in the ways I'd expect real ones to be.

```
input_rows: 20 | ready: 7 | needs_review: 12 | needs_approval: 1 | status: reconciled
```

| Request | Problem | Outcome |
|---|---|---|
| REQ-004 | promotion is a 34% raise, GB's limit is 15% | needs_approval |
| REQ-005 | £240 expense with no receipt (GB wants one over £25) | needs_review |
| REQ-006 | employee E9999 doesn't exist | needs_review |
| REQ-007 | employee was terminated | needs_review |
| REQ-008 | request says DE, but the employee is employed in GB | needs_review |
| REQ-009 | GB employee, bonus sent in EUR | needs_review |
| REQ-010 | date written as `05/12/2026` (5 Dec or May 12?) | needs_review |
| REQ-011 | sent Dec 14, DE cut-off moved to the 12th in rules v2 | needs_review |
| REQ-012 | same bonus as REQ-001, resent by email | needs_review |
| REQ-013 | no effective date | needs_review |
| REQ-014 | negative amount | needs_review |
| REQ-016 | raise backdated to August, past the 60 day retro limit | needs_review |
| REQ-018 | amount `85,50` (85.50 or 8550?) | needs_review |
| REQ-019 | `e1009 `, `gb`, ` Bonus `, `gbp` | ready (cleaned up and let through) |

## Why I built it this way

If a date or amount can be read two ways, I don't let the workflow pick one. `05/12/2026` is December in the UK and May in the US, and `85,50` depends on where you're from. Those go to review. Same if the currency or country doesn't match the employee's record. Stuff that's just sloppy, like lowercase codes or extra spaces, gets cleaned up and goes through, because rejecting it would only create busywork.

Country rules have versions with start dates instead of being edited in place. Germany has v1 (cut-off on the 15th) and v2 (cut-off on the 12th from December 2026), and the workflow uses whichever version applied to that payroll period. Every row saves which rules version it was checked against, so if someone asks "why was this rejected in March?" you can actually answer.

Nothing gets thrown away. Every request gets an audit log entry with the raw record as it arrived and the result of every check that ran. Duplicates are flagged as `duplicate_of_REQ-001` rather than deleted, so a person decides which one is real.

The whole run goes to Postgres as a single SQL statement. If something breaks halfway, nothing is written, so you never end up with half a payroll batch in the database.

The output tables are append-only. Database triggers block updates and deletes, and the only thing you're allowed to change is marking an exception as `resolved`.

After every run, the last node reads the counts back from the database and checks that they add up: one audit row per input, ready + exceptions = inputs, and no request in both tables. If anything's off, the run fails. In a real setup I'd hook that failure to an n8n Error Workflow that pings Slack.

The rules live in `src/validate.js`, which has unit tests. `npm run build` copies that exact file into the n8n Code node, so the code n8n runs is the same code the tests check, and the two can't drift apart.

## The rules

| Rule | Check |
|---|---|
| R01 | required fields present, known change type |
| R02 | employee exists and is active |
| R03 | country matches the employment record |
| R04 | valid payroll period, rules exist for that country and period |
| R05 | effective date is ISO, real, and not more than 60 days back |
| R06 | amount is readable without guessing, and positive |
| R07 | currency matches the country's payroll currency |
| R08 | received before that country's cut-off (versioned) |
| R09 | receipt attached when the expense is over the country threshold |
| R10 | salary change within the approval limit, otherwise needs approval |
| R11 | not a duplicate of an earlier request in the same batch |

The country values in `db/02_seed.sql` are made up for the demo. They're not real statutory rules.

## Running it

You need Docker.

```bash
docker compose up -d
```

That starts Postgres (schema and seed data load on first start) and n8n, and imports the workflow and DB credential for you.

Open http://localhost:5678, create the local owner account, open **Payroll input validator** and hit **Execute workflow**. Or run it from the terminal:

```bash
docker compose exec n8n n8n execute --id payrollvalidate1
```

To see what came out:

```bash
docker compose exec postgres psql -U payroll -c "select request_id, outcome, reasons from exception_queue order by request_id;"
docker compose exec postgres psql -U payroll -c "select * from run_summary;"
```

And if you want to watch the append-only part work:

```bash
docker compose exec postgres psql -U payroll -c "delete from payroll_ready;"
# ERROR: DELETE on payroll_ready is not allowed: records are append-only
```

One heads up: the workflow is re-imported from `n8n/workflow.json` every time the container starts, so anything you change in the n8n UI gets overwritten on restart. To change the logic, edit `src/validate.js` or `scripts/build-workflow.js` and run `npm run build`.

## Tests

```bash
npm test
```

They check the outcome and reason for all 20 sample requests. They also check that the same German request passes under rules v1 and gets flagged under v2, that messy input gets cleaned up, and that ambiguous amounts and dates are never guessed.

## Where AI would fit

I'd put an LLM before this workflow, not inside it. Its job would be reading the email or receipt and pulling out the employee, amount, currency and date into the format this expects. That output then goes through these same checks, so if the model makes up an amount or misreads a date, R05, R06 or R07 catches it before it reaches payroll. Anything the model wasn't confident about would go straight to `needs_review`.

## Files

```
data/payroll_changes.csv     sample input (20 requests)
db/01_schema.sql             tables, append-only triggers
db/02_seed.sql               employees + versioned country rules
src/validate.js              all the rules (pure function)
test/validate.test.js        unit tests
scripts/build-workflow.js    builds n8n/workflow.json with validate.js inlined
n8n/workflow.json            the n8n workflow (generated)
n8n/credentials.json         local demo Postgres credential
docker-compose.yml           Postgres + n8n
```
