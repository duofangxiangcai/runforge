# Engine runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## hold-evidence

**Meaning.** A Run could not write Hold evidence for three rounds; its move aborts and retries.

**Check.** ENG log `holdEvidenceUnwritable`; `artifact` write path and disk alerts.

**Act.** Fix the storage problem (disk, permissions).
