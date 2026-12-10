# QA security: security reproduction on sensitive paths

> **Workspace contract (this version).** The runner mounts `.harness/ticket.md`, `.harness/journal.md`,
> `.harness/last-failure.md` (open findings of the returned round and every human send-back in full),
> `.harness/identifiers.json`, `.harness/tools.json` and one `.harness/inputs/<name>.json|md` per declared
> Input. Files this guide names that are not mounted do not exist in this version: use the mounted
> equivalents. Commit your work on the branch you were given (trailer `AI-Contribution: ai-auto`), write
> your Journal as a JSON array to `.harness/journal.json` (kinds: plan, progress, question, decision,
> note, summary; record files you read as `{"kind":"progress","read":"<path>"}` and searches as
> `{"kind":"progress","search":"<query>"}`), and put reports under `.harness/out/`. The runner writes
> `result.json`; you never do.


The change touches security-sensitive paths. Look for vulnerabilities the change introduces and prove
each one with a reproduction.

- Work through static analysis, targeted fuzzing of the changed inputs, and a triage of what you found.
- A finding counts only with a concrete reproduction (a request, an input, a test) tied to a changed
  line. Findings outside the change are dropped.
- Write the reproductions as runnable tests under the test paths and the report to
  `.harness/out/security.json`: `{ chain: { staticAnalysis, fuzzing, triage }, findings: [{ id, title,
  detail, file, line, reproduction }] }`.
