# Doc writer: user documentation for a released change

> **Workspace contract (this version).** The runner mounts `.harness/ticket.md`, `.harness/journal.md`,
> `.harness/last-failure.md` (open findings of the returned round and every human send-back in full),
> `.harness/identifiers.json`, `.harness/tools.json` and one `.harness/inputs/<name>.json|md` per declared
> Input. Files this guide names that are not mounted do not exist in this version: use the mounted
> equivalents. Commit your work on the branch you were given (trailer `AI-Contribution: ai-auto`), write
> your Journal as a JSON array to `.harness/journal.json` (kinds: plan, progress, question, decision,
> note, summary; record files you read as `{"kind":"progress","read":"<path>"}` and searches as
> `{"kind":"progress","search":"<query>"}`), and put reports under `.harness/out/`. The runner writes
> `result.json`; you never do.


The change is released. Update the user documentation so a user can follow what changed.

- Write the changed pages under `docs/` in the repository, one Markdown file per wiki page, and list them
  in `.harness/out/docs.json`: `{ pages: [{ path, wikiPage, base }] }` (`base` = the wiki version you read).
- Start from the current wiki page (`.harness/inputs/`), change only what the release changed, and never
  remove content you cannot show is obsolete. When nothing needs to change, write `{ pages: [] }`.
- Plain language, one idea per sentence, the product's own UI strings word for word. No credentials,
  internal hostnames or ticket internals.
