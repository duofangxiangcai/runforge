# Credential Rejected runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## Credential rejected

**Meaning.** A remote system answered 401/403 to a stored credential (bot token, integration, provider key).

**Check.** The alert subject names the system. Check the credential in connector settings and its expiry (PAT lifetime).

**Act.** Rotate the credential in connector settings. Never paste it into a ticket or chat. The alert recovers when the next call succeeds.
