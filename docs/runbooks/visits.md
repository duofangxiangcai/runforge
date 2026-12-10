# Visits runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## dispatch

**Meaning.** A dispatch row was not picked up for more than 5 min.

**Check.** `outbox` rows with consumer `vex` and no `dispatch_receipt`.

**Act.** Check VEX loops and the capacity shed level.

## takeover

**Meaning.** A Visit was taken over three or more times in an hour.

**Check.** `visit_lease` history for the entry key.

**Act.** Find why the owner dies (OOM, crash loop); stop the Visit if needed.
