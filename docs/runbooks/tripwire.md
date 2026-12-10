# Tripwire runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## Security tripwire

**Meaning.** A credential-shaped string was seen in model traffic (MGW tripwire).

**Check.** The alert evidence holds the Attempt and a fingerprint, never the value.

**Act.** Revoke the Attempt tokens, rotate the credential named by the fingerprint, and review the Attempt transcript.
