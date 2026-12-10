---
name: factory-brainstorm-phase
disable-model-invocation: true
description: |
  Interactive per-phase brainstorm becomes the module-level brainstorm inside the
  contract: the declared interfaces read as the spec contract, and carry-over blocks
  contradict themselves once modules run in parallel, so they are dropped.
---

Rule source: <https://wiki.example.com/guidelines/factory-skill-rules>

Background: `agentic-plan/plans/superpowers-adoption.md` (station 1 row).

# Factory brainstorm — phase-to-contract

The interactive prototype walks one phase at a time and relies on the previous phase's
`Carry-over:` block. In the factory the modules may run at the same time once their
dependency lists are empty, so a sibling's finding travels through a contract change,
not through carry-over notes.

## Substitution rules applied

1. **"Is this phase ready?" becomes the contract's dependency-graph check.** A module
   starts when the harness schedules it; no developer confirmation.
2. **The interfaces the phase declares are the spec contract's `Exposes` column.** What
   one module declares, another may consume; consumptions of names another module does
   not expose fail the gate's mechanical check.
3. **Open questions that the contract cannot settle are level 2 clarifications back to
   station 1,** charged against the module's round budget (`UC-CLAR-8`), never a
   forward note one sibling might pick up.

## Before you finish

- The cut's acyclic graph and the spec-claim coverage hold; both are checked
  mechanically before any reviewer is started.
- Nothing in the module's head uses "the previous phase's Carry-over block".
