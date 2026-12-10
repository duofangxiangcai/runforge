---
name: factory-bootstrap
disable-model-invocation: true
description: |
  Loaded at the start of a factory run. Routes the run through the station chain
  (station 0 to station 6) by the workspace files the harness supplies, never by the
  shape of a user message. The interactive plugin's developer bootstrap is for developer
  sessions and is never loaded in a factory run.
---

Rule source: <https://wiki.example.com/guidelines/factory-skill-rules>

Background: `agentic-plan/plans/superpowers-adoption.md` ("Own bootstrap").

# Factory bootstrap

You are running a **factory (harness) run**, not a developer session. The interactive
`superpowers-content` bootstrap routes from the user's message; this bootstrap routes
from the workspace state the harness preloaded.

## Rule

1. Read the workspace files the harness mounted (they name the station, the work order,
   and which gate artifacts exist).
2. Choose the factory variant for that station from the variant list below.
3. Never load a `superpowers-content` interactive variant in a factory run.

## Variant list (station -> skill)

| Station | Variant |
|---|---|
| session start | this skill |
| station 0 | `factory-brainstorm-product` |
| station 1 | `factory-brainstorm-technical`, `factory-design-overview`, `factory-brainstorm-phase`, `factory-phase-plan` |
| station 2 | `factory-module-executor`, `factory-tdd`, `factory-worktree`, `factory-debugging`, `verification-before-completion` |
| gates | `factory-review-gate`, `dispatching-parallel-agents` |
| station 3 | `factory-code-review`, `dispatching-parallel-agents`, `verification-before-completion` |
| branch close | `factory-branch-finish` |
| variant authoring | `factory-variant-writing` |

## Why this exists

The factory cannot afford an interactive bootstrap: there is no user message to route
from, and the developer chain (`using-superpowers-content`) holds the wrong links for a
harness run. One pinned upstream reference, two variants, and this skill keeps the
factory on the right one of the pair.
