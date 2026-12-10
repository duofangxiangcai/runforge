# Variant registry

The single list of how each base skill maps to its factory variant. A divergence
recorded against no eval result is a change, not an improvement (`UC-SUP-8`).

| Base (`superpowers-content` unless the cell names another source) | Factory variant (`agentkit/plugin/skills`| `agents`) | Rules applied | Upstream commit |
| --- | --- | --- | --- |
| the developer bootstrap | `factory-bootstrap` | S: no chain from a developer message; route from the workspace | `a9eb1043c8cdef05d409984a17c157c25c518bdc` |
| `brainstorming-product` | `factory-brainstorm-product` | Q + A: batched open-questions + review gate; house spec format (UC-SUP-6) | `a9eb1043c8cdef05d409984a17c157c25c518bdc` |
| `brainstorming-technical` | `factory-brainstorm-technical` | Q + A: strategy becomes a cited ruling; section approval becomes the gate | `a9eb1043c8cdef05d409984a17c157c25c518bdc` |
| `design-overview` | `factory-design-overview` | Q + A: cut justified by contract rules; no carry-over channel (UC-SUP-7) | `a9eb1043c8cdef05d409984a17c157c25c518bdc` |
| `brainstorming-phase` | `factory-brainstorm-phase` | Q + S: dependencies replace carry-over as the readiness rule (UC-SUP-7) | `a9eb1043c8cdef05d409984a17c157c25c518bdc` |
| `phase-plan` | `factory-phase-plan` | Q + S: pre-panel check replaces the pause | `a9eb1043c8cdef05d409984a17c157c25c518bdc` |
| `subagent-driven-development` | `factory-module-executor` | minus implementation gate and the two reviewers per task | `a9eb1043c8cdef05d409984a17c157c25c518bdc` |
| `test-driven-development` | `factory-tdd` | A: untestable exception answers the contract (UC-SUP-10) | `a9eb1043c8cdef05d409984a17c157c25c518bdc` |
| `using-git-worktrees` | `factory-worktree` | Q + A: baseline answers failing checks (UC-SUP-3) | `a9eb1043c8cdef05d409984a17c157c25c518bdc` |
| `systematic-debugging` | `factory-debugging` | A: the send-back counter answers the third hypothesis (UC-SUP-3) | `a9eb1043c8cdef05d409984a17c157c25c518bdc` |
| `verification-before-completion` from obra/superpowers v6.4.1 | unchanged name, still interactive | none: it asks nobody, so it is used as is | `5bf4e78011075bcfc0dc295f0724994cd123ee71` |
| `review-gate` | `factory-review-gate` | A: two gates, no skip, gate ids are station ids | `a9eb1043c8cdef05d409984a17c157c25c518bdc` |
| `dispatching-parallel-agents` from obra/superpowers v6.4.1 | unchanged name, still interactive | none: it asks nobody, so it is used as is | `5bf4e78011075bcfc0dc295f0724994cd123ee71` |
| `requesting-code-review` | `factory-code-review` | A: findings as records; reviewer is read-only | `a9eb1043c8cdef05d409984a17c157c25c518bdc` |
| `finishing-a-development-branch` | `factory-branch-finish` | A: push-and-MR policy never discards | `a9eb1043c8cdef05d409984a17c157c25c518bdc` |
| `writing-skills` | `factory-variant-writing` | S + A: divergences recorded against evals (UC-SUP-8) | `a9eb1043c8cdef05d409984a17c157c25c518bdc` |
| module Agent (not an upstream skill) | `plugin/agents/module-agent.md` | the contract answers the exception (UC-SUP-10) | n/a: not an upstream skill |

## Pinning

The `Upstream commit` column is the full sha of the `superpowers-content` commit the variant was
last synced against, or `unknown: <reason>` / `n/a: <reason>`. The sha is never guessed.

The two skills taken unchanged follow `obra/superpowers` v6.4.1 instead (decision of 2026-10-15):
their base cell names that source, and their pin is its commit,
`5bf4e78011075bcfc0dc295f0724994cd123ee71`. That is the text the workbench runner carries;
`superpowers-content` still holds the older v5.1.0 text of both and is deliberately not used for
them.

All 14 factory variants are pinned to `a9eb1043c8cdef05d409984a17c157c25c518bdc`, the upstream
`master` head since 2026-05-21, by the first real sync on 2026-10-15 (WP-41.42, `sync-log.md`). That
sync also reconstructed the origin the reconstruction of 2026-10-08 could not reach: `a9eb104` is
proven for ten variants and inferred for four (plan evidence for two, the snapshot argument for
two; see the sync log). Every
upstream change the evidence leaves possible was reviewed; one was ported (`bf199f6`, into
`factory-phase-plan`), the others are recorded in the sync log with their reasons.

From now on an `unknown` on a factory variant row is a defect, not a state to keep.
`scripts/check-variant-registry.test.js` (run by `node --test`) refuses a cell that is neither a
full sha nor a reasoned `unknown` / `n/a`, a factory skill without exactly one row, a factory
variant whose sha has no `sync-log.md` entry, and a sync entry whose Reviewed by names nobody.

## Loading

All 14 factory skills carry `disable-model-invocation: true` (WP-41.31, H-10, set since 0.3.4), so a
developer session's model never selects them and their descriptions add no standing token cost.
Rejected: a separate runner-only plugin (a second manifest, marketplace entry and version gate to
maintain for the same effect). `scripts/check-factory-variants.test.js` pins the flag.

**Nothing loads the variants today** (verified 2026-10-09). The ai-workbench station run launches
`claude -p <prompt> --output-format stream-json --verbose --allowedTools ... [--model] [--mcp-config]`
(`backend/src/harness/cli/claude-code.adapter.ts`) with no `--plugin-dir`, no `--append-system-prompt`
and no slash command, and the runner image (`backend/runner.Dockerfile`) installs only the Claude Code
CLI, not agentkit. Loading is planned in ai-workbench rollout package WP-41.23 (not started).

What the flag allows, for that package:

- The model cannot invoke the skill through the Skill tool (Claude Code blocks it), and the
  description is removed from the model's context.
- A subagent's `skills:` list cannot preload it (official sub-agents documentation).
- A prompt-initial slash command (`/agentkit:factory-<x>`) is expected to work, but it is not documented
  for headless `claude -p`; smoke-test it on the runner's CLI version (2.1.222) first.
- Inlining the SKILL.md body into the station prompt or `--append-system-prompt` works independently
  of the flag.

So WP-41.23 must use slash invocation (after the smoke test) or inlining, never the Skill tool or
`skills:` preload, and its acceptance should include a real station run showing that the variant
content took effect.

Raising a version implies machinery changed: the registry entry names the change, and
the eval verdict of the pair that triggered it.
