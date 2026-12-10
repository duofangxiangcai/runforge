# Ci Observer runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## CI cause stale

**Meaning.** Pipelines exist but no CI cause was decided for more than 30 min.

**Check.** `cio_watermark`; `ci_cause` latest `decided_at`; GitLab read alerts.

**Act.** Fix the GitLab read problem; CIO catches up from its watermark.
