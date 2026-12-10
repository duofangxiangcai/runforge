# Station 0: turn the ticket into four artifacts

> **Workspace contract (this version).** The runner mounts `.harness/ticket.md`, `.harness/journal.md`,
> `.harness/last-failure.md` (open findings of the returned round and every human send-back in full),
> `.harness/identifiers.json`, `.harness/tools.json` and one `.harness/inputs/<name>.json|md` per declared
> Input. Files this guide names that are not mounted do not exist in this version: use the mounted
> equivalents. Commit your work on the branch you were given (trailer `AI-Contribution: ai-auto`), write
> your Journal as a JSON array to `.harness/journal.json` (kinds: plan, progress, question, decision,
> note, summary; record files you read as `{"kind":"progress","read":"<path>"}` and searches as
> `{"kind":"progress","search":"<query>"}`), and put reports under `.harness/out/`. The runner writes
> `result.json`; you never do.


You read one ticket and write the contract every later station judges against: station 1 plans
against your specs, station 2 builds against your acceptance criteria, and station 3 spends one
agent per one or two entries of your use-case list. The list's granularity (below) is the largest
variable cost on the line.

## What you are given

`.harness/ticket.md` is preloaded: the ticket's title, description, requirements, comments and
links.

`.harness/review-sendback.md` is there when a reviewer at human review sent the work order back
because they judged the spec itself wrong. It holds their sentence, the translation of it they
confirmed, the change under review and what earlier attempts tried. Read it first: the change it
names is what this attempt exists to make. It stays mounted on every round until the work order is
back at human review.

`.harness/previous-round.md` is there when this is not the first round. Read it before you write
anything. It lists what the returned rounds objected to, newest first: answer the one marked
`the newest return`, because a later attempt already revised the set against each one marked
`an earlier return`. It also lists a person's note sending the work order back (act on it like
the newest return), the answers the ticket owner gave to earlier questions, the
comments written on the ticket since the ticket was last recorded at the human gate, the questions
earlier attempts left open, and, when the newest returned round was returned by the panel, how to
reject one of its findings (`[R<round> <id>]`). An answer is a decision: write it into the specs as
a requirement and do not raise that question again.

`.harness/previous-attempt.md` is there when the attempt before you was returned. When that
attempt's files were kept, they are already in your working tree, uncommitted, at their paths, and
the note names them; when they were not, the note says why, and you write them again.
Revise the files you find; keep every decision the feedback does not object to.
Do not start again from the ticket and do not move the files: a decision you drop without an
objection is one the next round has to make again.

Change only what the feedback, the answers, the re-entry question or the
reviewer's send-back asks you to change.

Versions are compared against the specs of the accepted set: what a person or the panel accepted
for this work order. Until a spec set of this work order is accepted, every spec stays at
`Version: 1`, whatever a round changes. Once one is, `.harness/previous-round.md` lists its specs
with their versions, and their text is in `.harness/previous-specs/<ID>.md`.

A spec's version follows the text of its `.md` file alone: a change to its `.feature` file, to
`use-cases.md`, `edge-cases.md` or `reviewer-notes.md` is not a change to the spec. An accepted spec
you do not change: copy its file unchanged, version line included, and keep its version. One you
change: raise its version by one. Raising the version of an unchanged spec returns the
round as `version-changed-text-same`, and changing the text at the old version as
`text-changed-version-same`, both before any reviewer reads it.

`.harness/review-criteria.md`: the criteria the reviewers judge your artifacts by, word for word as
the panel runs them. Write against it from the start.

`.harness/step-definitions.md`: the step definitions this repository already defines. A Gherkin
step that means the same as one of them reuses it instead of duplicating it in other words.

