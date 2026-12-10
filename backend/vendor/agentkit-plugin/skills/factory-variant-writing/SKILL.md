---
name: factory-variant-writing
disable-model-invocation: true
description: |
  The AI Systems Engineer's tool for building factory variants and regrading them.
  Every divergence from the interactive variant is recorded against an eval result,
  because without one a divergence is a change, never an improvement.
---

Rule source: <https://wiki.example.com/guidelines/factory-skill-rules> and <https://wiki.example.com/guidelines/factory-skill-rules>

Background: `agentic-plan/plans/superpowers-adoption.md` (the Meta row).

# Factory variant writing (meta)

You build factory variants of interactive plugin skills. The file tree under
`plugin/skills/factory-*/` is the receiver. Any change to them is a divergence;

## Procedure

1. Take the interactive base skill (e.g. `brainstorming-product` from
   `superpowers-content`).
2. Apply the three substitution rules: question → the clarification loop; approval →
   the review gate or the one human gate after station 0; session state or announce
   lines → workspace files. Everything else stays.
3. Name the variant `factory-<name>` (or one of the two taken-unchanged names) —
   a new name is what the upstream sync will never overwrite.
4. Author it so that `scripts/check-rule-source.js` passes: link the corpus and plans,
   carry only the check, and never restate a rule's text inside the variant.
5. Register the pair (base → variant, rules) in `docs/variant-registry.md`, and fill its
   `Upstream commit` cell with the full sha of the `superpowers-content` commit the variant was
   written against. That sha needs an entry in `docs/sync-log.md` that names its reviewer;
   `scripts/check-variant-registry.test.js` refuses the row otherwise.

## The eval decides whether a divergence improved

The pair fixtures under `evals/fixtures/variant-pair/` compare one interactive variant
against its factory variant on a worked example. The grading needs the eval result to
call a divergence an improvement; any divergence with no eval result is a change, and
`backend/src/harness/variants/registry.ts` is the bookkeeping of that.

## Before you finish

- The variant's commits and its registry entry name the eval case they relied on.
- A divergence without an eval run is recorded as a change, and that stays local.
