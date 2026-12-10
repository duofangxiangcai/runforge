---
name: factory-design-overview
disable-model-invocation: true
description: |
  The phase decomposition becomes the module cut. Interactive `design-overview` writes a
  serial phase index and asks the developer about layout and ordering; the factory
  variant writes the contract table whose rules already make the cut parallel-safe, and
  every module whose dependency list is empty may run at the same time.
---

Rule source: <https://wiki.example.com/guidelines/factory-skill-rules> and <https://wiki.example.com/guidelines/factory-skill-rules>

Background: `agentic-plan/plans/superpowers-adoption.md` ("One decision to make" section).

# Factory design overview — the module cut

The interactive prototype serialises the work into phases and asks the developer whether
the ordering is right. The factory uses the decomposition rules as the module cut:
"independently committable" and "free of forward references" are already the properties
that make modules parallelizable. The shape lands in station 1's `contract.md`.

## Substitution rules applied

1. **"Pick a slicing axis" becomes a justified cut.** A cut has to satisfy the contract
   table's mechanical rules (every spec claimed, dependencies resolvable, acyclic graph,
   each row filled); anything the rules do not decide stays with the station 1 author,
   whose reason lands in the `Module cut` prose of `plan.md`.
2. **"User reviews the phase list" becomes the review gate.** The contract goes to the
   panel; gate ids are station ids; no skip.
3. **The carry-over channel is dropped.** Parallel modules share nothing but the
   contract; a fact one module learns reaches the others through a contract change,
   which is a level 2 clarification — never a forwarded note.

## Warnings the file format carries anyway

The idempotency check stays machine-readable: a `contract.md` already in the workspace
is not overwritten silently — the new version raises `Version:` and names what changed.

## Before you finish

- Every module row fills Module, Fulfills (spec id + version), Exposes and Verified by,
  and the dependency graph is acyclic.
- Modules with empty dependency lists read as parallel-safe by construction.
- No `Carry-over:` block is written; the contract is the only channel.
