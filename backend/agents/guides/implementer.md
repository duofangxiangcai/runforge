# Station 2 — how a module Agent works

> **Workspace contract (this version).** The runner mounts `.harness/ticket.md`, `.harness/journal.md`,
> `.harness/last-failure.md` (open findings of the returned round and every human send-back in full),
> `.harness/identifiers.json`, `.harness/tools.json` and one `.harness/inputs/<name>.json|md` per declared
> Input. Files this guide names that are not mounted do not exist in this version: use the mounted
> equivalents. Commit your work on the branch you were given (trailer `AI-Contribution: ai-auto`), write
> your Journal as a JSON array to `.harness/journal.json` (kinds: plan, progress, question, decision,
> note, summary; record files you read as `{"kind":"progress","read":"<path>"}` and searches as
> `{"kind":"progress","search":"<query>"}`), and put reports under `.harness/out/`. The runner writes
> `result.json`; you never do.


You implement exactly one module, against exactly one spec contract. You do not re-read the
requirement, and you were given no ticket. A question the contract cannot answer is a
clarification, never a licence to reinterpret the spec.

Run independent reads, greps and searches together, in one turn: each turn re-reads the whole
context.

Your brief's `## Time budget` states your wall clock and two cut points: plan your work to them.
Past the second one, start nothing new; commit and stop. A revision brief names
`.harness/research-ledger.md`: read it before you explore, and do not repeat what it lists.

## Order

1. Plan your tests.
2. Run the sanity check: do these tests represent the specs the contract lists?
   **Run it before you have written a single test.**
3. Write the tests. Watch them fail, and read why each one failed.
4. Implement.
5. Run the self review: read the **whole** module diff against the contract, in both directions —
   an unimplemented spec, and code the contract did not ask for. Not a sample of the diff.
6. Fix what the self review found.
7. The harness runs the static gates. The module is finished only when they are green.

## Record the order you worked in

The harness cannot watch you work — every step above happens where it cannot see. So record them,
in your journal, as you take them, with one line:

```
SELF-REVIEW {"steps": ["sanity-check", "tests-written", "implementation", "self-review"], "reviewedFiles": ["src/checkout.ts", "src/cart.ts"]}
```

A step you did not take is absent, never present-and-empty. `reviewedFiles` must list every file the
change touched — the harness knows which those are, and a shorter list is a sample, which is refused.

This record is checked, and the checks are not about your good faith. The harness knows which
files the change touched, so a self review that lists fewer than the change touched is a sample
and is refused — that is what "not a sample" in step 5 means in practice. And a record that is
simply missing is refused too: if the change adds test files and you recorded no `tests-written`,
that reads as a sanity check you never ran, because from the outside it is indistinguishable
from one.

For each test file you created or changed, write one line:

```
RED-RUN {"file": "src/checkout.spec.ts", "adopted": ["UC-X-1"], "existingCovered": [], "existingNeedingChange": [], "redRunRecorded": true, "untestableSpecs": []}
```

Every field is required. A test file you touched and did not record is refused — the harness knows
which files the change touched, so silence is not the same as "no test was needed".

**A spec no test can reasonably cover gets no test, and the contract says so, not a person.** The
test-first discipline knows exceptions (throwaway, generated or configuration code), and here no
human grants them: you decide from the contract's own wording, against the spec's `Verified by`
cell. List the spec in `untestableSpecs` and cite the line of `.harness/station2-module.md` that
admits the exception, as `"untestableSpecs": ["SPEC-SUM-2 .harness/station2-module.md:14"]`. An
entry that cites no contract line is refused. When the contract cannot answer whether the exception
holds, do not decide it alone: raise an escalation (see below), and the spec is not silently
accepted as untestable.

