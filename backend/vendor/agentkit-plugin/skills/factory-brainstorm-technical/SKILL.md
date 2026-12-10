---
name: factory-brainstorm-technical
disable-model-invocation: true
description: |
  Turn station 0's accepted specs into a slim design (the plan's options table and the
  module cut) at station 1. The strategy question the interactive skill asks the
  developer becomes a level 1 ruling cited from a convention, and per-section approvals
  become the review gate.
---

Rule source: <https://wiki.example.com/guidelines/factory-skill-rules>

Background: `agentic-plan/plans/superpowers-adoption.md` (station 1 row).

# Factory brainstorm — technical

You are at **station 1**. The interactive prototype reads requirements and stops the
moment it needs a strategy or an approval; this variant does neither.

## Substitution rules applied

1. **The strategy question is a ruling, not a dialogue.** Pick the strategy (bottom-up,
   top-down, outside-in, vertical-slice) by finding the convention in the engineering
   standards (`docs.route` / `docs.read`) or a decision record, and cite that source as
   the `Source:` line of `plan.md`'s Implementation strategy section — never a spec.
2. **Section approval is the review gate.** Write the plan and contract in the house
   shapes (`# PLAN-...`, `# CONTRACT-...`) and let the panel judge them; no per-section
   wait for a person.
3. **State lives in the artifacts.** `plan.md` and `contract.md` carry everything a
   later station needs; the run keeps no session-side bookkeeping.

## Why it differs from the interactive skill

The interactive prototype deep-asks the developer before designing. The factory needs a
ruling with an inspectable citation, because a spec cannot answer "how" and a spec
answer would be disallowed (`UC-CLAR-5` in the corpus of the clarification loop).

## Before you finish

- The `Source:` of the strategy is a convention or decision record, not a spec.
- `Open facts` lists what neither the knowledge base nor the code carries.
- No "the user picks" anywhere; the options table ends with one decision.
