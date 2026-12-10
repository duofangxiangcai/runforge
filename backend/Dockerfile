# Build context is `backend/` (docker build -f backend/Dockerfile backend/).
# syntax=docker/dockerfile:1

# ---- deps + build --------------------------------------------------------
# Alpine, not bookworm-slim: the Foundation gate is `trivy image --severity CRITICAL,HIGH
# --exit-code 1` BEFORE the Harbor push (gitlab/ci/build-image.yml), and Debian bookworm carries
# CRITICAL/HIGH findings for which Debian ships no fix at all — no tag bump and no targeted
# `apt-get install` clears them, so the gate can never go green on that base. The 0 CRITICAL/HIGH
# measurement behind this choice was taken on Alpine 3.23; node:22-alpine ships Alpine 3.24, so
# `apk upgrade` stays. Both stages move together: node_modules is copied from the build stage, so
# the two stages must share the same libc.
#
# Node 22, not 20: src/core/tls/extra-ca.ts imports `getCACertificates`/`setDefaultCACertificates`
# from node:tls, neither of which exists before Node 22. On node:20-alpine the container threw
# `TypeError: getCACertificates is not a function` at bootstrap and crash-looped — but only once
# EXTRA_CA_CERT_FILE was set, because the throwing default argument is evaluated lazily, which is
# why staging never showed it. backend/runner.Dockerfile was already on Node 22.
FROM node:22-alpine AS build
WORKDIR /app

# ONE copy, ONE RUN for install + compile + prune. kaniko snapshots the whole filesystem after every
# RUN/COPY and keeps that state in memory; with `npm ci` (800 packages) in its own layer the next RUN
# (tsc) started on top of that snapshot and the job was OOM-killed ("Killed", exit 137, job 35408).
# One layer means one snapshot, taken after the heavy processes have exited.
COPY . .
# The `test -f` lines are gates, not decoration. tsc places the entrypoint wherever the inferred rootDir
# lands, so a file added outside src/ can silently move it to dist/src/main.js — the build still
# goes green and the container dies on start, in the cluster, where the reason is least visible.
# dist/packs/workflows/default.yaml is the built-in workflow WFR loads from dist at boot
# (engine/wfr/wfr.module.ts DEFAULT_BUILTIN_DIR); it reaches dist only through nest-cli.json `assets`.
RUN set -eu; \
    npm ci; \
    npm run build; \
    test -f dist/main.js; \
    test -f dist/packs/workflows/default.yaml; \
    test -f agents/registry.yaml; \
    npm prune --omit=dev; \
    npm cache clean --force

# ---- runtime ---------------------------------------------------------------
FROM node:22-alpine AS runtime
ENV NODE_ENV=production \
    PORT=3001

# `apk upgrade` picks up the alpine-release/libcrypto3/libssl3/ca-certificates rebuilds that the
# pinned base image predates. git is not decoration: LocalWorktreeWorkspace/workspace-seed shell out
# to `git worktree`/`git bundle` inside THIS container, and the previous Debian base shipped no git
# either, so those calls died with ENOENT. ripgrep is for opencode's grep/glob tools, which otherwise
# download rg from github.com on first use.
RUN apk upgrade --no-cache \
 && apk add --no-cache git ca-certificates ripgrep