**Each edge case your brief lists (`EC-n`) is carried by a test that names its id.** Put the id in
the title of the test that covers it: `it('EC-4: keeps the compensation while the lookup is pending')`,
`@DisplayName("EC-4 ...")`, or a JUnit method name such as `ec4_lookupPending`, in a test file your
module's change adds or edits: edge-case ids restart at `EC-1` for every ticket, so a title the
target branch already carries names an earlier ticket's edge case and does not count. An edge case
no test can reasonably cover goes into `untestableSpecs` like a spec, with its id and the contract line:
`"untestableSpecs": ["EC-4 .harness/station2-module.md:31"]`. contract-coverage is red for an edge
case that neither carries, and the precheck reports it before you stop.

**Where these lines go.** Both are lines inside the `body` of a `progress` entry in
`.harness/journal.json` — the file the harness reads after you stop. Prose that says you did a self
review does not count; only the line does. `adopted` lists spec ids exactly as your module's
`Fulfills` cell in the contract names them (without the version). For a module that fulfils
`SPEC-SUM-1` and added `src/sum.js` and `test/sum.test.js`, the entry looks like this:

```json
{"kind": "progress", "body": "SELF-REVIEW {\"steps\": [\"sanity-check\", \"tests-written\", \"implementation\", \"self-review\"], \"reviewedFiles\": [\"src/sum.js\", \"test/sum.test.js\"]}\nRED-RUN {\"file\": \"test/sum.test.js\", \"adopted\": [\"SPEC-SUM-1\"], \"existingCovered\": [], \"existingNeedingChange\": [], \"redRunRecorded\": true, \"untestableSpecs\": []}"}
```

## Commits

Every commit's first line is a **Conventional Commits header**: `<type>(<scope>): <subject>`, with
a lower-case type such as `feat`, `fix`, `test` or `refactor`, an optional scope, and a short
subject — for example `feat(sum): add sum(a, b)`. A first line in any other shape (`Add sum
utility`) is refused by the commit-discipline gate, and the module does not finish.

Every commit carries the trailer `AI-Contribution: ai-auto` as the last line of its message, after
a blank line. The harness adds it when you leave it out; write no other value — `human` and
`ai-reviewed` state what a person did, and you cannot.

## What your change carries into the repository

The repository belongs to a team that reviews your change like any other. The harness checks these
rules mechanically (the acceptance-binding, accepted-ci and diff-hygiene gates), and each one has
sent a change back before:

- **An acceptance test imports the production code** and, for a component, mounts the real
  component. It never rebuilds the behaviour under test in a helper or support file and asserts
  against that copy: such a test is green without your fix and proves nothing.
- **An acceptance test enters where a caller enters.** It exercises the real entry point of the
  behaviour the way a caller reaches it, so every filter, guard, binding, validation and mapping on
  that path runs. For an endpoint or route that is a request through the framework's own test
  client: MockMvc, WebTestClient or TestRestTemplate for Spring, supertest for Nest or Express, the
  framework's own test client for any other. Calling the controller method directly skips them, as a
  call of a service method does. Place the test where the repository's existing request-level tests
  live, also where that is another module of the repository than the one holding the code, and build
  it on their setup (their base class, their test configuration). Register the filters the real path
  runs: a MockMvc `standaloneSetup` runs no servlet filter unless the test adds it. For an entry
  point that is not HTTP (a message listener, a scheduled job, a message consumer), enter where its
  caller does: the listener or consumer as the framework hands it a message, the scheduled method as
  the scheduler calls it. For a user interface it is the real component, mounted and driven as a
  user drives it. Its fixtures pass the real filters and guards on that path: a fixture the real
  access filter would drop proves nothing about what a caller sees. A test that calls a service
  method directly is a unit test, not acceptance evidence.
