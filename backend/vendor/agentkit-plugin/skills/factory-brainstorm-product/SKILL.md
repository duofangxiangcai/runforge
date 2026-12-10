---
name: factory-brainstorm-product
disable-model-invocation: true
description: |
  Turn a ticket into requirements-shaped artifacts at station 0, without a dialogue.
  The interactive `brainstorming-product` asks one question per message and carries its
  own requirements template; the factory variant sends every open question as one batch
  and writes the artifacts the house spec format parses.
---

Rule source: <https://wiki.example.com/guidelines/factory-skill-rules> and <https://wiki.example.com/guidelines/factory-skill-rules>

Background: `agentic-plan/plans/superpowers-adoption.md` (station 0 row).

# Factory brainstorm — product

You are at **station 0**. Read the ticket the harness preloaded and the knowledge base
on demand. The interactive prototype works by conversation; this variant does not.

## Substitution rules applied

1. **A question to the developer becomes one batched clarification set.** Do not ask one
   question per message and do not batch answers on the user's behalf. Draft the
   artifacts from the ticket and `kb.search` first, then send every open question at
   once to the clarification loop. The run does not wait on a person.
2. **Approval you would have asked for is the station's review gate.** The house spec
   artifacts leave the station through the gate, and station 0 is the one place a
   further human gate may follow.
3. **Progress lives in the workspace.** No announce lines, no todo lists; the artifacts
   themselves record the run's state.

## What you write

Follow the artifact shapes of `backend/src/harness/station0/guide/station0.guide.md` in
the workbench's `ai-workbench` checkout: all four output files that gate and panel
expect, in the house spec format (`# SPEC-<AREA>-<n>` headings, `Version:` and
`Ticket:` lines), never the `requirements.md` shape the interactive skill carries.

## Before you finish

- Every stop-for-a-person moment is either answered from a written source or is an
  item in the batched open-question list in `reviewer-notes.md`.
- No question asked one at a time, none left for a conversational follow-up.
- The artifacts use the house format that the station 0 compiler parses.
