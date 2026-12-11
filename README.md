# Runforge

**Turn a ticket into a governed, evidence-backed engineering Run.**

Runforge is an AI-first research and development workbench. It coordinates people, agents and tooling around a single **Run**: requirements, evidence, reviews, decisions and delivery state stay in one place, and are driven through configurable workflow stations.

This is the open-source edition. It depends only on public npm packages and a local Postgres — **no private registry, internal host, or access token is required**. Every component has an offline path, so you can evaluate the whole stack on your laptop before connecting real services.

> Built for teams that want AI-assisted delivery without losing the paper trail: every automated step has an owner, a reason, and a place in the record.

## Why Runforge

- **One Run, one trail.** A Run carries the ticket, workspaces, artifacts, agent visits, panel verdicts, human decisions and audit records together. No more reconstructing "why did we do that?" from chat logs.
- **Workflows you can inspect and change.** Delivery is described as explicit stations and transitions, not hidden in code. The built-in `default` flow walks a ticket through spec → plan → implementation → QA → review → release → docs; a `toolchain` flow handles repository runtime bindings.
- **Human control where it matters.** Agents can draft, analyse, review and execute, while named humans approve, accept, send back, override or stop. Holds are explicit, with reasons and release targets instead of silent retries.
- **Offline-first.** With no external credentials configured, KB search uses a local corpus, model calls use a template generator, terminal sessions use a mock filesystem, and tickets can be seeded locally. You can see the whole product before wiring in GitLab, ERPNext, Keycloak or a model provider.
- **Governed by design.** Sessions, group-to-role mapping, credential custody, redaction, audit, ledgers, outbox, quarantine, quotas and diagnostics are first-class components rather than add-ons.
- **Made for extension.** Components communicate through typed ports and contracts (WFR, ENG, VEX, JDG, PKD, PKT, PH and others). Swap a mock for a real implementation without rewriting the workflow.
- **Declarative by default.** Workflows are strict YAML sources and Pod agents are registry rows plus Markdown guides/prompts. Reuse existing plugins, CLIs and purposes by adding declarations, not by patching the engine. New plugin behavior or in-process agent logic still lives in typed code.

## What you can do with it

### 1. Drive delivery from a ticket

A ticket is not just a text record — it is an input to a Run. Starting a Run from the ticket desk binds `ticket_ref` to the workflow, and the workflow writes its station back to the ticket projection (`Specifying`, `Planning`, `In Progress`, …).

```text
Ticket ──start──▶ Run (default@2)
                  │
                  ├─ spec             requirements, repo candidates, panels
                  ├─ plan             ordered work, human confirmation
                  ├─ implementation   agent visits, attempts, evidence
                  ├─ qa / review      checks, judgements, human gates
                  ├─ release          observations, level passes
                  └─ docs / done      closure and audit
```

### 2. Run AI-assisted stations with visible evidence

Each station can call agents, gather inputs, run checks, convene review panels and emit artifacts. Visits, attempts, findings, verdicts and effect results are stored with the Run, so the UI can show not only *what happened* but *what it was based on*.

### 3. Keep a knowledge base in the loop

The KB component ingests documents from Git-based and Confluence-style sources, indexes them with pgvector when configured, and feeds grounded context into agents and the assistant. With no source configured it runs on a mock corpus, so search and ask flows are still demonstrable locally.

### 4. Model access with budgets and guardrails

An optional model gateway routes calls to configured providers, enforces purpose budgets, tracks usage and can quarantine bad routes. Without a provider key it falls back to a no-model template answer generator — no dead buttons, no fake credentials required.

### 5. Operate with real guardrails

- Session-based auth with optional Keycloak/OIDC SSO
- Domain allow-list, group-to-role mapping and least-privilege provisioning
- Encrypted storage for terminal and connector credentials (disabled unless a master key is set)
- Deny-by-default egress, sensitive-path checks and audited overrides
- Holds for failures, awaited evidence, budgets and manual intervention
- Notifications, diagnostics, service probes, health endpoints and runbooks

### 6. Extend without forking the core

