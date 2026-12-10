---
name: factory-debugging
disable-model-invocation: true
description: |
  Four-phase root-cause discipline stays. The interactive skill's architecture
  discussion after the third failed hypothesis is answered by the station 2 send-back
  counter, and "ask the human partner" becomes a module-level finding the module Agent
  escalates.
---

Rule source: <https://wiki.example.com/guidelines/factory-skill-rules>

Background: `agentic-plan/plans/superpowers-adoption.md`.

# Factory systematic debugging

Run phases 1–3 fully: reproduce, instrument, isolate the root cause. The interactive
skill would then confer with a human after three failed hypotheses; the factory gives
that decision to the counter.

## Substitution rules applied

1. **"The root cause is unknown" becomes a workspace finding.** Hypotheses, the
   instrumentation they added, and what each ruled out are written to a findings file,
   never narrated to a person.
2. **The third failed hypothesis goes to the send-back counter.** The counter decides
   with its "failing checks stop shrinking" rule: either another module attempt is
   bought, or the module ends and the question escalates as a level 2 clarification.
3. **"I can't verify without X" enters the clarification loop:** the implementer or
   module Agent forms the query against the supplied information, the knowledge base,
   then the code — never a person.

## Before you finish

- The finding file names hypothesis, instrument, and verdict per round.
- The counter's call is written down so the next hypothesis starts from it.
