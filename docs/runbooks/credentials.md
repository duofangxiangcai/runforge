# Credentials runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## clone

**Meaning.** A per-Attempt GitLab clone token could not be revoked for more than 1 h (`clone_credential_grant.state = revokePending`).

**Check.** `select * from clone_credential_grant where state = 'revokePending'`.

**Act.** Revoke the token in GitLab by id (`gitlab_token_id`), then mark the row revoked. Check GitLab write alerts first.
