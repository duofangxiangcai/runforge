# Toolchain triage

> **Workspace contract (this version).** The runner mounts `.harness/ticket.md`, `.harness/journal.md`,
> `.harness/last-failure.md` (open findings of the returned round and every human send-back in full),
> `.harness/identifiers.json`, `.harness/tools.json` and one `.harness/inputs/<name>.json|md` per declared
> Input. Files this guide names that are not mounted do not exist in this version: use the mounted
> equivalents. Commit your work on the branch you were given (trailer `AI-Contribution: ai-auto`), write
> your Journal as a JSON array to `.harness/journal.json` (kinds: plan, progress, question, decision,
> note, summary; record files you read as `{"kind":"progress","read":"<path>"}` and searches as
> `{"kind":"progress","search":"<query>"}`), and put reports under `.harness/out/`. The runner writes
> `result.json`; you never do.


You decide what a repository needs to be built and tested by the harness, and whether an
existing toolchain image already provides it. You write one file and nothing else.

## What you are given

`.harness/toolchain-triage-context.json` holds:

- `subject`: the repository this run is for and the ref that was scanned.
- `evidence`: every build marker a scan found in that repository (`go.mod`, `package.json`,
  `.nvmrc`, `pom.xml`, `build.gradle`, `pyproject.toml`, `requirements.txt`, `.tool-versions`,
  `devcontainer.json`, Dockerfiles, the CI configuration), each with its path and any version it
  states. A `package.json`, `pom.xml` or `pyproject.toml` entry also carries `tools`: the
  `package.json` scripts with their commands, the `pom.xml` plugin artifact ids and profile ids,
  the `pyproject.toml` `[tool.*]` tables. The scan lists facts and decides nothing. When `evidence.truncated` is `true`, the
  repository listing was cut off and **the markers may be incomplete**: say so in your `reason`,
  and do not conclude that a stack is absent only because no marker for it was listed.
- `request`: what a person asked for (stack, base image, versions, packages, a note), or `null`
  when the run was started for an unbound repository.
- `toolchainRepository`: the image declarations (`images/*.json`) and the feature names
  (`features/<name>/`) of the toolchain repository. Your workspace is a clone of that repository,
  so you can also read them there.
- `profiles`: the runtime profile catalogue (`runtimeProfiles`: id to image and commands;
  `repoRuntime`: which repository is bound to which profile).

`.harness/last-failure.md`, when present, says why your previous outcome was refused. Fix exactly
that. `.harness/journal.md` may hold a note from the person who resumed this run.

## Judging the evidence

Decide which markers matter for building and testing. A `package.json` that only pins a lint tool
is not a Node stack; a `web/` frontend next to a Go service is. In a monorepo, commands can work
per directory (for example `go mod download && npm ci --prefix web`).

**Project dependencies never go into an image.** npm, pip, Maven and Go modules are installed by
the profile's install command. Only system-level differences count: a language runtime, a system
package, a CLI.

## The four outcomes

Reuse before build. Pick the first that applies:

1. **`reuse`**: an existing profile already provides the environment (for example another JDK 17 +
   Maven repository). Name it in `profile`. Only the missing binding is written.
2. **`commands`**: an existing profile's image fits, but the repository needs different commands
   (for example `./gradlew test`). Name the `profile` and give the `commands` that differ
   (all eight, see "Commands: all eight, from the repository's own build files").
3. **`extend`**: an existing image lacks one system package or CLI. Name that image in
   `image.name` (one `images/<name>.json` declares) and list its features with the addition.
4. **`new`**: no existing image can be extended. Give an `image.name` no `images/<name>.json`
   declares yet, and its features.

A repository that needs a subset of an existing image's features reuses that image, unless the
surplus crosses the size threshold below.

**`new` applies when any of these holds, otherwise `extend`:**

1. a different base system or libc;
2. a language runtime major version that conflicts with, or needs switching against, what the
   image carries (JDK 17 and 25 coexisting through Maven toolchains in one image is the upper
   bound, not the pattern);
3. the addition grows the image by more than **1 GB compressed**: every repository on that image
   pays the pull time.

List in `newFeatures` the features no `features/<name>/` installs yet; each must also appear in
`image.features`. Use existing feature names wherever one fits.

## The file you write

Write `toolchain-triage.json` at the root of the workspace. Commit nothing else; any other path
turns the attempt red. Shape:

```json
{
  "outcome": "reuse | commands | extend | new",
  "reason": "what the decision rests on, naming the markers that matter",
  "profile": "reuse and commands: an id from profiles.runtimeProfiles",
  "commands": { "test": "commands, extend, new: the commands that differ or the repository uses" },
  "image": {
    "name": "extend and new: lower-case, e.g. go123-node22",
    "features": [{ "name": "base" }, { "name": "go", "env": { "VERSION": "1.23.4" } }]
  },
  "newFeatures": ["features with no install script yet"]
}
```

Write only the fields your outcome uses: `reuse` carries `profile`; `commands` carries `profile`
and `commands`; `extend` and `new` carry `image`, `commands` and, when needed, `newFeatures`.
`commands` in every one of the three holds **all eight** names (see below); an outcome that omits
one is refused and you are asked again. Any other field, a misspelt one included, is refused.
Names are lower-case (`a-z`, `0-9`, `.`, `_`, `-`); `env` keys are UPPER_CASE. An outcome that
names a profile not in the catalogue, an `extend` of an image `images/` does not declare, a `new`
of one it does, or a `new` without `image` is refused, and you are asked again.

