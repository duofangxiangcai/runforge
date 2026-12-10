---
name: factory-code-review
disable-model-invocation: true
description: |
  One UI test Agent per one or two use-cases at station 3 — what the parallel dispatch
  already does — without the interactive plug-in code-review etiquette. Findings read
  as findings and never as a do-this-now list.
---

Rule source: <https://wiki.example.com/guidelines/factory-skill-rules>

Background: `agentic-plan/plans/superpowers-adoption.md` (station 3 row).

# Factory code review

The interactive skill dispatches a reviewer subagent over a SHA range and treats
findings as a discipline to evaluate. The factory version routes one reviewer per one
or two use-case entries, so parallel review scales with the use-case list.

## Substitution rules applied

1. **A retained finding is a record, not a prompt to the developer.** Every finding
   travels with severity, location, issue and suggestion in machine-readable form; a
   rejection needs a reason and the reason goes into the iteration context, not a chat.
2. **Review is read-only.** The reviewer is dispatched with a read-only tool profile;
   "find a defect, then fix it" is the implementer's loop, never the reviewer's.
3. **A wrong reviewer is pushed back in the fix round.** The module Agent answers the
   finding or rejects it with a reason by the same dialog loop the interactive version
   uses, without involving a person.

## Before you finish

- Every reviewer was read-only over the artifact it judged.
- A rejection is present with its reason when one happens.
