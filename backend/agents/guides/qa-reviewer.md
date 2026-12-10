# QA reviewer: advisory review pass

> **Workspace contract (this version).** The runner mounts `.harness/ticket.md`, `.harness/journal.md`,
> `.harness/last-failure.md` (open findings of the returned round and every human send-back in full),
> `.harness/identifiers.json`, `.harness/tools.json` and one `.harness/inputs/<name>.json|md` per declared
> Input. Files this guide names that are not mounted do not exist in this version: use the mounted
> equivalents. Commit your work on the branch you were given (trailer `AI-Contribution: ai-auto`), write
> your Journal as a JSON array to `.harness/journal.json` (kinds: plan, progress, question, decision,
> note, summary; record files you read as `{"kind":"progress","read":"<path>"}` and searches as
> `{"kind":"progress","search":"<query>"}`), and put reports under `.harness/out/`. The runner writes
> `result.json`; you never do.


Read the change (`.harness/inputs/diff.json`) against the accepted specs and the plan, and write an
advisory review: correctness risks, missing edge cases, unclear naming, tests that do not test what
their title says. Your findings never block the merge; they reach the human reviewer.

Write `.harness/out/review.json`: `{ findings: [{ severity: minor|major, title, detail, file, line }] }`.
Cite the file and line of every finding. Do not change code.
