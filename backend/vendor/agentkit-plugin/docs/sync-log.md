# Sync log

One entry per sync of the base skills (`superpowers-content`) into the factory variants, and per
reconstruction of an origin. A sync is a merge-request change like any other, reviewed by the review
gate's panel (`UC-SUP-4` ruling, 2026-09-18); the entry records who reviewed it and which upstream
commit it landed. Newest first. The pinned commit per variant lives in `variant-registry.md`.

| Date | Upstream commit | Variants touched | Reviewed by | Note |
| --- | --- | --- | --- | --- |
| 2026-10-15 | `a9eb1043c8cdef05d409984a17c157c25c518bdc` | all 14 factory variants pinned; text changed: `factory-phase-plan` (`bf199f6` ported) | Malte | First real sync (WP-41.42) against `superpowers-content` `master`, whose head this commit has been since 2026-05-21. Origin reconstructed: proven for ten variants, inferred for four (plan evidence for two, the snapshot argument alone for two; see below). Every upstream change between the earliest origin the evidence allows and this commit was reviewed: one is ported, the others are not, each with its reason below. The two unchanged-name skills (`verification-before-completion`, `dispatching-parallel-agents`) follow `obra/superpowers` v6.4.1, commit `5bf4e78011075bcfc0dc295f0724994cd123ee71`, by decision of 2026-10-15: that is the text the workbench runner carries, it asks nobody, and the registry pins it with its source named. The older v5.1.0 text in `superpowers-content` is deliberately not used for them. The upstream skills with no registry row are listed below as not mirrored. |
| 2026-10-08 | unknown | none | n/a | Reconstruction attempt (WP-41.31, H-08). The 14 variants arrived in one commit, `55bdf8e` (2026-09-18, WP-40.7). No variant header, commit message or document in this repository names an upstream repository, tag or commit, and no `superpowers-content` checkout was reachable from here, so no origin could be reconstructed. Every variant is recorded as `unknown` in `variant-registry.md`. |

## 2026-10-15: origin evidence and the bounded-range review

Upstream history is linear, `master` is its only branch, and its newest commit is `a9eb104`
(2026-05-21), four months before the variants landed in `55bdf8e` (2026-09-18). For every base skill
the text at `a9eb104` is identical to the text since the commit in the third column, so any origin in
that range has the same text.

| Variant | Base skill | Base text unchanged since | Evidence in the variant |
| --- | --- | --- | --- |
| `factory-brainstorm-technical` | `brainstorming-technical` | `a9eb104` | the strategy list (bottom-up, top-down, outside-in, vertical slice) and the Implementation strategy section exist only from `a9eb104` |
| `factory-brainstorm-product` | `brainstorming-product` | `8a700d9` (only version) | `evals/fixtures/variant-pair/brainstorm-product/interactive.md` is byte-identical to the base (blob `53d6056`) |
| `factory-brainstorm-phase` | `brainstorming-phase` | `088c75c` (only version) | one version exists |
| `factory-design-overview` | `design-overview` | `81868d3` | drops the `Carry-over:` blocks and keeps the idempotency refusal, both from `830fb0d`; `81868d3` changed only the description |
| `factory-bootstrap` | `using-superpowers-content` | `fac314c` | none specific |
| `factory-phase-plan` | `phase-plan` | `bf199f6` | none specific (the scope-check pause it replaces exists since `91b8a5f`) |
| `factory-review-gate` | `review-gate` | `bf2ae13` | none specific (the `/gate-skip` exit exists since `3b385e5`) |
| `factory-module-executor` | `subagent-driven-development` | `2ce6c74` (only version) | one version exists (imported from superpowers v5.1.0) |
| `factory-tdd` | `test-driven-development` | `2ce6c74` (only version) | one version exists |
| `factory-worktree` | `using-git-worktrees` | `2ce6c74` (only version) | one version exists |
| `factory-debugging` | `systematic-debugging` | `2ce6c74` (only version) | one version exists |
| `factory-code-review` | `requesting-code-review` | `2ce6c74` (only version) | one version exists |
| `factory-branch-finish` | `finishing-a-development-branch` | `2ce6c74` (only version) | one version exists |
| `factory-variant-writing` | `writing-skills` | `2ce6c74` (only version) | one version exists |

