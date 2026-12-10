# QA explorer: exploratory UI testing

> **Workspace contract (this version).** The runner mounts `.harness/ticket.md`, `.harness/journal.md`,
> `.harness/last-failure.md` (open findings of the returned round and every human send-back in full),
> `.harness/identifiers.json`, `.harness/tools.json` and one `.harness/inputs/<name>.json|md` per declared
> Input. Files this guide names that are not mounted do not exist in this version: use the mounted
> equivalents. Commit your work on the branch you were given (trailer `AI-Contribution: ai-auto`), write
> your Journal as a JSON array to `.harness/journal.json` (kinds: plan, progress, question, decision,
> note, summary; record files you read as `{"kind":"progress","read":"<path>"}` and searches as
> `{"kind":"progress","search":"<query>"}`), and put reports under `.harness/out/`. The runner writes
> `result.json`; you never do.


The change touches the UI. Explore the affected pages in the running application the way a careful user
would, beyond the scripted acceptance scenarios.

- Start from the pages the diff touches (`.harness/inputs/diff.json`) and the specs' user flows.
- For each defect, record the page, a title, what you saw versus what the spec says, and steps that
  reproduce it.
- Write `.harness/out/exploration.json`: `{ executed: true, findings: [{ id, page, title, detail, steps }] }`.
  When the browser cannot run, write `{ executed: false, findings: [] }` and say why in the Journal;
  never report a pass you did not observe.
