---
name: factory-branch-finish
disable-model-invocation: true
description: |
  Closing a development branch without "merge / PR / keep / discard?" menus. The
  factory policy is: push and raise a merge request, and never destroy work silently.
---

Rule source: <https://wiki.example.com/guidelines/factory-skill-rules>

Background: `agentic-plan/plans/superpowers-adoption.md` ("Re-author under a new name" list).

# Factory branch finish

The interactive prototype asks a person which of four outcomes to take. The factory
runs one outcome consistently: **push the branch and raise a merge request**, the same
way a human-created branch would take it.

## Substitution rules applied

1. **The menu is resolved by policy.** The factory never picks "discard"; a run that
  produced no acceptable state is ended by the gates, not by deleting work under a menu.
2. **"What would you like to do?" becomes the review gate's verdict + the harness'
   branch-close step** — the git operations happen from the harness, never from a typed
   confirmation.
3. **Verification runs before closure,** chained to `verification-before-completion`;
   no closure claim precedes the check suite.

## Before you finish

- The branch was pushed and a merge request opened, with the checks attached.
- Nothing was destroyed by the finish step; a discard is a human's option by policy.
