import type { DocTask, RouteHit } from './docs.types'
import type { IndexEntry } from './toc-index'

export interface RoutableSource {
  id: string
  entries: IndexEntry[]
}

// Task → which index entries to read. **Deterministic** matching, no LLM, no vectors (design §5).
//
// Why the routing table is more accurate than vectors (design §3.1): the core content of the spec
// is 1,477 lines, and someone has already written a precise intent → file mapping by hand. At this
// scale vectors cannot separate "editing node code" from "editing python code"; the routing table
// tells them apart at a glance.
// What is matched is the path + description of the index entry, not the body text — the index
// itself was written for routing.
export const TASK_PATTERNS: Record<DocTask, RegExp[]> = {
  'edit-code': [/coding.?style/i],
  commit: [/git.?convention/i, /conventional.?commit/i],
  branch: [/branch.?management/i, /git.?flow/i],
  test: [/\btest/i, /coverage/i, /mutation/i],
  security: [/security/i, /sensitive/i],
  deploy: [/deploy/i, /release/i],
  observability: [/observability/i, /logging/i, /metric/i, /trace/i],
  docs: [/document/i, /\bdocs?\b/i, /template/i],
}

// The language dimension only takes effect under edit-code: the spec's coding-style directory
// splits its files by language, and "which language file to read" is an iron rule spelled out in
// CLAUDE.md ("ONLY the language file matching the file you edit").
const LANGUAGE_FILE = /coding.?style\/([a-z0-9+-]+)\.md$/i
const STYLE_ENTRY = /coding.?style\/index\.md$/i

function normalizeRepoId(value: string): string {
  return value.trim().toLowerCase()
}

// repo matching rule — only these two cases are accepted, and only these two:
//   1) identical after normalization (trim + lowercase);
//   2) the requester's id has **extra leading namespaces** compared to the registration, and the
//      registration itself already carries a namespace:
//      the request 'group/pca/sampleapp' hits the registration 'pca/sampleapp'. GitLab subgroups and
//      mirror repositories make the path the caller holds one level deeper than what is registered
//      in the pk index; this is a real difference in notation, not a guess.
//
// Three kinds of "leniency" that are **deliberately excluded**, each of which would make `why`
// state a falsehood:
//   - No suffix matching when the registration is a bare name. If the registration 'sampleapp' could
//     be hit by the request 'attacker/sampleapp', any namespace could obtain the sentence
//     "repo 'attacker/sampleapp' registered under 'sampleapp'" — a **forged registration statement**.
//     This is the same failure as substring matching, only narrower, so `a.includes('/')` blocks
//     it along with the rest.
//   - The reverse direction (the request shorter than the registration, 'sampleapp' hitting
//     'pca/sampleapp') is not done either. An under-qualified request would sweep across every
//     namespace and make why name a namespace the caller never named. If you want to cross
//     namespaces, write out the full name.
//   - Never do a substring includes — 'pca/web' would be mismatched against 'pca/sampleapp-legacy'.
//
// An empty id never matches: it is not a wildcard, otherwise every entry carrying repositories
// would be forged into "already registered".
// This guard is at the same time the precondition for downstream code treating the return value of
// `find()` as a boolean — with it, any registration that find can return is guaranteed to be
// non-empty after normalization and therefore guaranteed truthy; without it, a blank registration
// would be taken as "no match" and silently dropped.
function repoIdMatches(registered: string, requested: string): boolean {
  const a = normalizeRepoId(registered)
  const b = normalizeRepoId(requested)
  if (!a || !b) {
    return false
  }
  return a === b || (a.includes('/') && b.endsWith(`/${a}`))
}

type RouteInput = { task: DocTask; repo: string; language?: string }

export function routeDocs(sources: RoutableSource[], input: RouteInput): RouteHit[] {
  const patterns = TASK_PATTERNS[input.task] ?? []
  const lang = input.language?.toLowerCase()
  const hits: RankedHit[] = []

  for (const source of sources) {
    for (const entry of source.entries) {
      const ranked = routeEntry(source.id, entry, input, patterns, lang)
      if (ranked) {
        hits.push(ranked)
      }
    }
  }

  // Stable and totally ordered: rank, then source, then path — the same input must produce the
  // same order, and it is independent of how the caller arranged the sources/entries it passed in
  // (the permuted-input test guards this, not just "two runs are the same").
  hits.sort(
    (a, b) =>
      a.rank - b.rank || byText(a.hit.source, b.hit.source) || byText(a.hit.path, b.hit.path),
  )
  return hits.map((h) => h.hit)
}

