# Quota Exhausted runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## Quota exhausted

**Meaning.** A model provider answered 402 or the account spend ceiling for the day was reached (`core/gateway:spend-ceiling`).

**Check.** `v_spend_today`; provider balance.

**Act.** Top up the provider or raise the ceiling in `spend_ceiling` (Admin). Calls resume at the next day boundary or after the change.

## warning

**Meaning.** Spend has reached 80 % of the daily account ceiling (sent once a day).

**Check.** `v_spend_today`; `v_run_cost` for the biggest Runs.

**Act.** Decide whether to raise the ceiling; look for a looping Run.
