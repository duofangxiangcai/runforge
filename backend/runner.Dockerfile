# syntax=docker/dockerfile:1
# RNR runner image: the only process a Workspace Pod starts (tini as PID 1, RNR §1). The runner runs as
# root inside the Pod's confinement (CAP's securityContext); the Agent CLI runs as uid 1000 (inv 5), so
# /harness/token (0400, root) is unreadable to it and /harness/target-config stays read-only.
#
# Build context is `backend/` (see docker/runner/build.sh):
#   docker build -f backend/runner.Dockerfile -t <registry>/workbench/runner:<tag> backend/

# Pinned (FIX-GATES 2026-11-30): the base by digest (node:22-bookworm-slim = Node 22.23.4, built
# 2026-10-28, as pulled on 112), npm / claude-code / opencode / impact-tools by exact version or lockfile.
# What stays floating on purpose: `apt-get -y upgrade` below. It picks up Debian security fixes newer
# than the pinned base; dropping it would freeze known CVEs into every runner build. Bump the digest
# (docker pull node:22-bookworm-slim && docker inspect --format '{{index .RepoDigests 0}}') to move
# the rest, and rebuild after Debian advisories.
ARG NODE_BASE=node:22-bookworm-slim@sha256:4b150b48b4116e2a22f2c39cc27025fbf4f153e2078fd3b14d159fdb5c7279da

# ---- build: only the runner's program (tsconfig.runner.json), never the Nest backend -----------------
FROM ${NODE_BASE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json tsconfig.runner.json ./
COPY src ./src
RUN npx tsc -p tsconfig.runner.json \
 && test -f dist-runner/runner/rnr/main.js \
 && npm prune --omit=dev

# ---- runtime ---------------------------------------------------------------------------------------
FROM ${NODE_BASE} AS runtime
ARG APT_MIRROR=deb.debian.org
# `apt-get -y upgrade`: deliberately unpinned, see the header.
RUN sed -i "s|deb.debian.org|${APT_MIRROR}|g; s|security.debian.org|${APT_MIRROR}|g" /etc/apt/sources.list.d/debian.sources \
 && apt-get update \
 && apt-get -y upgrade \
 && apt-get install -y --no-install-recommends git ca-certificates procps tini tar \
 && rm -rf /var/lib/apt/lists/*
ENV LANG=C.UTF-8

ARG NPM_REGISTRY=https://registry.npmjs.org
ARG NPM_VERSION=11.19.1
RUN npm install -g npm@${NPM_VERSION} --registry ${NPM_REGISTRY} && npm cache clean --force

# The Agent CLIs the AGT adapters spawn by name (claude-code.adapter CLAUDE_CODE_BIN, opencode adapter).
ARG CLAUDE_CODE_VERSION=2.1.318
ARG OPENCODE_VERSION=1.18.11
RUN npm install -g @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} --registry ${NPM_REGISTRY} && claude --version \
 && npm install -g opencode-ai@${OPENCODE_VERSION} --registry ${NPM_REGISTRY} && opencode --version \
 && npm cache clean --force

# Gate tools (K-158): Checks run with PATH=/harness/bundle/tools only (plus /usr/local/bin:/usr/bin:/bin).
COPY docker/impact-tools/package.json docker/impact-tools/package-lock.json /opt/impact-tools/
RUN npm ci --prefix /opt/impact-tools --omit=dev --ignore-scripts --registry ${NPM_REGISTRY} \
 && npm cache clean --force \
 && mkdir -p /harness/bundle/tools \
 && ln -s /usr/local/bin/node /harness/bundle/tools/node \
 && ln -s /usr/local/bin/npm /harness/bundle/tools/npm \
 && ln -s /usr/local/bin/npx /harness/bundle/tools/npx \
 && ln -s /opt/impact-tools/node_modules/.bin/depcruise /harness/bundle/tools/depcruise

WORKDIR /app
COPY --from=build /app/dist-runner ./dist
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
# Variant slash commands (`runner variants`, AGT ctx.variant).
COPY vendor/agentkit-plugin /opt/agentkit-plugin
RUN test -f /opt/agentkit-plugin/skills/factory-bootstrap/SKILL.md \
 && mkdir -p /work /spool /harness/target-config /home/agent/.session \
 && chown -R 1000:1000 /home/agent \
 && chmod 0555 /harness/bundle

ENV RNR_HARNESS_DIR=/harness \
    RNR_WORK_DIR=/work \
    RNR_SPOOL_DIR=/spool \
    RNR_AGENT_HOME=/home/agent \
    RNR_AGENT_UID=1000 \
    RNR_AGENT_GID=1000 \
    RNR_SKILLS_DIR=/opt/agentkit-plugin/skills
WORKDIR /work
ENTRYPOINT ["/usr/bin/tini", "--", "node", "/app/dist/runner/rnr/main.js"]
CMD ["run"]
