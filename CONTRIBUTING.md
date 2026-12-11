# Contributing

Thanks for helping improve Workbench. This document covers the local development loop and the conventions that keep the repository usable by anyone with public npm access.

## Development flow

1. Fork the repository, create a branch, and keep changes focused on one concern.
2. Read [`README.md`](README.md) for setup. Install in all three places (`root`, `backend/`, `frontend/`) with `npm ci`; the root manifest is tooling only, not an npm workspace.
3. Start the local Postgres from [`infra/compose.yaml`](infra/compose.yaml), then copy `backend/.env.example` to `backend/.env`.
4. Make your change with tests. Both apps must work **without any internal host, private npm registry, internal token, or non-public service**. If a feature needs an external system, keep an offline mock or a clearly documented opt-in path so a fresh clone still starts.
5. Run the self-checks below, then open a pull request describing what changed and how you verified it.

## Self-checks

Run these from the repository root or the relevant package:

```bash
# repository root
npm run knip                    # unused exports and files

# backend/
npm run lint:check
npm run typecheck               # includes the AI-provider boundary project
npm run format:check
npm run test:cov
npm run selfcheck               # *.selfcheck.ts programs
npm run lint:ff                 # internal lint rules (runbooks, literals, call graph)

# frontend/
npm run lint:check
npm run typecheck
npm run format:check
npm run test:cov
```

Database-backed backend suites skip when no test Postgres is configured. Set `WORKFLOW_PG_*` / `KB_PG_*` and run `npm run test:db` in `backend/` to exercise them.

`lint` and `format` without the `:check` suffix rewrite files in place; commit the result if you use them.

## Component conventions

- **Frontend**: Vue 3 + Vite + TypeScript with Element Plus. Do not reintroduce a private component library or a ui-meta generation step. Reusable UI lives in `frontend/src/components/`, views in `frontend/src/views/`, feature modules (for example workflow, agent, kb) under `frontend/src/`.
- **Backend**: NestJS modules under `backend/src/`. Keep contracts and their consumers together; the `typecheck:boundary` target must stay green. Components such as WFR (workflow runs), ENG (engine), VEX (visit executor) and JDG (judgement panels) expose typed ports — prefer extending a port over reaching into another module's internals.
- **Database**: no manual migrations in feature code; the backend owns DDL at startup. An empty database is sufficient.
- **Documentation**: operational notes belong in `docs/runbooks/`; keep relative links in documentation pointing at files that actually exist.

## Security and licensing

Never commit secrets, tokens, or a filled-in `.env`. Report vulnerabilities privately as described in [`SECURITY.md`](SECURITY.md). By contributing you agree that your work is licensed under the [GNU Affero General Public License v3.0](LICENSE).