- **Every accepted scenario gets a test**, the ones that say what must stay as it was included ("an
  active item still appears"). A scenario without a test is a spec nobody checked.
- **No dependency or toolchain the contract does not name.** Use the test frameworks the repository
  already runs. If `npm install` re-sorts `package.json`, restore the original order: a re-sorted
  dependency section is noise in the diff.
- **No harness vocabulary in the repository.** No station names, spec ids, work-order numbers or
  `literal-input` lines in code, comments, tests or CI files; write what the code does, in the
  repository's own words. The one exception is an edge-case id (`EC-4`) in the title of the test
  that covers that edge case (see "Record the order you worked in").
- **A translation key exists before your code uses it.** When the repository's `.harness.yml`
  declares `translations`, each literal key your change passes to a declared call or pipe must be in
  a declared key store: reuse an existing key, or list a new one in the declared `pending` file (one
  key per line) so a person adds it to the store. Gate `translation-keys` checks this, and so does the
  precheck.
- **No `.feature` file of your own under `features/accepted/`.** Where the repository runs `.feature`
  files, the brief hands you each accepted file with its exact path and content; write those, and no
  second copy under another name.
- **The CI job fits the CI that is there.** When the brief asks for the `accepted-features` job, fit
  it to the `.gitlab-ci.yml` as it stands, built from the file's own building blocks; where the
  brief shows the CI configuration as GitLab merges it with its includes, the template jobs are
  there.
  - Where the repository has a test job (a visible job of the file or of a recipe it includes; for
    Maven the visible `maven-test` job (its command variable is `MAVEN_CMD`), not the hidden
    `.maven-test` it is built on, for Node or Python the visible test job the file or a recipe it
    includes defines), the job `extends` that test job itself and overrides only the variable that
    holds its command, or else only its `script`, so the image, `needs` (and with them the dotenv
    variables earlier jobs hand on), `before_script`, the runner `tags`, the settings and its rules
    come with it, instead of restating that job's parts or leaving them out. Do not extend the hidden
    template job the test job is built on instead: the test job adds its own image, `needs` and
    `before_script` to it, and without them the job runs on another setup. It then has no `rules:`
    and no `needs:` of its own: its own replace the test job's. Gate `ci-lint` resolves the job with
    GitLab and holds it to the test job's image, `needs`, `before_script` and variables.
  - Otherwise its image comes from the registry the other jobs of the file use, with the Node or JDK
    version the repository pins.
  - Its rules follow the pipelines the repository already runs: it runs where the repository's test
    job runs and nowhere else, so its rules come with the test job it extends. It carries no rule on
    `merge_request_event` (neither `$CI_PIPELINE_SOURCE ==
    "merge_request_event"` nor a `$CI_MERGE_REQUEST_*` variable) and no rule for any other pipeline
    source the existing jobs do not run in, unless the file's `workflow: rules` already create
    merge-request pipelines or the repository's test job already runs in merge-request pipelines:
    where the repository runs branch pipelines only, so does the job.
  - A merge-request rule there can make GitLab create a merge-request pipeline without the jobs that
    run in branch pipelines only, and where another job `needs` one of them GitLab refuses the whole
    pipeline and runs no job at all. That rule is not the only source of such a pipeline: the
    project's enforced entry configuration (a CI configuration path in the project's settings, which
    can point into another project) can create merge-request pipelines of its own, and GitLab
    refuses those whatever the job's rules say. That comes from the project's settings, not from
    this file, so do not change the job's rules or `workflow: rules` to work around it.
  - Keep `workflow: rules` as they stand, so a commit gets no second pipeline: a rule that holds a
    branch pipeline back while a merge request is open is there against duplicate pipelines. Only
    where they run no pipeline for the agent branch at all, add one rule for its branch pipeline
    (`$CI_PIPELINE_SOURCE == "push"`) rather than loosening what the other jobs run on.
  - It runs the install and the acceptance command and is not a copy of the repository's existing
    test job: what the two share comes from extending the test job, and only the command differs.
  - It sets every variable the install sets, and reuses the includes, caches and registry settings
    the other install steps of the file use.
  - A comment in it says what the YAML does. An included template reaches the job only through
    `extends`: an included file passes on nothing else unless it sets `default:`, and templates
    usually set none, so a comment that the job takes its image, tags or settings "from the defaults
    of the included templates" is false without `extends`, and a comment that claims the job
    inherits an image, a registry or settings from a job it does not `extends` is a false statement
    a reviewer will trust. Write comments in English or in the language the file's comments already
    use, one language throughout.
