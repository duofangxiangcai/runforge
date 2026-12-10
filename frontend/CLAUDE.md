# workbench / frontend — Claude guidance

Vue 3 + Vite + TypeScript app. The UI uses **Element Plus** directly: `src/main.ts` registers
`ElementPlus`, imports `element-plus/dist/index.css`, and globally registers
`@element-plus/icons-vue` plus the aliases in `src/components/iconMap.ts`. There is no private
component library and no federation SDK.

## Component conventions

- Prefer Element Plus components (`el-button`, `el-select`, `el-table`, `el-dialog`, …), with the
  same prop/event names as upstream Element Plus. Do not guess an API: check the installed docs or
  an existing call site.
- Project wrappers:
  - `AppPage.vue` — page frame (`loading` prop, `#header` and default slots), renders `.app-page`.
  - `WorkTable.vue` — expands `:columns` into `el-table-column`; a column's `template` (or legacy
    `slot` alias) names a scoped cell slot. Everything else is forwarded to `el-table`.
  - `AppIcon.vue` — maps legacy FontAwesome-style names onto registered Element Plus icons.
  - `PageHeader.vue` — shared title/subtitle/actions row (`.page-head*` classes in `styles/app.css`).
- Use `<script setup lang="ts">`, the `@/` alias for `src/`, and Composition API. `.vue` files are
  PascalCase; `.ts` files and directories are camelCase; specs are `*.spec.ts`.
- A component used by one feature belongs in `src/<feature>/components/`; one used by two or more
  features (or by `App.vue`) belongs in `src/components/`. Keep a component's importers consistent
  with its location.

## Styling and theming

- `src/styles/app.css` is the entry point; it imports `theme.css` and `shell.css` and holds app-level
  rules. `theme.css` defines the `--wb-*` shell tokens, dark-mode `--el-*` overrides and a few shared
  colour aliases. `shell.css` styles the top-bar buttons.
- Reference CSS variables (`--el-*`, `--wb-*`) instead of hard-coded colours or spacing. Light mode is
  Element Plus's defaults; dark mode is the `.dark` class on `<html>` managed by `stores/theme.ts`.
- Formatting/linting: `.prettierrc.json` (no semicolons, single quotes, width 100, trailing commas)
  and the flat ESLint config. Run `npm run format` / `npm run lint`.

## i18n

- `src/i18n/index.ts` merges one locale module per page under `src/i18n/locales/*.ts`;
  `src/i18n/messages.ts` normalizes legacy `{ text, fmt: 'icu' }` wrappers for vue-i18n.
- Components read `useI18n()` from `src/i18n/composable.ts`; keep en/de/zh keys and placeholders in
  sync. Empty strings are treated as missing messages and render the key, so use a literal `''` in
  the component when a blank label is intended.

## Run / scripts

```bash
npm run dev          # Vite dev server on :5173, proxies /api -> http://localhost:3001
npm run build        # vite build
npm run preview      # vite preview on :5173, same /api proxy
npm run typecheck    # vue-tsc --noEmit
npm run test         # vitest run
npm run lint         # eslint . --fix
npm run format       # prettier --write
```

Ports are configurable: `FRONTEND_PORT` overrides the dev server port, `UI_API_TARGET` overrides
the backend proxy target (used by both `dev` and `preview`). Defaults are 5173 and 3001. Set
`VITE_PROVIDER_MODE=mock` to run against the in-session mock providers.

## Project layout

```
src/
├─ main.ts            # createApp + Pinia + Router + ElementPlus + vue-i18n
├─ App.vue            # top bar + <RouterView>
├─ router/index.ts    # routes
├─ views/             # routed pages (*View.vue)
├─ components/        # shared components (two or more features, or App.vue)
├─ stores/            # Pinia stores
├─ i18n/              # locale messages and the composable
├─ styles/            # app.css, theme.css, shell.css
├─ test/              # shared test setup and helpers
└─ <feature>/         # per-feature logic, API clients, contracts and components
tools/                # repo-level audit scripts and their specs (Node, not app code)
```

Two pages live outside `views/`: `harness/HarnessPage.vue` and `docsAgent/DocsAgentPage.vue`.

### Feature map (directory → page / store / locale)

| Directory | Page | Store | Locale |
| --- | --- | --- | --- |
| home | `views/HomeView.vue` | `home` | `home` |
| activity | `views/ActivityView.vue` | `activity` | `activity` |
| aiOps | section of `views/ActivityView.vue` | `aiOps` | `aiOps` |
| kb | `views/KnowledgeView.vue` | `kb` | `knowledge` |
| agent | `views/AgentsView.vue` | `agents` | `agents` |
| ai | `views/AiProvidersView.vue` | `aiProviders` | `aiProviders` |
| docsAgent | `docsAgent/DocsAgentPage.vue` | `docsAgent/session.ts` | `docsAgent` |
| relay / pipeline | `views/PipelineTicketsView.vue` | `relay` | `tickets`, `pipelineTickets` |
| handoff | `views/HandoffView.vue` | `handoff`, `handoffEntries` | `handoff` |
| requirement | `views/RequirementView.vue` | `requirement` | `requirement` |
| workflow | pipeline / run / manual-task views | `workflow` | `workflow`, `runViews`, `genericPages` |
| harness | `harness/HarnessPage.vue` | — | `harness` |
| mr | `views/MergeRequestsView.vue` | `mr` | `mr` |
| terminal | `views/TerminalView.vue` | `terminal` | `terminal` |
| notification | notification views + bell | `notifications` | `notification` |
| auth | `views/LoginView.vue`, `AuthCallbackView` | `auth` | `login` |

Pages without a feature: `UsersView`, `ProjectsView`, `SettingsView`. Route paths, route names and
i18n keys keep their own spelling and are not file names.