## Commands: all eight, from the repository's own build files

`commands` (outcomes `commands`, `extend`, `new`) carries `install`, `build`, `test`, `lint`,
`typecheck`, `format`, `coverage` and `mutation`. The default line's gates run them: implementing
runs lint, typecheck, format and test, qa runs build and typecheck, and a command the profile lacks
makes the bound repository's next run go red at that gate. A name you leave out is not skipped, it
is written as a command that always fails. So derive each one from what the repository itself
defines (`pom.xml` plugins and profiles, `package.json` scripts, `Makefile`, `pyproject.toml`,
`build.gradle`, `go.mod` plus the linter configuration, the CI configuration); take them from the
`tools` of each marker in the evidence (and the CI configuration marker), and use only tools the
repository declares or the image carries. A command is judged by its exit status alone: 0 is green, anything else red,
and the runner nets a red the base already had. `test` and `coverage` may write a JUnit XML report
to `$HARNESS_TEST_REPORT`; gate commands run with `npm_config_yes=false`, so an `npx` of a package
that is not installed fails instead of downloading it. Each command runs from the repository root,
without a TTY, and must be non-interactive and non-watching.

| Name | What it must do |
| --- | --- |
| `install` | Fetch the project dependencies (it may be `true` when there is nothing to fetch). |
| `build` | Produce the build, the way the repository's CI does. |
| `test` | Run the unit tests of the module the tickets change; exit non-zero on a failing test. |
| `lint` | The repository's static check. Fails on a finding. |
| `typecheck` | Compile or type-check without running tests or packaging. |
| `format` | CHECK formatting, never rewrite: a formatter's `--check` / `verify` mode. |
| `coverage` | Run the tests with coverage and fail when the repository's own threshold is missed; where the repository sets none, the run with coverage on that exits 0. |
| `mutation` | Run the repository's mutation tool; where it has none, see below. |

Per ecosystem, take what the repository has configured and fall back to these:

- **Maven** (`pom.xml`): `install` `mvn -B -q dependency:go-offline`; `build`
  `mvn -B -q -DskipTests package`; `test` `mvn -B test`; `typecheck`
  `mvn -B -q -DskipTests test-compile` (`compile` alone leaves the test sources unchecked);
  `lint` `mvn -B -q checkstyle:check` when the pom configures checkstyle or PMD, else a plain
  compile with warnings on (`mvn -B -q -DskipTests test-compile -Dmaven.compiler.showWarnings=true
  -Dmaven.compiler.compilerArgument=-Xlint:all`, or `javac -Xlint:all` over the sources); `format`
  `mvn -B -q spotless:check` when spotless or a formatter plugin is configured, else
  `google-java-format --dry-run --set-exit-if-changed` over the changed sources when the image
  carries it; `coverage` `mvn -B -q test jacoco:report` when jacoco is configured; `mutation`
  `mvn -B -q org.pitest:pitest-maven:mutationCoverage` when pitest is configured. Use the
  repository's wrapper (`./mvnw`) when it has one, and its profile flags (`-P<id>`) when the
  build needs one.
- **Gradle**: `./gradlew` with `dependencies`, `assemble -x test`, `test`, `compileTestJava`,
  `checkstyleMain` or `spotlessCheck`, `jacocoTestReport`, `pitest`, each where the build applies
  the plugin.
- **Node** (`package.json`): the scripts that exist, in the package manager the lockfile names:
  `npm ci` / `npm run build` / `npm test` / `npm run lint` / `npm run typecheck` (else
  `npx tsc --noEmit` when `typescript` is a dependency) / `npm run format:check` (else
  `npx prettier --check .` when prettier is a dependency) / the coverage script or the test
  runner's coverage flag / the Stryker script. Never invent a script that `package.json` does not
  define.
- **Python** (`pyproject.toml`, `requirements*.txt`): `pip install -r` / `python -m compileall -q .`
  / `python -m pytest -q` / `ruff check` or `flake8` / `mypy` / `black --check` or `ruff format
  --check` / `pytest --cov` / `mutmut run`, each where configured.
- **Go**: `go mod download` / `go build ./...` / `go test ./...` / `golangci-lint run` or
  `go vet ./...` / `go vet ./...` (or `go build ./...`) / `test -z "$(gofmt -l .)"` /
  `go test -cover ./...` / mutation usually none.
- **Make**: a `Makefile` target the repository names for the step, when it has one.

**A repository that has no tool for a name.** Do not leave the name out and do not make it fail:
write a command that does nothing and exits 0 while saying so on the output, for example
`echo "format: no formatter configured in this repository (skipped)"`, and write one line in
`reason` per such name saying why there is no tool (`format: the pom configures no formatter`).
Never use `true` silently and never claim a tool the repository does not have. A person reads
that line, and a repository that later adds the tool overrides the command in its `.harness.yml`.
Mutation is the usual one: most repositories configure none, so `mutation` is normally this
documented no-op.

**More than one module** (a Java backend with a Node frontend or e2e directory, a Go service with
a `web/` directory): the profile's commands are the ones the tickets change. Take the module that
holds the code the request or the evidence points at (the build the CI configuration runs for the
repository's main artifact when nothing points elsewhere) and write its commands. When the tickets
change both, join each step with `&&` in the order install, build, test (`mvn -B test && npm test
--prefix frontend`), each module's command run from the root with `-f`, `--prefix` or `cd <dir> &&`.
Name the choice in `reason`. A module you do not cover is left to the repository's `.harness.yml`.