Workflows are YAML plus typed manifests. Components expose ports; mocks and real adapters implement the same contracts. Add a workflow, a plugin, a KB source or an agent provider at the boundary instead of patching the engine.

Concretely, the data-defined surface is:

| Defined as data | What it controls | What still needs code/config |
| --- | --- | --- |
| Workflow YAML | Stations, transitions, inputs, gates, panels, effects, budgets and human policies | New plugin behavior or a new tool implementation |
| `agents/registry.yaml` | Pod agent id, role, CLI, model tier, purposes, tools, prompts/guides, inner loop and guardrails | New in-process agent implementation, new purpose/route, new MCP capability |
| Guide and prompt Markdown | Agent instructions and review guides | — |

Workflow sources are schema-validated, expanded and published as immutable versions; invalid sources are quarantined instead of replacing the active version. Agent rows are validated one by one: a bad row disables that agent, while a bad file-level section refuses the registry. Both are read at startup today — there is no runtime upload/publish API yet — so adding a declaration means adding the source file and restarting. This keeps the extension surface auditable and prevents a live UI edit from silently changing what a Run is allowed to do.

## Architecture at a glance

| Layer | What it does |
| --- | --- |
| `frontend/` | Vue 3 + Vite + Element Plus SPA: ticket desk, pipeline, runs, knowledge, AI-Ops, settings, terminal |
| `backend/src/engine/` | WFR (workflow runs), ENG (engine), HAC (human actions), SWP (sweep), scheduling and decisions |
| `backend/src/visit/` | VEX (visit execution), JDG (judgement panels), PH (plugin host) |
| `backend/src/packs/` | PKD (delivery pack), PKT (toolchain pack) and the built-in workflows |
| `backend/src/runtime/` | AGT (agents), MGW (model gateway), CAP (capacity) |
| `backend/src/edges/` | EXT ports, STO storage, CIO evidence, SAT/HLT effectors and observers |
| `backend/src/core/` | Auth, governance, DB, KB, AI provider, secrets, docs, logging and shared contracts |

The frontend and backend are independent npm packages. The root `package.json` holds only shared tooling (knip); it is deliberately **not** an npm workspace root.

## Repository layout

```text
.
├── backend/    NestJS (TypeScript) API — own package.json + lockfile
├── frontend/   Vue 3 + Vite + TypeScript SPA (Element Plus) — own package.json + lockfile
├── infra/      Compose file for the local Postgres and related scripts
├── docs/       Runbooks and specifications
├── config/     Harness configuration helpers
├── ops/        Operational helper scripts
├── package.json  Repo-level tooling only — not an npm workspace root
└── .nvmrc      Node version pin
```

## Quick start

### Prerequisites

- **Node.js 22.18+** and npm 10+. `.nvmrc` pins `22.18.0` (run `nvm use` if you use nvm).
- **Docker** (or any local Postgres 16+; a pgvector image is used by the compose file).
- **Public npm only.** No `~/.npmrc` entries for private registries and no tokens are needed.

### Install and run

```bash
npm ci                          # root tooling
cd backend  && npm ci && cd ..
cd frontend && npm ci && cd ..

docker compose -f infra/compose.yaml up -d
cp backend/.env.example backend/.env
```

Start the API and SPA in two terminals:

```bash
cd backend && npm run start:dev    # API at http://localhost:3001, routes under /api
cd frontend && npm run dev         # SPA at http://localhost:5173, proxies /api -> :3001
```

| Service | URL |
| --- | --- |
| Frontend dev server | http://localhost:5173 |
| Backend API | http://localhost:3001/api |

To sign in locally, set `SEED_DEMO_ACCOUNTS=true` in `backend/.env` before the first backend start. The seeded accounts are `admin`, `wang`, `becker` and `ops` with password `demo`. **Never enable demo seeding in production.**

## Configuration basics

The example's `DB_*` values target a local Postgres on `localhost:5432` (schema `app`, user/password `postgres`). If your compose file exposes a different port or credentials, edit `DB_HOST` / `DB_PORT` / `DB_USER` / `DB_PASSWORD` / `DB_NAME` in `backend/.env` to match it. An empty database is enough — the backend creates its schema and tables at startup.

