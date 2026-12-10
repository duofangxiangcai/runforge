# Satellites runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## SAT source unreadable

**Meaning.** A satellite service could not read its source three times in a row.

**Check.** The subject names the service; `sat_cursor`; read-failed alerts.

**Act.** Fix the source read. Satellites never move Runs; their emergency switch is `sat_switch`.
