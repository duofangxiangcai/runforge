# Quarantine runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## Version quarantined

**Meaning.** A workflow source failed validation and was quarantined (`version_quarantine`).

**Check.** `select errors from version_quarantine where state = 'open'`.

**Act.** Fix the source and republish; the quarantine row closes as `republished`. Runs stay on their pinned version.
