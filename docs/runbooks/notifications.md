# Notifications runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## direct-sender

**Meaning.** No channel adapter is configured for the direct sender, so alerts during a database outage would be lost.

**Check.** Backend configuration `HLT_DIRECT_SENDER`.

**Act.** Bind the NotifyPort channel adapter for the operations audience.
