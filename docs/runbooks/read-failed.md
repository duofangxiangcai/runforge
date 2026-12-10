# Read Failed runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## Source read failed

**Meaning.** A Source (sweep, SAT or CIO) failed three rounds in a row; no Run is moved because of it.

**Check.** The subject names the source; `sweep_source_health` shows failures and times.

**Act.** Fix the cause shown (usually an outage or credential alert on the same system). It recovers on the first good read.
