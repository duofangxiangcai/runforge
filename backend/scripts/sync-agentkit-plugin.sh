#!/usr/bin/env bash
# Rebuild backend/vendor/agentkit-plugin from a agentkit commit: skills, agents, .claude-plugin,
# docs/variant-registry.md (the upstream pins) and docs/sync-log.md (who reviews each pin). NEVER
# plugin/hooks (the hooks deny writes when the workbench is unreachable, which breaks every
# station). Usage: sync-agentkit-plugin.sh <sha> [agentkit-checkout]
# No fetch: the sha must already be in the checkout. Skills copied from superpowers (not in agentkit)
# live beside the factory-* ones and are left alone; see UPSTREAM-ONLY.md.
#
# Every source is checked and extracted into a staging directory first; the snapshot is replaced
# only once all of it is there, so a commit that lacks a file leaves the snapshot as it was.
# core.autocrlf is forced off: on a Windows clone `git archive` would otherwise hand out CRLF copies.
set -euo pipefail
sha=${1:?usage: sync-agentkit-plugin.sh <sha> [agentkit-checkout]}
src=${2:-/srv/workbench/agentkit}
dest=$(cd "$(dirname "$0")/.." && pwd)/vendor/agentkit-plugin
g() { git -c core.autocrlf=false -C "$src" "$@"; }
full=$(g rev-parse --verify "$sha^{commit}")

for path in plugin/.claude-plugin plugin/agents plugin/skills docs/variant-registry.md docs/sync-log.md; do
  g cat-file -e "$full:$path" 2>/dev/null || { echo "agentkit $full has no $path; snapshot left as it was" >&2; exit 1; }
done

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
g archive "$full" plugin/.claude-plugin plugin/agents plugin/skills | tar -x -C "$stage" --strip-components=1
mkdir -p "$stage/docs"
g show "$full:docs/variant-registry.md" > "$stage/docs/variant-registry.md"
g show "$full:docs/sync-log.md" > "$stage/docs/sync-log.md"
test ! -e "$stage/hooks"

rm -rf "$dest/.claude-plugin" "$dest/agents" "$dest/docs" "$dest"/skills/factory-* "$dest/skills/.gitkeep"
mkdir -p "$dest/skills"
cp -R "$stage/.claude-plugin" "$stage/agents" "$stage/docs" "$dest/"
cp -R "$stage/skills/." "$dest/skills/"
echo "$full" > "$dest/AGENTKIT_SHA"
test ! -e "$dest/hooks"
echo "synced agentkit $full into $dest"