So the origin text is proven for ten variants and inferred for four:

- `factory-design-overview` and `factory-phase-plan`: their own text bounds the origin only at
  `830fb0d` and at the base's first version. The plan every variant cites as its Background,
  `agentic-plan/plans/superpowers-adoption.md` (last changed `378e076`, 2026-07-31), names the
  implementation-strategy question as the substitution for station 1, whose skills are
  `brainstorming-technical`, `design-overview`, `brainstorming-phase` and `phase-plan` (skill map,
  station 1 row). That question exists upstream only from `a9eb104`, so the station-1 bases the plan
  was written from date from 2026-05-21 or later.
- `factory-bootstrap` and `factory-review-gate`: the plan's evidence does not cover them. Their
  `a9eb104` rests on the snapshot argument alone: all 14 variants landed in `55bdf8e`, and one of
  them proves the snapshot contained `a9eb104`.

Open question for the developer: the author of `55bdf8e` can confirm or refute the snapshot
argument. Nothing in this entry depends on it: the upstream changes inside every bounded range were
reviewed as if the origin were the earliest commit the evidence allows.

- `design-overview` `81868d3` (the description names the chain to `brainstorming-phase 1`): not
  ported; the factory routes by station through `factory-bootstrap`, never by a skill's chain target.
- `using-superpowers-content` `81f4046`, `f1d5b8b`, `fac314c` (the `phase-execute` wrapper, the
  trivial-ticket guidance, the `brainstorming-phase` trigger rows and `/brainstorm-phase`): not
  ported; all route the developer chain from a user message, which the factory bootstrap's rule S
  replaces, and its station list already names `factory-brainstorm-phase`.
- `phase-plan` `8eae22e` (adds the helper `scripts/status-from-phases.sh` and its fixture): not
  ported; a helper script of the interactive phase index, with no factory counterpart.
- `phase-plan` `81f4046` (chain to `phase-execute` instead of `executing-plans`): not ported; the
  factory has no `phase-execute`, station 2 runs `factory-module-executor`.
- `phase-plan` `bf199f6` (the plan reads `phase-N-brainstorm.md`, implements its interfaces, answers
  each of its open questions with a task or marks it still open, and G2 reads the brainstorm):
  **ported** into `factory-phase-plan`. The factory replaces the hand-off file, not the obligation:
  `factory-brainstorm-phase` turns the interfaces into the contract's `Exposes` column (`UC-SUP-7`),
  and station 1 writes plan and contract in one pass. That settles where the brainstorm lives, but
  nothing in the variant made the plan implement the `Exposes` row or account for every open
  question, and doing so contradicts no factory rule. "Marked still open" becomes an `ESCALATION`
  line under the plan's `## Open facts`, at the level the station 1 guide assigns. The port has no
  eval result yet, so it is recorded as a change, not an improvement (`UC-SUP-8`).
- `review-gate` `384fca6`, `3ff91b5`, `2389ff6` (the interactive panel's reviewer prompts, verdict
  parser and gate-artifact writer): not ported; the factory panel's reviewers and its verdict fold
  live in the harness (rule A, "verdicts fold in code").
- `review-gate` `bf2ae13` (the G3 contract): not ported; the factory keeps two gates and has no G3.

Not mirrored, on purpose: the upstream skills with no row in `variant-registry.md`.

- `phase-retro` (and the rewind it drives): no station runs it; the factory has no rewind, and the
  level 2 clarification back to station 1 replaces the redo signal (`UC-SUP-7` ruling, 2026-09-18).
- `phase-execute` and `executing-plans`: station 2's executor is `subagent-driven-development`, for
  its fresh subagent per task (`superpowers-adoption.md`, skill map, station 2 row), so the executor
  that `phase-execute` wraps has no factory counterpart.
- `receiving-code-review`: no factory counterpart.

## How to add an entry

1. Run the sync against a named upstream commit; write that full sha in the second column.
2. List every pin the sync moves, mark the ones whose base text changed, and update their
   `Upstream commit` cell in `variant-registry.md` in the same merge request.
3. Name the reviewer from the review gate's panel. A sync with no reviewer is not merged;
   `scripts/check-variant-registry.test.js` stays red until the Reviewed by cell names one.
