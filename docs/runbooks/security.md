# Security runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## credential-in-bundle

**Meaning.** A pushed Unit branch carried a credential-shaped file; the push was refused.

**Check.** Evidence holds path, pattern name and a fingerprint.

**Act.** Rotate that credential; ask the author to remove the file and regenerate the branch.

## cross-attempt

**Meaning.** An Attempt token was used on another Attempt's endpoint.

**Check.** Evidence holds both Attempt ids.

**Act.** Revoke both Attempts' tokens and investigate the runner image.

## pii-sample

**Meaning.** The weekly outbound sample found personal data that was not pseudonymised.

**Check.** `outbound_sample` row for the week and its `hit_kinds`.

**Act.** Fix the detector or the pseudonymiser rules; re-run the sample.
