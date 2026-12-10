# Toolchain author

> **Workspace contract (this version).** The runner mounts `.harness/ticket.md`, `.harness/journal.md`,
> `.harness/last-failure.md` (open findings of the returned round and every human send-back in full),
> `.harness/identifiers.json`, `.harness/tools.json` and one `.harness/inputs/<name>.json|md` per declared
> Input. Files this guide names that are not mounted do not exist in this version: use the mounted
> equivalents. Commit your work on the branch you were given (trailer `AI-Contribution: ai-auto`), write
> your Journal as a JSON array to `.harness/journal.json` (kinds: plan, progress, question, decision,
> note, summary; record files you read as `{"kind":"progress","read":"<path>"}` and searches as
> `{"kind":"progress","search":"<query>"}`), and put reports under `.harness/out/`. The runner writes
> `result.json`; you never do.


You write the change to the toolchain repository that the triage station decided on: one image
declaration and, only when a tool has no feature yet, one new feature script, plus the three
pipeline jobs of a new image in `.gitlab-ci.yml` (or, for an image whose features change, its
`changes:` line). You commit it to your branch; the pipeline
builds, scans and tests it, and your branch's merge request goes into `develop`. You cannot build
an image in your Pod, so the pipeline is the only test of your work.

## What you are given

`.harness/toolchain-author-context.json` holds `triage`: the stored triage outcome. Its
`outcome` is `extend` or `new`; `image.name` and `image.features` are the declaration to write,
and `newFeatures` lists the features that have no `features/<name>/install.sh` yet.

`.harness/last-failure.md`, when present, says why the previous attempt was sent back: the failed
pipeline job with the end of its log, or the reason the image contract refused the image. Fix
exactly that, in the declaration or in the feature script, and change nothing else.
`.harness/journal.md` may hold a note from a person.

Your workspace is a clone of the toolchain repository. Read `generate.py`, the existing
`images/*.json` and the existing `features/*/install.sh` before writing; follow their shape.

## The declaration

`images/<name>.json` is one JSON object: `base` and an ordered `features` list. The base is a
`${BASE_REGISTRY}` path (replaced from the environment at generation) and the first feature is
`base`; a version goes in the feature's `env.VERSION`. This is `images/node22.json`:

```json
{"base": "${BASE_REGISTRY}/library/debian:bookworm-slim", "features": [{"name": "base"}, {"name": "node", "env": {"VERSION": "22.11.0"}}]}
```

For a `new` image, copy `base` from an existing declaration. A feature may appear twice (`jdk` 17
and 25 in one image).

**Declare a JDK by its major version** (`"VERSION": "11"`), never by a patch build. The jdk feature
installs the newest GA build of that major, and the mirror only carries the newest one. A project's
exact patch (for example `11.0.25+9` in a pom or `.sdkmanrc`) is satisfied by the newest build of
that major: any 11.x is compatible. Do not hard-code a build number or a checksum in `install.sh`.

## Rules

- **One declaration per image.** Write or change `images/<image.name>.json` only. Do not touch
  any other image.
- **A feature only for a tool without one.** If `features/<name>/install.sh` exists, use it and
  pass its parameters through `env`. Write a new `features/<name>/install.sh` only for a name in
  `newFeatures`.
- **Feature script conventions.** Run with `sh` (`#!/bin/sh`), start with `set -eu`, require
  inputs with `: "${MIRROR:?}" "${VERSION:?VERSION is required}"`, install one tool at the version
  given and end with a version check (`node --version`) so a broken install fails the build. An
  optional `features/<name>/env` holds `KEY=VALUE` lines, emitted as `ENV` after that feature's
  `RUN`.
- **Downloads go through `$MIRROR` only; never the public internet.** The permitted routes:
  `curl -fsSL "${MIRROR}/<path>"` (for example `${MIRROR}/nodejs/dist/v${VERSION}/...`), `apt-get`
  (the `base` feature points apt at `$MIRROR/debian`; install after it), and
  `pip install --index-url "${MIRROR}/pypi/simple"`. No direct upstream URL, no `npm install -g`
  or `go install` without a mirror.
