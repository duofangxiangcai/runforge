---
name: factory-tdd
disable-model-invocation: true
description: |
  RED-GREEN-REFACTOR stays. The interactive skill's "ask your human partner" exception
  for untestable classes becomes the module Agent answering from the spec contract, and
  the further "stop and discuss" at the third failed hypothesis becomes a mechanical
  send-back counter.
---

Rule source: <https://wiki.example.com/guidelines/factory-skill-rules> and <https://wiki.example.com/guidelines/factory-skill-rules>

Background: `agentic-plan/plans/superpowers-adoption.md` (the "Take with substitution rules" list).

# Factory test-driven development

The discipline is unchanged: no production code preceded by no failing test, and the
sanity check is the module Agent's work, not the implementer's. Only the stop points
change.

## The untestable-spec exception

The interactive skill marks classes "throwaway / generated / configuration" as
exceptions **behind a human's permission**. Here the module Agent decides from the
workspace's `contract.md`: a spec that no test can reasonably cover is evaluated
against the module's declared `Verified by` column, and the exception is admitted by
the contract's wording rather than by a person. When the contract cannot answer, the
module Agent enters the clarification loop; the exception is not silently accepted.

## Failed fixes stop mechanically

The interactive skill says "after the third failed hypothesis, stop and discuss". The
factory answers with the station 2 send-back counter: the counter counts the failed
rounds and either allows another module attempt or ends the module, charged against
the module's round budget (`UC-CLAR-8`). A human is not on that path.

## Before you finish

- The RED step ran and is committed; the GREEN step follows it.
- The exception, when used, names the contract line that permits it.
- After a send-back, the next cycle reads the counter's verdict, not a chat summary.
