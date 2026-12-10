# example-workbench / backend — Claude guidance

NestJS (TypeScript) API for the Example Workbench.

## Conventions

- Standard Nest structure: one folder per feature module (`controller` + `service` + `module`, models/DTOs alongside).
- All routes are served under the global prefix **`/api`** (`GLOBAL_PREFIX`, applied by `configureApp()` in `src/bootstrap.ts`); the frontend dev server proxies `/api` to this app on port **3001** (`PORT`, default in `src/main.ts`).
- Formatting matches the frontend / ui-kit (`.prettierrc.json`: no semicolons, single quotes, width 100). Run `npm run format`.
- Keep controllers thin; business logic in services. `users` is Postgres-backed (`UsersService` injects `PG_POOL`) and sits behind the governance envelope: authenticated reads, Admin-only writes, audited, retirement is an archive rather than a delete.

## Layout

Two levels and no more: `core/<x>` is a **library** (providers, no controllers, except the few
noted below) and a top-level `<x>/` is a **feature** or a **face**. `ls src` and `ls src/core` are
the lists; this map says what each entry is.

**Naming rules** (WP-41.30, `docs/superpowers/specs/2026-10-16-repository-structure-design.md` §1):

- **Library vs route face.** Where a library in `core/<x>` has a thin HTTP face at the top level, the
  face lives in `<x>-api/` and its module is `<X>ApiModule` (`prompt-api/`, `kb-api/`,
  `doc-agent-api/`). One exception: `core/ai-provider` keeps its face in `core/ai-provider/api/`
  (`AiProviderApiModule`; model gateway design §1). Only the root module is called `AppModule`.
- **A face holds routes, not the providers others import.** The KB write path (the gate, its store,
  the event backstop, the held drafts, the freshness scan) is `KbWriteModule` in
  `core/kb/write/kb-write.module.ts`. `KbApiModule` keeps the controllers and imports it, and so does
  `DocAgentApiModule`. Import a library module under its own name, never as an
  alias.
- **Module class names are unique repo-wide and match their file**: `<name>.module.ts` exports
  `<Name>Module`.

