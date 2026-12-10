# Outbox runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## Outbox stuck

**Meaning.** The oldest pending outbox row is older than 30 min.

**Check.** `wb_outbox_oldest_pending_age_seconds`; `effect_execution` rows by state; breaker alerts.

**Act.** Clear the cause of the stuck row (usually an outage alert). A held effect can be redone from the Run page by an operator.

## after-end

**Meaning.** An effect of an already ended Run reached its retry Limit and failed (`core/engine:effect-failed-after-end`).

**Check.** Evidence holds `runId`, `outboxId`, `failureReason`.

**Act.** Check the external system by hand and finish or undo the action there; the Run record stays unchanged.