# The npm CLI's OWN vendored node_modules under /usr/local/lib/node_modules/npm/ — not the
# application tree — is where this image's npm-ecosystem findings come from; nothing in
# backend/package-lock.json reaches them, so `overrides` in package.json cannot fix them.
#
# npm 11.19.0 (not `latest`): npm 12 installs on Node 22, so the engines constraint that used to
# rule it out no longer applies and the pin now rests on the findings alone. npm 12 clears
# sigstore, glob, minimatch and cross-spawn, but its newest release still vendors tar 7.5.19,
# brace-expansion 5.0.7 and ip-address 10.2.0, all three CRITICAL/HIGH with a fix published
# upstream and no npm release carrying it. npm cannot be deleted from this image the
# way a pure web runtime would: LocalWorktreeWorkspace.exec() runs harness gate commands (`npm ci`,
# `npm test`) inside this container.
#
# So the four fixed tarballs (undici 6.27.0→6.29.1, CVE-2026-19534, CVE-2026-109383,
# CVE-2026-109869 and CVE-2026-87018, is the fourth) are unpacked over npm's vendored copies.
# `npm install` INSIDE npm's
# own tree does not work (its package.json references the unpublished `@npmcli/docs` workspace and
# the install aborts with E404), hence `npm pack` + `tar -x`. All four are same-major bumps
# (7.5.19→7.5.21, 5.0.7→5.0.11, 10.2.0→10.3.1, 6.27.0→6.29.1). After the swap `npm --version` proves
# npm still loads, and the trivy gate scans the whole npm tree, so a nested copy the swap missed
# fails the image rather than shipping. A package name that cannot be derived from its tarball name
# aborts the build: an empty one would point `rm -rf` at npm's whole node_modules.
RUN npm install -g npm@11.19.0 \
 && cd /tmp \
 && npm pack tar@7.5.21 brace-expansion@5.0.11 ip-address@10.3.1 undici@6.29.1 >/dev/null \
 && for p in tar-7.5.21 brace-expansion-5.0.11 ip-address-10.3.1 undici-6.29.1; do \
      name=$(echo "$p" | sed 's/-[0-9.]*$//'); \
      case "$name" in ""|*/*|"$p") echo "cannot derive a package name from $p" >&2; exit 1;; esac; \
      dest="/usr/local/lib/node_modules/npm/node_modules/$name"; \
      rm -rf "$dest" && mkdir -p "$dest" && tar -xzf "/tmp/$p.tgz" -C "$dest" --strip-components=1 \
        || exit 1; \
    done \
 && rm -f /tmp/*.tgz \
 && npm --version \
 && npm cache clean --force

# `npm cache clean --force` ends each global install below in the SAME RUN: `npm install -g` leaves
# every downloaded tarball in /root/.npm/_cacache and a layer keeps whatever its RUN left behind. The
# image tar is an artifact of the CI kaniko job (the instance refuses about 1 GiB with `413 Request
# Entity Too Large`, develop pipeline 8626) and kaniko holds layers in memory while it snapshots (OOM
# "Killed", exit 137, pipeline 9043), so dead cache weight costs twice.

# Claude Code CLI: the backend shells out to a local `claude` binary for headless answer
# generation (KB_ANSWER_PROVIDER=cli, see src/core/kb/answer/claude-cli-streamer.ts +
# provider-selection.ts's `findClaudeBin`/`which claude`) so agent runs and KB answers can use a
# claude subscription instead of an ANTHROPIC_API_KEY. Installed system-wide (not per-user) so it
# resolves for any UID. Pinned to the version runner.Dockerfile pins (and measured its behaviour
# on), so the two images run the same CLI and a rebuild never picks up a new one unreviewed; bump
# both together. No `--allow-scripts`: npm 11 runs install scripts by default, and runner.Dockerfile
# installs the same package on npm 11.19 without that flag.
ARG CLAUDE_CODE_VERSION=2.1.318
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
 && claude --version \
 && npm cache clean --force

# The in-process opencode adapter (runtime/agt/cli/opencode.adapter.ts) spawns `opencode` by executable name. The application dependency is also
# copied into /app/node_modules for local development, but `CMD ["node", ...]` does not add that
# directory's `.bin` folder to PATH. Install the same pinned CLI used by runner.Dockerfile globally
# so it is available in the backend runtime image.
ARG OPENCODE_VERSION=1.18.11
RUN npm install -g opencode-ai@${OPENCODE_VERSION} \
 && opencode --version \
 && npm cache clean --force

WORKDIR /app
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
# AGT's registry and its prompts/guides, read from process.cwd()/agents (runtime/agt/registry
# defaultRegistryPath), so they sit beside dist/, not inside it.
COPY --from=build /app/agents ./agents

# Run as the image's built-in unprivileged user (uid 1000), not root. $HOME=/home/node is already
# writable by this user, which the claude CLI needs even in headless mode.
USER node
EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+(process.env.PORT||3001)+'/api/health',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

CMD ["node", "dist/main.js"]