```
src/
├─ main.ts, bootstrap.ts  # process setup + listen $PORT (default 3001); configureApp(): '/api' prefix, CORS, body size
├─ app.module.ts          # composition root: imports the feature modules; APP_GUARD AuthGuard, shutdown drain
├─ ph-ports.module.ts     # binds the EXT ports PH hands to plugins
│
│  the redesigned core (PLAN.md §3; one directory per component, each with a *.selfcheck.ts)
├─ engine/                # wfr (workflow registry), eng (Run engine), la (loop accounting), swp (sweep),
│                         #   hac (human actions), shell (schema registry, drain loops, scratch schema)
├─ visit/                 # vex (Visit executor), jdg (judging / panels), ph (plugin host)
├─ runtime/               # cap (Workspace Pods), agt (agent registry + CLI adapters), mgw (model gateway)
├─ runner/                # rnr: the runner program, packaged alone into runner.Dockerfile (tsconfig.runner.json)
├─ edges/                 # ext (ports, drain, effectors), sto (artifacts, backups), hlt (health/alerts),
│                         #   cio (CI observer), sat (satellites)
├─ packs/                 # pkd (delivery pack), pkt (toolchain pack), workflows/*.yaml (built-in workflows,
│                         #   copied to dist by nest-cli.json assets), lib
├─ lint/                  # ff02-literals, ff10-call-graph, runbook-exists, correlation-id (`npm run lint:ff`)
│
│  platform
├─ health/                # GET /api/health
├─ diagnostics/           # config / service probes
├─ logs-api/              # VictoriaLogs reads, client reports
│
│  faces (routes over a core/ library)
├─ auth/                  # OIDC login, group roles, account admin (the guard itself is core/governance)
├─ gateway/               # tool gateway and the MCP server
├─ connector-credentials/ # per-user connector credential custody (encrypted store + routes)
├─ prompt-api/            # PromptApiModule, routes over core/prompts
├─ kb-api/                # KbApiModule, KB reads, write routes, wiki events, held drafts
├─ doc-agent-api/         # DocAgentApiModule, wiring + routes over core/docs/agent
├─ integration-settings-api/ # /settings -> Integrations
├─ toolchain-api/         # toolchain runs
│
│  features
├─ activity/              # audit read BFF
├─ agent/                 # agent bindings and the agent executor
├─ author-coverage/       # per-author coverage KPI (AuthorCoverageModule)
├─ commit-tag/            # commit-trailer KPI
├─ diagram/               # diagram assist (DiagramModule)
├─ handoff/               # DE/CN handoff
├─ mr-bff/                # per-user GitLab MR reads
├─ mr-cycle-time/         # MR cycle-time KPI
├─ notification/          # inbox, preferences, broadcast, drain, Teams channel
├─ projects/              # project tenants
├─ relay/                 # helpdesk ticket relay (the frontend calls it "tickets")
├─ requirement/           # requirement sessions
├─ session/               # session intent / guideline routing
├─ terminal/              # SSH PTY
├─ users/                 # /api/users (Postgres CRUD, governed; DELETE archives)
│
└─ core/
   ├─ core.module.ts      # @Global kernel: AuditStore, GovernanceService, AuthService, AuthAccountStore,
   │                      #   SecretStore, RegistryService; plus app-role.ts, order.util.ts, read-outcome.ts
   │  infrastructure
   ├─ db/                 # PG_POOL, DDL helpers, schema guard
   ├─ crypto/             # AES-GCM
   ├─ net/                # outbound proxy
   ├─ tls/                # extra CA
   ├─ secrets/            # secret store
   ├─ security/           # redaction
   ├─ budget/             # call budget
   ├─ http/               # body limits, shutdown drain, zod validation pipe (parseBody)
   ├─ util/               # small helpers (env numbers, error messages, single flight, ...)
   ├─ logging/            # pino / file logging config
   ├─ testing/            # test helpers only (pg harness, git fixtures, stubs)
   │  platform
   ├─ audit/              # audit store
   ├─ governance/         # the governance envelope AND authentication: auth.guard, auth.service,
   │                      #   auth-account.store, identity, demo accounts, @Public
   ├─ identity/           # identity helpers
   ├─ settings/           # integration settings catalogue (page-managed env keys)
   ├─ registry/           # registry of descriptors, connectors, agent providers
   ├─ gitlab/             # GitLab HTTP client, webhook auth, AI-contribution rules
   ├─ model-http/         # HTTP model transport: call gate, chat stream, route types
   ├─ model-http-legacy/  # env routing of model ids (resolveHttpModel)
   ├─ model-bridge/       # the queue a local session answers model calls from (has a controller)
   ├─ textgen/            # TextGenModule / TextGenerationService (textgen.module.ts, textgen.service.ts)
   │  domain libraries
   ├─ kb/                 # KB library: ingest, stores, search, answer, freshness; write/ = KbWriteModule
   ├─ docs/               # docs service; agent/ (documentation agent), review/ (doc review)
   ├─ manifest/           # build manifest (pom) readers
   ├─ clarification/      # the escalation ladder
   ├─ text-clarify/       # generic multi-turn text clarification (TextClarifyModule)
   ├─ connectors/         # connector runtime: read cache, resilience, Frappe client
   ├─ prompts/            # prompt library (PromptModule)
   └─ ai-provider/        # AI provider library (AiProviderModule); api/ = its routes (has a controller)
```

Where a search would not guess:

- **Authentication lives in `core/governance`** (`auth.guard.ts`, `auth.service.ts`); `auth/` is the
  OIDC login and account admin on top of it.
- **Every route declares its access policy.** `AuthGuard` only authenticates, so each non-`@Public`
  non-GET route (or its controller) carries `@Access('admin' | 'authenticated' | 'service-checked',
  ...)` from `core/governance/access.decorator.ts`: `admin` is enforced by the global `AccessGuard`
  (403), `authenticated` means any logged-in principal, `service-checked` means the handler or a
  service decides and the mandatory text says where. `core/governance/route-census.spec.ts` fails for
  a route without one and pins the `admin` set, so a new route cannot be silently open to every user.
- **`core/model-bridge` vs `core/model-http`**: `model-bridge` is the queue a local session answers
  tool-less model calls from; `model-http` holds the HTTP transport (call gate, chat stream), and
  `model-http-legacy` the env routing that resolves a model id to a provider and key.
- **Stations are plugin data**, not code directories: `packs/pkd/s0`..`s6` are the delivery pack's
  station plugins, and FF-02 keeps station / workflow ids out of engine/, visit/, runtime/, edges/.
- **`core/connectors` vs `connector-credentials/`**: the runtime is the library; the top-level dir
  is the credential custody. `core/kb` imports the top-level one (`connector-credential.ts`), so `core/`
  does depend on that feature.

## Run / scripts

```bash
npm run start:dev   # watch mode, :3001
npm run build       # nest build -> dist/
npm run start:prod  # node dist/main.js
npm run lint        # eslint --fix (type-aware; no-floating-promises / no-misused-promises / await-thenable are errors)
npm run lint:ff     # FF-02, FF-10, runbook and correlation-id lints
npm run selfcheck   # every src/**/*.selfcheck.ts via ts-node (SELFCHECK_REQUIRE_DB=1 fails without DB_HOST)
```
