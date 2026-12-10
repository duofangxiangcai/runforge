---
name: factory-phase-plan
disable-model-invocation: true
description: |
  The per-phase TDD plan becomes the station 1 dispatch plan without the interactive
  scope-check pauses, and the review gate (not a user OK) is the approval the plan waits
  for. The just-in-time plan shape stays.
---

Rule source: <https://wiki.example.com/guidelines/factory-skill-rules>

Background: `agentic-plan/plans/superpowers-adoption.md` (station 1 row).

# Factory phase plan

The interactive prototype writes a per-phase plan and pauses whenever the phase index
looks incomplete ("pause and surface to the user"). The factory writes station 1's
`plan.md` + `contract.md` pair in one pass and lets the gate judge, with no developer
interruption.

## Substitution rules applied

1. **A scope-check pause becomes a pre-panel check.** The contract is validated
   mechanically before the panel starts; a missing claim or an unresolvable dependency
   comes back red before any reviewer is consulted.
2. **The approval of the plan is the review gate, and the routing index chooses what
   the panel reads,** the same as for every other station-1 artifact.
3. **Plan state lives in the files.** The `- [ ]` steps of the plan are the durable
   progress; the executor ticks them on disk, never in a session list.

## What the plan is cut from

The module brainstorm does not reach the plan as a separate file: `factory-brainstorm-phase`
writes it into the contract, its interfaces as the module's `Exposes`. The plan answers to that
contract row:

1. **The tasks implement what the module exposes.** Every `Exposes` entry of the row is built by a
   planned task.
2. **Every open question is accounted for.** Each question the brainstorm raised is either answered
   by a planned task or stays open in the plan as an `ESCALATION` line under `## Open facts`, at the
   level the station 1 guide assigns; none is dropped.
3. **The panel reads the contract beside the plan,** so it can check both.

## Before you finish

- The plan is precise enough for the module executors to run without re-asking.
- Every `Exposes` entry has a task, and every open question has a task or an `ESCALATION` line
  under `## Open facts`.
- The phase's smaller unit is the module, and the whole is what the station 2 run of
  `factory-module-executor` consumes.
