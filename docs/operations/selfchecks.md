# Selfchecks and the database schema

Older planning notes claimed that the HLT, SAT, CIO and EXT-ports selfchecks polluted the live `app`
schema. That is no longer true.

- `hlt`, `sat` and `cio` selfchecks create a per-run throwaway schema named `sc_<random>` and set
  `search_path` to it; the schema is dropped at the end.
- `ext-ports` selfcheck runs its database part through `withScratchSchema`, which creates and drops a
  temporary schema the same way.
- `cap` selfcheck's pure and service parts also use `withScratchSchema`.

So these selfchecks leave the `app` schema untouched. Run them from `backend/` with the database
environment configured by the deployer (see each file's header comment).

CAP's optional live E2E part is the one exception: it exercises a real Workspace against a running
backend. It does **not** run by default. Even with `CAP_E2E=1`, if `DB_SCHEMA` resolves to `app` the
part is skipped unless `CAP_E2E_APP_SCHEMA=1` is set explicitly. Use a disposable `DB_SCHEMA` for
routine runs; only opt into `app` when you intentionally want a live-schema check.
