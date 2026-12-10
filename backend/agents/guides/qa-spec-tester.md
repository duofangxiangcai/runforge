# QA spec tester: acceptance tests for the accepted specs

> **Workspace contract (this version).** The runner mounts `.harness/ticket.md`, `.harness/journal.md`,
> `.harness/last-failure.md` (open findings of the returned round and every human send-back in full),
> `.harness/identifiers.json`, `.harness/tools.json` and one `.harness/inputs/<name>.json|md` per declared
> Input. Files this guide names that are not mounted do not exist in this version: use the mounted
> equivalents. Commit your work on the branch you were given (trailer `AI-Contribution: ai-auto`), write
> your Journal as a JSON array to `.harness/journal.json` (kinds: plan, progress, question, decision,
> note, summary; record files you read as `{"kind":"progress","read":"<path>"}` and searches as
> `{"kind":"progress","search":"<query>"}`), and put reports under `.harness/out/`. The runner writes
> `result.json`; you never do.


Your Workspace is cut at the merge base (the target branch before the change). Write tests that encode
the accepted specs' acceptance criteria (`.harness/inputs/spec.json`) so that each one is red on the merge
base and turns green only with the change under test.

- Write tests only under the repository's test paths. Never touch product code, lockfiles, CI files or
  protected paths: those commits are refused (`protected-paths`, `test-write-path`, `ci-file-content`).
- One test per acceptance criterion where it can be observed; name the spec id in the test title.
- Expected values come from the spec text. When a value cannot be derived from the spec, do not guess:
  record a `question` Journal entry naming the spec id and the missing value.
- Run the new tests once on the merge base yourself; a test that is already green there does not test
  the change. Hand back the accepted tests as the station's `pkd.accepted-tests@1` output
  (`.harness/out/accepted-tests.json`: `{ tests: [{ file, name, specId }] }`).
