---
name: factory-module-executor
disable-model-invocation: true
description: |
  The plan's fresh-implementer-per-task executor. Interactive
  `subagent-driven-development` keeps its per-phase implementation gate and two
  reviewer subagents; the factory variant drops both, because the module Agent reads
  each implementer's result itself, and the gate budget is the station's own.
---

Rule source: <https://wiki.example.com/guidelines/factory-skill-rules>

Background: `agentic-plan/plans/superpowers-adoption.md` (station 2 row).

# Factory module executor

The executor exists for one reason: each task runs under a **fresh implementer
subagent**, so no task inherits the previous one's assumptions. The interactive
prototype wraps that with a per-implementation gate and a pair of reviewers per task;
the factory keeps neither.

## What the factory drops

- **The per-phase implementation gate.** Station 2 deliberately keeps only the cheap
  half: the module Agent's self review and the static gates. Adding the panel here
  costs a whole second gate for the risk profile of a module.
- **The two reviewer subagents per task.** The module Agent reads the result itself
  anyway when it cuts the next task, so the readers would duplicate each other.

## What stays

- Fresh implementer subagent per task, dispatched through
  `dispatching-parallel-agents` where tasks are independent.
- The plan's `- [ ]` checkboxes as the durable state; no session todo lists.
- A blocker is a workspace finding (see `factory-debugging`), never a chat whisper.

## Before you finish

- Every task has an implementer agent started for it, and the module Agent read that
  implementer's result before dispatching the next task.
- No panel iteration budget was spent at station 2.
- Plan ticks land on disk; a run restart resumes from plan state alone.
