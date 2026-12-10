---
name: factory-review-gate
disable-model-invocation: true
description: |
  The review gate of stations 0 and 1, re-authored without the interactive plugin's
  `/gate-skip`. The panel is a set of read-only reviewer agents and nothing else, and
  gate ids are station ids.
---

Rule source: <https://wiki.example.com/guidelines/factory-skill-rules>

Background: `agentic-plan/plans/review-gate.md` (two of the three gates survive).

# Factory review gate

The interactive review-gate skill fans out reviewers and offers `/gate-skip` as a
user-controlled exit. The factory gate keeps the panel and takes away the skip: the
spec set and the plan see exactly one judged gate, and the Agent whose artifact the
panel judges cannot bypass it.

## Substitution rules applied

1. **"Stop and show a summary to the user" becomes the escalation branch** of the
   gate budget: iteration 1 red buys one fix round, iteration 2 red on an unresolved
   finding escalates to a human with the open findings, and a newly surfaced criterion
   buys at most one extra iteration.
2. **No skip exists.** A authoring Agent asking for one is refused; a human may still
   overrule under its own name and the harness records it as an overrule, never a skip.
3. **Reviewer verdicts fold in code.** Parallel reviewers return green/red verdicts,
   and the fold is a function, not a judgement exercised across messages.

## What the gate carries

Pre-panel mechanical checks first (a red returns the artifact without spending a round),
then the panel, then the budget verdict (`pass`, `escalate`).

## Before you finish

- The gate call declared its artifact kind (sensitive or user-facing or neither) inside
  its input; a gate with no declaration refuses with a named cause.
- No two reviewers of one iteration ran sequentially.