interface RankedHit {
  hit: RouteHit
  rank: number
}

// Code-unit order of two strings, -1 / 0 / 1.
const byText = (a: string, b: string): number => Number(a > b) - Number(a < b)

// One index entry against the request: its ranked hit, or null when it is not admitted.
function routeEntry(
  sourceId: string,
  entry: IndexEntry,
  input: RouteInput,
  patterns: RegExp[],
  lang: string | undefined,
): RankedHit | null {
  const haystack = `${entry.path} ${entry.description}`
  // What is recorded is **the piece of text that matched**, not the regex that matched: `why`
  // is a field meant for the model, and stuffing `/coding.?style/i` into it means shipping an
  // implementation detail as a contract — and the model cannot read it anyway.
  // The match length is bounded by the routing table itself (none of these regexes has .* or a
  // quantifier group), so it never drags out the whole description.
  const matchedText = firstMatchedText(patterns, haystack)
  const matchedPattern = matchedText !== undefined
  const matchedRepo = entry.repositories.find((r) => repoIdMatches(r, input.repo))

  // The two independent admission mechanisms decided in Q1, combined with or, not and: the
  // task enum narrows down "which class of spec to read", repositories narrows down "which
  // part of pk to read". An entry should show up as soon as it answers one of the things the
  // caller asked — it belongs to the task category I want, or it is a registration of the repo
  // I queried by name; if it answers neither, then nothing was asked at all and it should not
  // show up. This does not contradict "repo is not access control": repo here is still only a
  // **query** parameter and not a host-project probe, so querying pca/sampleapp yields sampleapp's
  // registered entries even if the caller's current host project is not sampleapp at all; but
  // conversely, asking for workbench-demo/ai-workbench does not drag sampleapp's entries along as well
  // — that would not be a cross-project query, that would be no query.
  if (!matchedPattern && !matchedRepo) {
    return null
  }

  // Language files under coding-style: only the matching one is let through (index.md is the
  // exception, it is the entry point and is always included).
  if (languageExcluded(entry.path, lang)) {
    return null
  }

  // What why records is the **admission mechanism**, not the description the entry brings
  // along — the one auditability advantage of index routing over vector recall lies in this
  // line: not "what this is", but "why it is this one".
  const reasons: string[] = []
  if (matchedText !== undefined) {
    reasons.push(`task '${input.task}' matched '${matchedText}' in the index entry`)
  }
  if (matchedRepo) {
    // Both sides use **the form that took part in the comparison** (after normalization), and
    // do not echo the caller's original string: a sentence
    // "repo '  PCA/SampleApp  ' registered under 'pca/sampleapp'" is both hard to read and carries
    // the unprocessed input parameter verbatim into a model-visible field. What an audit has
    // to be able to reproduce is "what was compared against what".
    reasons.push(
      `repo '${normalizeRepoId(input.repo)}' registered under '${normalizeRepoId(matchedRepo)}'`,
    )
  }
  const why = reasons.join('; ')

  // Ranking tiers: 0 = both task and repo hit, 1 = only the task hit, 2 = only the repo hit.
  // task is the primary query dimension, repo is a secondary relevance signal; entries that
  // hit via repo alone are ranked in the last tier, so that entries which really answer the
  // task are never pushed to the tail of the result. The three tiers must be **mutually
  // distinct**: what pins this down is the cross-tier golden test 'ranks task relevance above
  // repo relevance' — any change that collapses the three tiers into two, or switches back to
  // repo-first, turns it red (in the first round of fixes this was correct but nobody guarded
  // it, and changing it back to `matchedRepo ? 0 : 1` was all green).
  const rank = rankOf(matchedPattern, matchedRepo)

  return { hit: { source: sourceId, path: entry.path, why }, rank }
}

function firstMatchedText(patterns: RegExp[], haystack: string): string | undefined {
  for (const p of patterns) {
    const m = p.exec(haystack)
    if (m) {
      return m[0]
    }
  }
  return undefined
}

function languageExcluded(path: string, lang: string | undefined): boolean {
  const langMatch = LANGUAGE_FILE.exec(path)
  if (!langMatch || STYLE_ENTRY.test(path)) {
    return false
  }
  return !lang || langMatch[1].toLowerCase() !== lang
}

function rankOf(matchedPattern: boolean, matchedRepo: string | undefined): number {
  if (matchedPattern && matchedRepo) {
    return 0
  }
  return matchedPattern ? 1 : 2
}
