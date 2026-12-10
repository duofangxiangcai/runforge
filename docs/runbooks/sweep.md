# Sweep runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## read-budget

**Meaning.** A Run used its daily external read budget.

**Check.** `sweep_read_usage` for the Run.

**Act.** Raise the budget or find the loop that re-reads.
