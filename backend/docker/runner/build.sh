#!/usr/bin/env bash
# Builds the RNR runner image and (with PUSH=1) pushes it to the deployment Harbor project workbench.
#
#   backend/docker/runner/build.sh            # build only, prints the image name
#   PUSH=1 backend/docker/runner/build.sh     # build, docker login with the robot account, push
#
# REGISTRY (default harbor.example.com:8443), PROJECT (default workbench), TAG (default: date + content hash
# of the runner's sources and lockfile, so an unchanged runner keeps its tag). Credentials for PUSH=1 come
# from HARBOR_ENV (default <repo>/infra/harbor-robot.env, mode 0600, never printed): HARBOR_USER, HARBOR_PASSWORD.
# APT_MIRROR / NPM_REGISTRY are passed through as build args when set.
set -euo pipefail

backend=$(cd "$(dirname "$0")/../.." && pwd)
repo=$(cd "$backend/.." && pwd)
registry=${REGISTRY:-harbor.example.com:8443}
project=${PROJECT:-workbench}
docker=${DOCKER:-docker}

hash=$(cd "$backend" && tar -cf - --sort=name --mtime=@0 --owner=0 --group=0 \
  src/runner src/runtime/agt/cli src/runtime/agt/agt.types.ts src/runtime/mgw/count-usage.ts \
  src/core/gitlab/ai-contribution-rule.ts src/edges/sto/credential-filter.ts \
  package-lock.json runner.Dockerfile tsconfig.runner.json | sha256sum | cut -c1-12)
tag=${TAG:-$(date +%Y%m%d)-$hash}
image="$registry/$project/runner:$tag"

args=()
[ -n "${APT_MIRROR:-}" ] && args+=(--build-arg "APT_MIRROR=$APT_MIRROR")
[ -n "${NPM_REGISTRY:-}" ] && args+=(--build-arg "NPM_REGISTRY=$NPM_REGISTRY")

# ${args[@]+...}: an empty array under `set -u` is an unbound-variable error in bash < 4.4.
"$docker" build -f "$backend/runner.Dockerfile" ${args[@]+"${args[@]}"} -t "$image" "$backend"
# Smoke: the entrypoint answers its tool subcommands without a backend.
"$docker" run --rm --entrypoint node "$image" /app/dist/runner/rnr/main.js variants >/dev/null

if [ "${PUSH:-0}" = 1 ]; then
  env_file=${HARBOR_ENV:-$repo/infra/harbor-robot.env}
  # shellcheck disable=SC1090
  set -a; . "$env_file"; set +a
  printf '%s' "$HARBOR_PASSWORD" | "$docker" login "$registry" -u "$HARBOR_USER" --password-stdin >/dev/null
  "$docker" push "$image"
  "$docker" tag "$image" "$registry/$project/runner:latest"
  "$docker" push "$registry/$project/runner:latest"
fi
echo "$image"