Everything else in `.env` is optional and off by default. Leave `ANTHROPIC_API_KEY` empty to use the built-in template answer generator. `TERMINAL_SECRET_KEY` and `CONNECTOR_SECRET_KEY` are optional: unset disables stored terminal/connector credentials (those requests answer 503), while a malformed value refuses to start. To enable either, use the output of:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Never commit `backend/.env`; see [`SECURITY.md`](SECURITY.md).

## Tests and checks

```bash
cd backend && npm run test:cov
cd frontend && npm run test:cov
```

Some backend suites need Postgres. With no test database configured they **skip themselves rather than fail**, so a green run does not prove those paths were exercised. Set the `WORKFLOW_PG_*` / `KB_PG_*` variables in `backend/.env` and run `npm run test:db` to include them. When using the mock embedder, set `KB_PG_VECTOR_DIM=64` so the vector column matches it.

Static and hygiene checks (no database needed):

```bash
npm run knip                            # repo root: unused exports/files
cd backend  && npm run lint:check && npm run typecheck && npm run format:check
cd frontend && npm run lint:check && npm run typecheck && npm run format:check
```

See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the full development flow. Changes are summarised in [`CHANGELOG.md`](CHANGELOG.md); the license is [AGPL-3.0](LICENSE).

## Unified login (Keycloak)

The backend supports optional single sign-on via OpenID Connect (OIDC) against a Keycloak broker. Configure a realm that federates your identity provider on Keycloak's side, so this application does not own a provider app registration.

1. **Configure env vars** in `backend/.env`:

   | Variable | Description |
   | --- | --- |
   | `SEED_DEMO_ACCOUNTS` | Must be exactly `true` to seed demo accounts into an empty `auth_user` table. **Defaults to off** — never enable it in production |
   | `LOCAL_LOGIN_ENABLED` | Password sign-in (`POST /api/auth/login`). Defaults to on; set `false` in production to sign in through SSO only. `false` without `OIDC_ENABLED=true` fails at boot |
   | `OIDC_ENABLED` | Must be `true` to expose the SSO routes and button. When `false`, all SSO routes refuse |
   | `OIDC_ISSUER_URL` | The realm issuer, e.g. `https://keycloak.example.com/realms/<realm>` |
   | `OIDC_CLIENT_ID` | The Keycloak client id, e.g. `workbench` |
   | `OIDC_CLIENT_SECRET` | Backend-only client secret; inject from your secret manager at deploy time, never ship it to the browser |
   | `OIDC_REDIRECT_URI` | Must exactly match a redirect URI registered on the client, e.g. `http://localhost:5173/api/auth/oidc/callback` |
   | `OIDC_IDP_HINT` | Optional. The federated IdP alias, to skip Keycloak's chooser screen |
   | `OIDC_ALLOW_INSECURE_HTTP` | Set `true` only for a local/test Keycloak served over plain `http`; **never in production** |
   | `OIDC_ALLOWED_DOMAINS` | A `domain:side` list, e.g. `example.com:DE,example.cn:CN` — both the admission gate and the source of the `side` (CN/DE) derivation |

2. **Access control**: sign-in is allowed only when the email domain matches `OIDC_ALLOWED_DOMAINS`; the same table derives the user's `side`. Tenant boundaries belong to the realm, not to this application.
3. **Role derivation**: an SSO user's role comes from their Keycloak group membership via a `group → role` mapping maintained by an Admin on the Users page. It is recomputed at every sign-in; there is no per-account role editor for SSO accounts.
4. **Auto-provisioning**: users passing the domain allow-list are provisioned automatically. A user matching no mapped group receives the lowest-privilege `Viewer` role rather than being rejected.
5. **Login UI**: when `OIDC_ENABLED=true` the login page shows an SSO button. When `false`, the routes themselves refuse (not just the hidden button), so a disabled instance leaks nothing and local login is unaffected.
