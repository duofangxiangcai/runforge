---
name: factory-worktree
disable-model-invocation: true
description: |
  Provisioning an isolated workspace without asking. The interactive skill reports a
  failing baseline and asks whether to proceed; the harness answers that with the
  recorded baseline, and a red baseline does not stop the run.
---

Rule source: <https://wiki.example.com/guidelines/factory-skill-rules>

Background: `agentic-plan/plans/superpowers-adoption.md` ("Take with substitution rules").

# Factory worktree

The interactive prototype wants a yes/no when the baseline check fails, and a yes/no
before making a worktree. Both become a harness call.

## Substitution rules applied

1. **Baseline answers with the recorded baseline.** Every run starts from a known
   baseline (the commit the work order branched from); a check that was red at that
   baseline is read as known, and the run proceeds. A check that went red inside the
   module is the module's own problem.
2. **Workspace provisioning is a policy, not a question.** The harness declares the
   workspace shape (worktree, sandbox policy) at dispatch; the implementer reads the
   mounted workspace, never asks.
3. **The "report to the user" stage becomes workspace files.** The baseline comparator
   writes its verdict into the run's workspace; nobody narrates it in chat.

## Before you finish

- The "started red" check is recorded as known at the baseline.
- In-place work is never chosen because a person had to say yes; sandbox policy
  governs that.