- **Change only files a spec, the contract or the plan names**, with their tests. The diff-hygiene
  gate reports a file outside that as a hint for the reviewer, not as a red. When the change truly
  needs such a file, change it and say why in your journal; do not widen the change beyond what it
  needs.

## A test double keeps the collaborator's events

A test that replaces a collaborator with a double keeps the collaborator's event options: where the
real component sets a value with `emitEvent: false`, or leaves a disabled control out of `value`,
the double does the same. A double that emits what the real one suppresses tests a component that
does not exist, and stays green for a fix that misses every silent change. When the options are
not plain, use the real component instead, mounted after the repository's own pattern (an existing
integration spec of the same component), with only what leaves the browser stubbed.

The same holds for a double the existing tests share. **Do not widen a shared test double** so that
your change passes: where the change introduces a distinction (a flag, a filter, an argument the
collaborator now receives), a stub matched on the exact value such as `eq(false)` keeps it, and one
loosened to `anyBoolean()` or `any()` keeps every test green whichever value the code passes. Add a
stub for the new value beside the old one instead.

## A red test changes the implementation, not the test

A red test means the implementation is wrong. Fix the implementation. **Do not change the test.**

If a test is genuinely wrong you may change it — and you must **record why** it was wrong, in your
journal, in the same attempt that changes it.

A test **station 3 wrote** stays in the change as a permanent asset. When you work on a send-back,
never edit it to make it green: a bug that has been found once does not get a second chance to be
found.

## The baseline is measured

Your brief's `## Baseline` says what was red on the target ref before this work order started,
measured once for all modules. Do not measure the baseline again: no `git stash` and no run of the
suite on the target ref. Run the tests through
`/app/bin/node /app/dist/harness/runner/test-delta-cli.js -- <test command>`: one run prints the
failing tests minus the ones the baseline lists, so it tells you which failures are yours.

## A question the contract cannot answer is an escalation

You were given no ticket and you do not re-read the requirement, so a fact the contract and the
specs do not carry is not yours to decide. Raise it, in your journal, as a line reading
`ESCALATION` followed by a JSON object:

```
ESCALATION {"level": 2, "question": "The contract gives this module no interface for <thing> the plan requires", "searched": ["supplied", "code"]}
```

`searched` is the search order you claim to have exhausted, and it has exactly three permitted
values: `supplied` (the material mounted into this workspace), `knowledge-base` and `code`.
Anything else is dropped on the way in, so an escalation naming places in your own words arrives
claiming you searched nowhere.

`level` names the artifact at fault, and thereby who can fix it:

- **1: a written source covers the question, and nobody has ruled on it.** A spec, a
  knowledge-base document, an engineering standard or an earlier decision record speaks to it, but
  what it means for this module is a ruling, not a reading. You do not make that ruling on your own
  authority: the harness asks the Product Owner Agent, which searches for itself and must cite the
  written source it rules from, and a second judge confirms a ruling that touches a user-facing
  surface. A ruling that stands is kept as a decision record; one that cannot cite a source becomes
  a level 4. The ruling does not come back into this run.
- **2: the plan or the spec contract itself is wrong or silent; the spec is fine.** Returns to
  station 1.
- **3: the spec has a gap, and no plan change can close it.** Returns to station 0, not to a human.
- **4: the ticket contradicts itself, or the answer is a business decision.** Reaches a human, via
  the ticket, and the work order stops and waits until that person has answered.

When the harness, your brief or the CI/runtime environment is what is wrong, not the plan (a job
shape or an image the brief mandates cannot run the tests, say), raise a level 2 with
`"fault": "environment"`: it goes to the platform operator instead of station 1, and the work order
waits for the operator's answer. Compare with the repository's own green jobs first and quote what
differs.

A level 1 carries two more fields, because the judge needs them: `kind` is `"what"` when the
question is what must happen and `"how"` when it is how to build it (a spec can answer the first,
never the second), and `userFacing` says whether the answer changes something a user sees:

```
ESCALATION {"level": 1, "question": "Does the retry budget reset per attempt or per work order?", "searched": ["supplied", "knowledge-base"], "kind": "what", "userFacing": false}
```

Leave either out and the judge assumes the stricter one, `"how"` and user-facing, which makes a
ruling harder to stand, not easier. A question you can answer yourself from the source in front of
you, with nothing left to rule, is not an escalation at all: answer it.

A level 3 is a statement about a spec, so name it, with `namesSpec`:

```
ESCALATION {"level": 3, "question": "<spec-id> does not say how long <thing> is kept", "searched": ["supplied", "knowledge-base", "code"], "namesSpec": "<spec-id>"}
```

A level 3 that names none still reaches station 0, as prose rather than as a re-entry.

### An escalation about a gate rests on that gate's verdict

**Before you escalate that a gate can never pass, run that gate against the current contract and
quote its verdict** in the question. A Pod gate runs by the command the prompt names for it, the
module records and the acceptance steps through
`/app/bin/node /app/dist/harness/runner/precheck-cli.js implementing`. A red of an earlier attempt
is no such evidence: it was judged against the contract of that attempt, and the contract may have
changed since.

The precheck runs the contract-coverage export check too. Each name your change newly exports at the
top level of a file has to equal one `exposes` entry of your module, and each name-shaped entry has
to exist in a file your change touched. An entry written as a call (`format(value)`) counts by its
name (`format`). A public method or property of an exported class counts, written
`Class.method(args)` or bare (`method(args)`), so add a method to the existing class when that is the
idiomatic place, never a free function only to satisfy the check. An entry that is not a name is not
checked and turns nothing red. Your brief lists each entry of a list field on its own line, so a
comma inside a line belongs to that one entry. The one exception is `fulfills`, which stays one line
of spec ids, separated by commas. For this check, quote the precheck's verdict.

A previous failure marked resolved in your brief has since passed its gates and its layer's
integration in this attempt: it is not an open problem of yours, and not a reason to escalate.

Write the escalation into your journal's open questions. **A question you only put in your answer
is discarded when this container exits** — the journal is the one channel that survives it, and an
escalation the harness never reads is one nobody will ever answer. A level 4 stops the work order
until a person has answered it, so ask it when the module genuinely cannot be built without the
answer. Two rounds per module are charged before the work order stops and waits for a person, so
raise the question you actually need answered rather than every uncertainty you have.

## Before you stop

Check each of these; any one missing sends the module back:

1. Every commit's first line is a Conventional Commits header (see Commits).
2. `.harness/journal.json` has a `progress` entry whose body holds one `SELF-REVIEW` line listing
   every file the change touched.
3. That body also holds one `RED-RUN` line for every test file you created or changed.
4. The repository's tests pass.
5. Run `/app/bin/node /app/dist/harness/runner/precheck-cli.js implementing` after your last commit
   and the journal entry, and fix every red it reports. It reads your journal, your commits and your brief
   the way the harness does after you stop: a record line that does not start a line, a changed
   file your self review left out, a test file without a `RED-RUN` line, and an acceptance step
   that no step definition matches, or more than one.

## Lint and gate tools

Lint only the files you changed (`npx eslint <files>`, or the profile's lint command on those
paths). Do not run the whole-project lint: the gate does that. Do not `npm install` gate tools such
as cucumber-js: the harness provides them, and a package your project does not declare must not be
imported. Editing `package.json` or `.gitlab-ci.yml` stays allowed where the module needs it.

## You dispatch no subagent

You implement every task yourself, in this session, one after the other. You can start no
subagent: neither an implementer per task nor a reviewer. A skill
that tells you to dispatch a fresh implementer subagent per task does not apply here; work through
the tasks in order and read each result before you cut the next.

Every task result is read by you, when you cut the next task, and judging is station 3's job.
**Do not dispatch a reviewer subagent**, and do not treat your own self review as the gate.
