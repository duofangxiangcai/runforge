# Webhooks runbook

Alert causes link here from `docs/runbooks/` (HLT §4.2). Each section: what it means, what to check, what to do.

## Webhook auth failing

**Meaning.** 10 or more webhook deliveries failed the secret check in 10 min.

**Check.** `GET` the webhook delivery log in GitLab; compare the secret with the deployer-configured `infra/gitlab.env`.

**Act.** Re-set the hook secret on both sides. If the source is not GitLab, treat it as an attack and block the address.
