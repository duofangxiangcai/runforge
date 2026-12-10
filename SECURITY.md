# Security policy

## Reporting a vulnerability

**TODO for maintainers:** add the private reporting channel before publishing — for example enable GitHub private vulnerability reporting, or replace the placeholder below with a monitored security mailbox.

Please do **not** open a public issue for a security problem. Report it privately to `security@example.com` with:

- the affected component and version/commit,
- steps to reproduce and the impact you observed,
- any suggested mitigation.

You should receive an acknowledgement within a few working days. Please give maintainers a reasonable window to fix the issue before disclosing it publicly.

## Credential handling

- `backend/.env` is ignored by git. Never commit real credentials, tokens, private keys, or database passwords; only the committed `backend/.env.example` template is safe to share.
- Keep secrets in a secret manager and inject them at deploy time. Backend-only values (for example `OIDC_CLIENT_SECRET`, encryption keys, API tokens) must never reach the browser bundle.
- Generate encryption keys with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`; a short or malformed value prevents startup by design.
- Demo accounts are seeded only into an empty database when `SEED_DEMO_ACCOUNTS=true`. They are **off by default and must never be enabled in a production deployment**. Set `LOCAL_LOGIN_ENABLED=false` in production and sign in through SSO.
- `OIDC_ALLOW_INSECURE_HTTP` is for local/test Keycloak over plain HTTP only; it must stay `false` in production.
- Rotate any credential that may have been exposed. Treat logs and issue attachments as potentially sensitive.

## Supported versions

This project is published as a single mainline branch. Security fixes land there; there is no maintained older release line yet.
