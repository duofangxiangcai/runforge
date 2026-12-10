import { posix } from 'node:path'
import { stripTrailingSlashes } from '../util/trailing-slash'

// Design record §3.5: sensitivity is decided by the **file path**; it does not parse which field was
// changed. Changes in the scope of authorization (who may push where, where outbound traffic may go,
// how large the tool surface is) are never `ai-auto` — the sensitive-changes rule in security.md.
//
// This is the same source as that rule in the CI: here is the decision for the backend, the one in
// `.gitlab-ci.yml` is the same path for the pipeline. If the two diverge, the page will allow
// something that the CI subsequently rejects. There is no build-time mechanism that ties the two
// sides together (the CI job is a literal in shell), so this sentence is backed by the test in
// `sensitive-paths.spec.ts` that reads the real `.gitlab-ci.yml` — it is a "check", not a "claim".
// Frozen, not merely `readonly`: `readonly` is a compile-time claim a JavaScript importer or a cast
// walks straight past, and a mutable table lets an importer edit a security decision at runtime.
// NOT derived from `HARNESS_CONFIG_GUARDRAILS_PATH`: the `.gitlab-ci.yml` job this table must agree
// with hard-codes the same literal in shell, so following an env override here would make the
// backend and the pipeline disagree about which file is sensitive.
//
// The one spelling of the path in the backend: the default of `HARNESS_CONFIG_GUARDRAILS_PATH` and the
// write channel's guardrails target import it from here, so there is no second copy to drift. The CI
// job keeps its own shell literal; `sensitive-paths.spec.ts` pins it to this constant.
export const GUARDRAILS_CONFIG_PATH = 'config/harness/guardrails.json'

export const SENSITIVE_CONFIG_PATHS: readonly string[] = Object.freeze([GUARDRAILS_CONFIG_PATH])

// The comparison form of the table, computed once. Case-folded for the reason given on
// `isSensitiveConfigPath` below.
const SENSITIVE_CONFIG_PATHS_FOLDED: ReadonlySet<string> = new Set(
  SENSITIVE_CONFIG_PATHS.map((p) => p.toLowerCase()),
)

// Every equivalent spelling of one repo path, collapsed to a single comparison form: Windows
// separators, redundant `/`, `./` and `..` segments, a leading `/` and a trailing `/`, surrounding
// whitespace. Each of those used to be a different string reaching `includes()`, and a different
// string meant `false`.
//
// `posix.normalize` resolves `..` against the segments before it, so
// `docs/../config/harness/guardrails.json` collapses onto the sensitive path and is flagged — it IS
// that file. A leading `..` that escapes the repo root cannot be resolved away and survives
// normalisation, so `../config/harness/guardrails.json` stays unflagged: that is a path outside this
// repository, not this repository's guardrail config.
// Windows strips trailing dots and spaces from every path COMPONENT when it opens one, so
// `guardrails.json.` and `config /harness/…` name the same file on disk — the class already fixed
// one layer down in `relay/attachment-rules.ts`. A component that is nothing but dots is exempt:
// that is `.` or `..`, and erasing their dots would turn a parent reference into an empty segment
// and change which file the path names.
//
// The padding is cut by a scan from the end, not `/[. ]+$/`: that regex re-scans a long run of dots
// and spaces from every start position before failing at the end anchor.
function stripWin32Padding(segment: string): string {
  if (/^\.+$/.test(segment)) return segment
  let end = segment.length
  while (end > 0 && (segment[end - 1] === '.' || segment[end - 1] === ' ')) end--
  return segment.slice(0, end)
}

function normalizeRepoPath(path: string): string {
  const slashed = path
    .trim()
    .replaceAll('\\', '/')
    // A drive prefix, dropped before `normalize` so `C:/../config/…` resolves the way Win32
    // resolves it — `..` at the root of a drive IS the root, not an escape out of it. The rationale
    // for accepting backslashes at all is "a tool that joined with `path.win32`", and such a tool
    // with an absolute root hands back exactly this. UNC roots (`//server/share`) are not handled:
    // no caller produces one, and guessing at the share boundary would be worse than not trying.
    .replace(/^[A-Za-z]:/, '')
  // normalize('') is '.', which matches no entry in the table — an empty path names no file.
  return stripTrailingSlashes(posix.normalize(slashed).replace(/^\/+/, ''))
    .split('/')
    .map(stripWin32Padding)
    .join('/')
}

/**
 * Whether this repo path is one the sensitive-changes rule keeps out of `ai-auto`.
 *
 * Case-insensitive, matching the sibling path matcher `harness/attempt/sensitive-surface.ts`, whose
 * `matchesRule` folds both sides ("path matching is case-insensitive (final review / Important 5)").
 * Two path matchers that disagree about what is sensitive is worse than one that is weak, and the
 * spelling a macOS or Windows checkout hands back — `Config/Harness/Guardrails.json` — is the same
 * file on disk either way.
 *
 * A non-string argument is answered `true`, not `false`. `path` is only string-typed by TypeScript
 * and an untyped GitLab payload reaches here as well; `.replace` on such a value used to throw, so
 * the decision path produced an exception rather than a decision. `true` is the direction the rest
 * of this repo already takes for input it cannot read — `classifyByPath` in
 * `harness/attempt/sensitive-surface.ts` returns every sensitive area for a diff that came back
 * empty, on the grounds that "we could not read this" and "there is nothing sensitive here" look
 * identical in the data and carry opposite risk. Answering `false` would fix the throw by picking
 * the dangerous one of the two.
 */
export function isSensitiveConfigPath(path: string): boolean {
  if (typeof path !== 'string') return true
  return SENSITIVE_CONFIG_PATHS_FOLDED.has(normalizeRepoPath(path).toLowerCase())
}