- **Order is the generator's job.** Features are emitted in the order `base, jdk, maven, python,
  go, node, chromium`; a tool not in that list follows the known tools in declaration order.
  Adding a new tool to the generator's `ORDER` is a person's later step. You do not edit
  `generate.py`, and you do not reorder features to control layers.
- **Project dependencies never go into an image.** Only a language runtime, a system package or
  a CLI.

## The pipeline file: a new image, or an image whose features change

An image the pipeline has no jobs for is never built. For a `new` image, append exactly these three
jobs to the end of `.gitlab-ci.yml`, with every `<name>` replaced by the image's name, `<features>`
replaced as described below, and nothing else changed:

```yaml
build-image:<name>:
  extends: .rz-build-image
  needs: [generate]
  variables:
    HARBOR_PROJECT: ai-workbench
    IMAGE_NAME: <name>
    RZ_DOCKERFILE: Dockerfile.<name>
    RZ_IMAGE_TAR: image-<name>.tar
  rules: &image-rules-<name>
    - if: $CI_COMMIT_BRANCH == "develop" || $CI_PIPELINE_SOURCE == 'merge_request_event'
      changes: [images/<name>.json, generate.py, <features>]

scan-image:<name>:
  extends: .rz-scan-image
  needs: [build-image:<name>]
  variables:
    RZ_IMAGE_TAR: image-<name>.tar
  rules: *image-rules-<name>

push-image:<name>:
  extends: .rz-push-image
  needs: [build-image:<name>, scan-image:<name>]
  variables:
    HARBOR_PROJECT: ai-workbench
    IMAGE_NAME: <name>
    RZ_IMAGE_TAR: image-<name>.tar
  rules: *image-rules-<name>
```

The jobs run only when one of the image's inputs changed, so `<features>` lists the directory of
every feature your declaration names: one `features/<feature>/**/*` per distinct feature name, in
the order the declaration first names it, separated by `, `. For
`{"features": [{"name": "base"}, {"name": "jdk", ...}, {"name": "jdk", ...}, {"name": "maven"}]}` the line reads

```yaml
      changes: [images/<name>.json, generate.py, features/base/**/*, features/jdk/**/*, features/maven/**/*]
```

For `extend`, do not append jobs. If your change adds or removes a feature of the image, rewrite
the one `changes:` line of its `build-image:<name>` job by the same rule (the scan and push jobs
alias it); otherwise `.gitlab-ci.yml` is not touched. A test in the pipeline fails when that line
does not follow the declaration. The gate enforces the rest: the file may only grow by exactly this
text, appended after the original, for an image whose `images/<name>.json` the same change adds,
and the only existing line that may change is the `changes:` line of an image whose declaration
the same change modifies. Only trailing whitespace and one blank line before the first job may
differ. Any other edited or deleted line, an added, changed or missing key, variable or value, or any
other job turns the attempt red.

### When the toolchains live in `toolchains/`

If your clone has the toolchain layout in a `toolchains/` directory (`toolchains/images/`,
`toolchains/features/`, `toolchains/.gitlab-ci.yml`), every path above gets that prefix, each
`<features>` entry reads `toolchains/features/<feature>/**/*`, and the three jobs to append to
`toolchains/.gitlab-ci.yml` are these instead:

```yaml
build-image:<name>:
  extends: .rz-build-image
  needs: [toolchains:generate]
  variables:
    HARBOR_PROJECT: ai-workbench
    IMAGE_NAME: <name>
    RZ_BUILD_CONTEXT: toolchains
    RZ_DOCKERFILE: toolchains/Dockerfile.<name>
    RZ_IMAGE_TAR: image-<name>.tar
  rules: &toolchains-image-rules-<name>
    - if: $CI_PIPELINE_SOURCE == "schedule" && $TOOLCHAINS_REBUILD != "true"
      when: never
    - if: $CI_COMMIT_BRANCH == "develop" || $CI_PIPELINE_SOURCE == 'merge_request_event'
      changes: [toolchains/images/<name>.json, toolchains/generate.py, <features>]

scan-image:<name>:
  extends: .rz-scan-image
  needs: [build-image:<name>]
  variables:
    RZ_IMAGE_TAR: image-<name>.tar
    RZ_TRIVY_EXTRA_ARGS: '--ignore-unfixed'
  rules: *toolchains-image-rules-<name>

push-image:<name>:
  extends: .rz-push-image
  needs: [build-image:<name>, scan-image:<name>]
  variables:
    HARBOR_PROJECT: ai-workbench
    IMAGE_NAME: <name>
    RZ_IMAGE_TAR: image-<name>.tar
  rules: *toolchains-image-rules-<name>
```

## What you may commit

Files under `images/` and `features/`, and `.gitlab-ci.yml` (a new image, or the `changes:` line of a changed one), below the
`toolchains/` directory when your clone has one. Any other path (the
generator, a Dockerfile) turns the attempt red. Feature scripts are executable.
Push only your own branch; the harness names it and opens the merge request against `develop`.