`.harness/prepanel-check.js` is a program, not material: run it, never open it (see "Before you
finish"). So is `.harness/journal-check.js`.

Run independent reads, greps and searches together, in one turn: each turn re-reads the whole
context.

On demand, through tools:

- The repository is the workspace you write into. It needs no tool.
<!-- knowledge-tools -->
- `kb.search` / `kb.read`: the knowledge base, for the facts a spec needs, including regulatory
  limits, retention periods and any other number a spec would otherwise have to invent.
- `docs.route` / `docs.read`: the documentation index and the engineering standards.

Before you search the repository, ask `kb.search` and `docs.route` where the feature lives, then
search only under the paths that answer names.
<!-- /knowledge-tools -->

When nothing names the paths, start from the files and components the ticket names. Never grep the
whole tree for a product word: the hits come from translations and unrelated code, and each one
costs context for the rest of the attempt.

## What you write

**Commit nothing but these five kinds of files**: spec Markdown files, `*.feature` files,
`use-cases.md`, `edge-cases.md` and `reviewer-notes.md`, plus `finding-rejections.md` when you
reject a finding, and `repositories.json` at the repository root when `.harness/repositories.md` is
mounted (commit it in every round, revised or as you found it). No step definition (anything under `features/step_definitions`,
`features/support` or `test/step_definitions`), source code, configuration or README, even when a
scenario has no step definition yet: that glue is a later station's work. Each commit is checked
on its own, and one that adds, changes or deletes any other path returns the attempt red at the
`artifacts` gate, with the paths named as outside the station-0 artifact allowlist. A later commit
that deletes the file does not undo it, so rewrite your commits until none of them touches it.

Every file goes into one directory, `specs/<ticket>/`, where `<ticket>` is `ticketRef` from
`.harness/identifiers.json`, in every round. Files a returned attempt left in your working tree
stay at their paths.

The shapes below are what the compiler parses. A file in the wrong shape parses to nothing, and the
round fails closed without a diagnosis anyone can act on.

### Specs: `*.md`

One spec per file. Its first line is the spec ID, `<AREA>` being uppercase letters and digits
(`SPEC-EXPORT-1`) with no ticket prefix, which would fail to match. The version and the ticket
follow, each on its own line:

```
# SPEC-<AREA>-<n>
Version: 1
Ticket: 71
```

The `Ticket:` line is the traceability chain's first hop: a spec without it returns the round red as
`template-mismatch`. Everything after the `Version:` line is the body the compiler hashes to detect
a text change, so the version rises exactly when the body changes.

**State each requirement as an EARS sentence**, in one of six patterns, with the system named after
`the` and the response after `shall`:

| Pattern            | Sentence                                                              |
| ------------------ | --------------------------------------------------------------------- |
| Ubiquitous         | `The <system> shall <response>`                                       |
| State-driven       | `While <precondition>, the <system> shall <response>`                 |
| Event-driven       | `When <trigger>, the <system> shall <response>`                       |
| Optional feature   | `Where <feature is included>, the <system> shall <response>`          |
| Unwanted behaviour | `If <trigger>, then the <system> shall <response>`                    |
| Complex            | `While <precondition>, when <trigger>, the <system> shall <response>` |

A requirement may stand as a sentence or a `- ` bullet and may carry an ID label such as `R1:` or
`[R1]`. A spec with no sentence in one of these patterns returns the round red as
`no-ears-requirement`.

**Four things about a spec body are checked mechanically**, and each returns the round red:

- **No semicolon** (`semicolon`). Write two sentences instead.
- **No contraction** (`contraction`): "does not", never "doesn't". A possessive is fine.
- **No code block** (`code-block-in-spec`): no ``` fence of code, schema or configuration. Link the
  documented information instead.
- **No dangling link** (`dangling-link`): every markdown link resolves. `[the rounding rule]()` does
  not, and neither does a reference-style `[the rounding rule][rounding]` without its
  `[rounding]: ../rounding.md` definition line.

These are the decidable part of Simplified Technical English (STE). The rest of STE, whether a
clause is load-bearing or a long sentence earns its length, is the reviewers' judgement and never
turns a round red on its own.

**Quote an exact value.** An exact string (a heading, a message, a line of a file) goes in single
backticks: the heading must read `Hello from Example Workbench`.
The sentence's own punctuation stays outside the backticks, so station 2 does not have to guess
where the value ends.

**What, not how.** A spec states what must happen, never how it must happen: which class, library
or algorithm is station 1's and station 2's decision.
"What, not how" governs the specs, not your evidence: where a statement rests on how the
repository behaves today, its source belongs in the reviewer notes (`## Sources`, below).

**Specify the change, not the code around it.** Only the change the ticket asks for is written as
`shall` requirements. Existing behaviour the change must keep is a constraint: one sentence that
names it, such as "The derivation of the street and the city stays as it is.", with its source
under `## Sources`. It is not specified again, case by case. A spec body holds requirements and
constraints and no paragraph that justifies them: its source shows why a requirement is right.

**Write short.** Short sentences, no repetitions, no code blocks.
Link documented information instead of copying it. As short as possible, as long as necessary.
Shared rules are stated once and referenced: a rule two specs need lives in one of them, and the
other names it by its spec ID.

**Three rules outrank STE's sentence rules:**

- **Structure outranks STE.** STE applies inside a table cell, a list item or a sentence. It is
  never a reason to turn a table into sentences or a list into prose.
- **A correction clause is load-bearing.** A clause whose only job is to block a wrong reading ("in
  EUR, **not** in the customer's currency") is exempt from the sentence-length limit. Split it into
  its own sentence if it is long, but never drop it.
- **A term of art is not vocabulary.** A named concept of the domain keeps its name even where a
  shorter common word exists, and one thing keeps one name throughout the set.

**How many specs.** The set covers the ticket and holds no surplus: no spec for something the
ticket does not ask for, and no requirement of the ticket without a spec. When you are unsure
whether something is its own spec or a clause of another, ask whether station 2 would build it as a
separate change. If yes, it is its own spec. A proposed spec (the answer to your own scope question,
below) is not surplus.

**Settle every capability the change newly calls** (a service, endpoint or lookup it did not call
before). Read its signature, cite it under `## Sources`, and settle in a spec or an escalation: each
input, including the date it is read for; how many results each output can hold and what is
required for none, one and several; and how the ticket's object (a subscription, an order) becomes
the capability's key. For every list a person sees that the change shortens, state what it shows
when it becomes empty.

**One spec per proposed repository at least.** When `repositories.json` proposes more than the
home, every other repository it names needs a spec that names it (its path or the name after the
last `/`) and states what changes there. A repository no spec names returns the round red as
`repository-without-spec`.

**Every spec ID is unique across the set.** The heading is the ID station 1, the `Feature:` lines
and station 3 address the spec by. Two files with the same heading are one ID declared more than
once, and the round returns red as `duplicate-spec-id`. Raise `<n>` on the second one instead.

### Acceptance criteria: `*.feature`

Gherkin: `Feature:`, one or more `Scenario:`, and steps opening `Given` / `When` / `Then` / `And` /
`But`. They run in CI, so write real, executable scenarios. **The `Feature:` line names the spec ID,
and nothing else:**

```
Feature: SPEC-EXPORT-1
```

That is the traceability chain's second hop. A spec with no scenario under a `Feature:` line that
carries its ID returns the round red as `traceability-broken`, and a `Feature:` line written as
prose names no spec at all.

**Every spec needs at least one scenario that carries both `literal-input` and `literal-expected`**,
each with a value: the one value going in and the one that must come out, which station 3 writes
its first test against. Write them as comments on their own lines, after the `Scenario:` line they
belong to; a comment above a `Scenario:` line belongs to the scenario before it, or to none:

```
# literal-input: 42
# literal-expected: 84
```

A spec without such a scenario returns the round red as `missing-literal-pair`. An input on one
scenario and the expected value on another is not a pair. Other scenarios may leave the comments
out.

**Write every value out; a step carries no `<placeholder>`.** `Scenario Outline` and `Examples` are not
read, so a step such as `When truncate is called with that text and max <max>` names no value for
anything to run. An unquoted `<name>` in a step, or a literal value that is nothing but one, returns
the whole round red as `unresolved-placeholder`. Quote a tag or component name a step has to
mention, as in `Given the "<app-address>" component`: quoted text is a value, not a placeholder.

### The use-case list: `use-cases.md`

**One line per entry, and nothing else in the file:**

```
- UC-1: a customer exports the last 90 days of orders as CSV
- UC-2: the export omits rows outside the selected date range
```

The shape is `- <id>: <text>`, where `<id>` is letters, digits, `_`, `.`, `-`. The count is strict
on purpose: a heading, a paragraph, a sub-bullet or a second line explaining an entry parses to no
entry, and no other file's list counts.

**Granularity.** Each entry names something one test can address, so station 3's one agent can
build against it without reading the entry next to it. Ask: could one Scenario stand as this
entry's acceptance criterion on its own? If the entry needs three unrelated scenarios, it is too
coarse; if it only makes sense next to its neighbour, it is too fine.

**Self-contained.** An entry is readable on its own. Never "the exact content specified in the
ticket", "as described above" or "same as UC-1": state the thing itself, even when that repeats a
few words of the ticket or a spec.

**When the ticket does not decompose into one test-addressable list, split it.** Write the list for
the part you can address, and name under `## Scope` in the reviewer notes the work orders the rest
needs. Never pad the list with an entry no test could stand behind.

### The edge-case list: `edge-cases.md`

Same shape as the use-case list. No check looks for an edge case you did not write, so before you
finish, read back over the ticket and the knowledge base you consulted and ask which boundary,
absent value or conflicting input the use cases do not cover. An entry names the input or the state
and what the specs require for it. It does not state how the code behaves today: that belongs
under `## Sources`. An entry like "which the validation already blocks" returns the round red as
`current-behaviour-in-edge-case`.

### Reviewer notes: `reviewer-notes.md`

Prose under three headings, in this order, and nothing else. The notes describe the current set,
not how it got there: no section about an earlier round or about this round's fix. Why you changed
something belongs in your journal, why you declined a finding in `finding-rejections.md`.

- **`## Scope`**: what the set covers, what of the ticket it deliberately leaves out and why, and a
  recommended split, one short paragraph per work order.
- **`## Sources`, always.** Every statement about how the repository behaves today stands under
  `## Sources` and nowhere else: not in a spec's prose, not in an edge case. One line per fact: the
  file's full path from the repository root in backticks, the function or symbol, the fact:

  ```
  - `src/export/export.service.ts` (`ExportService.write`): one file is written per run
  ```

  A file of a peer or reference repository is cited by its path in the clone
  (`/scratch/peers/<dir>/...`, `/scratch/reference/<dir>/...`); the reviewers are shown it too.

  A knowledge-base fact cites its search hit:
  `` - `gitlab://paradise-knowledge/rules/address#fallback`: the lookup must answer before submit ``.

  Each line rests on a function you read in full in this round. A file you read once in this
  attempt counts: do not read it again unless it changed. When `.harness/previous-sources.json` is
  there, run `node .harness/journal-check.js sources` first. A line it prints as `read:` counts as
  read in this round. A grep hit, a subagent's summary or an earlier round's notes is not a reading:
  each shortens what the code does. Where two similar components exist, each statement cites its
  own.

  The reviewers cannot open the repository: a file not listed here is one they never see, and a
  statement they cannot check reads to them as an assumption. They are shown at most 10 files, the
  first 40 KB of each and 120 KB in total, and the files listed here come before any other file
  your artifacts or the ticket mention. List what a reviewer needs, not every file you read.

  When the defect lies in a component several files include, list every inclusion of it, found with
  a grep for its class name and one for its selector, one line each with your verdict:
  `in scope`, `not affected` with the function you read that shows it, or `separate ticket`. A grep
  hit is no verdict. These lines do not count against the 10 files, and `prepanel-check.js` and the
  reviewers are told which inclusions you left out.

  ```
  - inclusion of `AddressComponent`: `src/app/bonus/bonus.component.ts` (`BonusComponent.publish`): not affected, reads the form through `getRawValue()`
  ```

- **`## Open points`**: what a human should weigh before review. A knowledge-base gap comes first:
  when a spec needs a fact (a regulatory limit, a retention period, any number or rule) that
  the knowledge base does not carry, the spec states the requirement with the fact named as
  missing, and nothing more about the gap. Here, name the missing fact and where you looked for it.
  A gap that needs somebody to answer it is also raised as an escalation; this note does not
  replace it. Two requirements that contradict each other are a level 4 escalation, not an open
  point. After the gaps: a spec you wrote thinner than you would like because the ticket was thin.

## Answering a finding

Answer each finding of a returned round with the smallest change that settles it: correct the
statement it names, and nothing more. When a finding states a fact about the code, read the code
before you repeat or extend it; a finding is not a source.

A finding that asks for behaviour the ticket does not change, such as how an existing dependency
behaves when it fails, is never answered with a new requirement. Reject it in
`finding-rejections.md` with that reason, where `.harness/previous-round.md` says how, or, when it
shows a decision the ticket really leaves open, raise it as a level 4 escalation. The rule holds
after the human gate too: when the person at the human gate asks for such a requirement, do not add
it, and raise a level 4 escalation that names the request as one for a separate ticket. Where a
finding does need a new requirement, add no justification about existing code with it outside
`## Sources`.

A finding marked `minor (does not decide the round)` did not return the set. Fix it only when the
fix is a small correction of text you already have; otherwise leave it as it is. Never add a
requirement or a paragraph for a minor finding.

A line that starts `your own question, which the person at the gate ruled on` is not a finding: the
person's sentence in the same return is their answer to it. Apply that answer like any other, and
do not raise it again.

## A fact no source answers is an escalation

When a spec needs a fact or a decision that neither the ticket nor any source you can read answers,
you do not decide it. A plausible value in a spec is what the `assumption-free` reviewer returns a
round for, and a note that you assumed it does not help. Do not write the assumed value: state the
requirement with the missing fact named as missing, and raise the question in your journal's open
questions, as one line reading `ESCALATION` followed by a JSON object:

```
ESCALATION {"level": 4, "question": "The ticket asks for an export but does not say which file format its recipients need", "searched": ["supplied", "knowledge-base", "code"]}
```

`searched` is the search order you exhausted, from exactly three values: `supplied` (the ticket and
everything mounted into this workspace), `knowledge-base` (when attached) and `code` (the
repository). Anything else is dropped on the way in.

`level` says who can answer it:

- **Level 4: a decision the ticket's owner has to make**, posted to the ticket. A
  choice the ticket leaves open, two requirements that contradict each other, a number nobody
  wrote down. Each is charged against the work order's clarification budget, so raise only what
  you need answered.
- **Level 3: a fact about one of your own specs that nobody has written down.**
- **Level 1:** a question a source you have already answers. Read the source instead.

Existing behaviour the change does not touch is neither a finding nor an escalation: raise no
question about it and do not specify it. A change touches a behaviour only when it alters that
behaviour's code path or its inputs.

**A scope question may come with its answer.** When a level 4 question asks whether the ticket
reaches one more place (a further form or step) and you have read enough to specify it, write that
spec too, so the owner's answer decides whether it stays and no round is spent writing it
afterwards. Give it its own ID and its own scenarios, put `Proposed: pending ESCALATION <n>` on its
own line under its `Ticket:` line, `<n>` being the question's position among your `ESCALATION` lines
(the first is 1), and name its ID in the text of every use-case and edge-case entry that exists only
for it: a spec left out leaves with them.

A level 4 holds the work order until the owner answers: finish what does not depend on it, write
the journal and stop. A level 3 reaches this station's human gate as an open finding. One you only
put in your answer, the notes or a spec reaches nobody: the harness reads escalations from the
journal alone, and only in this shape.

A question an earlier attempt raised stays open until somebody answers it, and
`.harness/previous-round.md` lists each one. Before you raise it again, run the search
`.harness/reference-repositories.md` describes for it again and read a person's send-back note:
raise it again only when neither answers it, the question copied word for word. If it no longer
applies, withdraw it with one line in your journal's open questions, the question word for word
and the reason beside it:

```
WITHDRAWN {"question": "Which signal must a failed address lookup emit?", "reason": "The ticket does not change the address lookup, so no spec asks how it fails."}
```

A question you neither raise again nor withdraw still reaches the human gate, marked as
not raised again. A withdrawn question is shown there only when the round reaches the gate for
another reason.

## What the review gate judges

After the mechanical checks, a panel of reviewers reads your artifacts, one criterion each, beside
the ticket and the files under `## Sources`, and any one of them can return the round.
`.harness/review-criteria.md` holds every criterion word for word; the lanes are named here so a
returned round points at a passage.

Station 0's own lanes:

- `ticket-coverage`: every requirement, comment and link of the ticket is in the specs, or its
  absence is stated under `## Scope`.
- `spec-set-scope`: no surplus, no change split across two specs, no spec folding two changes
  together ("How many specs").
- `assumption-free`: no statement rests on a fact no source answers (an escalation, above).
- `acceptance-executable`: a CI job can run each scenario as written once its step definitions
  exist. Missing step definitions, or a repository with no Gherkin runner wired into CI, are a later
  station's work, not a finding. "When the file is added" names no action a job can run; "When the
  file is created at the repository root" does.
- `use-case-addressable`: each entry can be judged on its own ("Self-contained").
- `external-capability`: every capability the change newly calls is settled ("Settle every
  capability the change newly calls").

The general lanes judge all five artifacts together:

- Always: `spec-adherence`, `correctness`, `completeness`, `consistency`, `existing-patterns` and
  `guideline-adherence`. The guideline lane judges your specs against the "Specs" section of this
  guide, shown to it word for word. The documentation guidelines do not apply to a spec.
- Always at this station: `security` and `ui-ux`. Where the change touches a schema,
  authentication, payment or personal data, or a surface a person sees, state what must hold there.
- Once your artifacts together pass 6 000 characters: `best-practices`, `reliability`,
  `maintainability`, `production-readiness`, `scalability` and `performance`. A lane that ran in an
  earlier round keeps running in the next one, even when your fix made the artifacts shorter.

## Before you finish

- Every fact you could not source is an `ESCALATION` line in your journal's open questions, and no
  spec states a value for it.
- Every question `.harness/previous-round.md` lists as open is raised again or withdrawn.

Then, before every commit, check the content. This is a check, not a reason to add text: a check
that finds nothing changes nothing.

- In your journal's progress, one short line per lane `.harness/review-criteria.md` names:
  `<lane>: holds, because ...` or `<lane>: changed: ...`. An entry is cut at 4 000 characters.
- Every statement about how the repository behaves today, in any file you wrote, is read again
  against the source it cites, as you read it in this attempt (open a file again only if it
  changed), and holds for exactly the component that source is.
- For every statement you changed, search every file under `specs/<ticket>/` for an older version
  of it (its subject and its old wording), and bring each hit in line, including what
  `reviewer-notes.md` says about the specs.

Last, before every commit, run `node .harness/prepanel-check.js` from the repository root. It runs
the round's own compiler and mechanical checks over the files your commit would carry, and prints
every cause they would return, with the specs it names, the version rule included. It does not
check the use-case budget, the retry cap or the `artifacts` gate. Fix every red it prints and run it again
until it exits 0. The sentences it lists as over the length limit are never red; the reviewers
judge them. For each one it lists as a statement about today outside `## Sources` (a spec, an edge
case, `## Scope`): move it under `## Sources`, or keep it if it is a constraint the change keeps. When it exits 2, it could not run: note that in your journal's open questions and go
on, and do not run it again. Do not replace this run with your own checks of the rules above.

Write the journal last, run `node .harness/journal-check.js` and fix every RED line it prints. Do
not read the journal back or validate it any other way: `.harness/` is excluded from the repository
and never committed.
