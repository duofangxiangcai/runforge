import { describe, expect, it } from 'vitest'
import { DEGRADED_REASONS, degradedDescriptionKey, worseReason } from './degraded'
// Monorepo checkout — CI runs these from `frontend/` with `backend/` right there (.gitlab-ci.yml
// test:frontend). `?raw` (Vite) rather than node:fs: this package has no @types/node, and a missing
// or moved backend file then fails the *transform*, which is still a red test, never a silent skip.
import kbShapeSource from '../../../backend/src/core/kb/kb-shape.ts?raw'
import answerTypesSource from '../../../backend/src/core/kb/answer/answer.types.ts?raw'
import askStreamSource from './askStream.ts?raw'

// The drift guard. `AskEvent` and `DEGRADED_REASONS` are hand-maintained mirrors of backend types, and
// this whole feature exists because one of them silently fell behind for three backend commits: the
// backend started emitting `{ type: 'degraded' }`, the frontend union did not know it, the if/else
// chain dropped it, and nothing anywhere went red. Types cannot catch that — the two sides never meet
// at compile time — so this compares the two sources directly.

// Every extraction below matches `'([^']+)'`, never `'([a-z-]+)'`. A character class narrower than
// "any name someone could actually write" makes this whole guard agree with the drift it exists to
// catch: a backend variant named `toolUse` or `tool_use` is simply invisible to the regex, and a
// variant the frontend union does not name is one the store's if/else chain drops in silence — the
// original bug verbatim, with a green test.

// How many members a union or array literal declares, counted WITHOUT the literal regex. A guard that
// shares its regex with the thing it guards can only ever catch "the regex matched nothing"; it cannot
// catch "the regex matched some", which is the failure that actually happens.
function countUnionMembers(body: string): number {
  return body
    .split('|')
    .slice(1)
    .filter((m) => m.trim().length > 0).length
}

function countArrayEntries(block: string): number {
  return block
    .slice(block.indexOf('[') + 1)
    .replace(/\/\/[^\n]*/g, '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0).length
}

// The literals of a `type: '…'` discriminated union, taken from the union declaration only (the file
// also mentions these names in prose, which must not count as a declaration).
function unionTypeLiterals(source: string, declaration: string): string[] {
  const start = source.indexOf(declaration)
  expect(start, `no "${declaration}" in the source`).toBeGreaterThanOrEqual(0)
  const end = source.indexOf('\n\n', start)
  expect(end, `"${declaration}" is not followed by a blank line`).toBeGreaterThan(start)
  const body = source.slice(start, end)

  // The blank line we stop at must really be the end of the declaration. Otherwise a blank line placed
  // *inside* the union silently truncates the parse, and every guard downstream — including
  // `toContain('degraded')` — still passes on the members we did read.
  expect(
    source.slice(end).trimStart().startsWith('|'),
    `"${declaration}" continues past the blank line this parse stops at`,
  ).toBe(false)

  const literals = [...body.matchAll(/type: '([^']+)'/g)].map((m) => m[1])
  // Independent of the regex above: a member declared in a shape this parse cannot read (a different
  // discriminant, a `|` inside a member) reddens here instead of vanishing.
  expect(
    literals.length,
    `"${declaration}": read ${literals.length} type literals from ${countUnionMembers(body)} members`,
  ).toBe(countUnionMembers(body))
  return literals
}

describe('DegradedReason — the mirrored contract', () => {
  it('mirrors the backend DEGRADED_REASONS exactly, order included', () => {
    const start = kbShapeSource.indexOf('export const DEGRADED_REASONS = [')
    expect(start, 'no DEGRADED_REASONS in the backend source').toBeGreaterThanOrEqual(0)
    // `indexOf` from `start`, not from 0: a `] as const` earlier in the file would otherwise slice an
    // empty block.
    const block = kbShapeSource.slice(start, kbShapeSource.indexOf('] as const', start))
    const backend = [...block.matchAll(/'([^']+)'/g)].map((m) => m[1])

    // Guard the parse itself — against BOTH failure modes. `toBe(4)` was defeated by its own literal:
    // a fifth backend entry the regex could not read left the count at exactly 4 and this test agreed
    // with the mutant it was written to catch. The entry count is derived by splitting the same block
    // on `,`, so it sees an entry whatever the entry is named.
    const entries = countArrayEntries(block)
    expect(entries, 'the DEGRADED_REASONS block parsed as empty').toBeGreaterThan(0)
    expect(
      backend.length,
      `read ${backend.length} quoted reasons from ${entries} array entries`,
    ).toBe(entries)
    // Order is the contract (most-specific actionable cause first), so compare as a list, not a set.
    expect(backend).toEqual([...DEGRADED_REASONS])
  })

  it('the AskEvent union knows every backend AnswerEvent variant', () => {
    const backend = unionTypeLiterals(answerTypesSource, 'export type AnswerEvent =')
    const frontend = unionTypeLiterals(askStreamSource, 'export type AskEvent =')

    // Guards: both parses must have found the union, and specifically the variant this task is about.
    expect(backend).toContain('degraded')
    expect(frontend.length).toBeGreaterThan(0)
    // Superset, not equality: the frontend may keep a variant the backend has retired, but a variant
    // the backend emits and the frontend cannot name is dropped in silence.
    expect(frontend).toEqual(expect.arrayContaining(backend))
  })
})

describe('worseReason', () => {
  it('takes the first reason when there is none yet', () => {
    expect(worseReason(undefined, 'reranker-unavailable')).toBe('reranker-unavailable')
  })

  it('keeps the most severe of several — they do not cancel out, and order decides', () => {
    // Arriving mild-then-severe and severe-then-mild must land on the same reason.
    expect(worseReason('reranker-unavailable', 'embedder-unavailable')).toBe('embedder-unavailable')
    expect(worseReason('embedder-unavailable', 'reranker-unavailable')).toBe('embedder-unavailable')
    expect(worseReason('grants-unavailable', 'index-empty')).toBe('index-empty')
  })

  it('ranks an unknown reason last but never discards it', () => {
    // A reason a newer backend added: it must not displace one we can explain…
    expect(worseReason('index-empty', 'quota-exhausted')).toBe('index-empty')
    // …and it must still produce a caveat rather than nothing.
    expect(worseReason(undefined, 'quota-exhausted')).toBe('quota-exhausted')
  })
})

describe('degradedDescriptionKey', () => {
  it('gives every known reason its own key — the wording differs because the fix differs', () => {
    const keys = DEGRADED_REASONS.map((r) => degradedDescriptionKey(r))
    expect(keys.every((k) => k !== null)).toBe(true)
    expect(new Set(keys).size).toBe(DEGRADED_REASONS.length)
  })

  it('returns null for a reason this build cannot name, so the caller still shows the headline', () => {
    expect(degradedDescriptionKey('quota-exhausted')).toBeNull()
  })

  it('does not answer with an inherited property — a prototype key is not a caveat', () => {
    // `DegradedReasonLike` exists so an unknown backend name still flows through here. A bare index
    // into an object literal answers these with inherited *functions*, and a function handed to `t()`
    // crashes the one component that must never fail to render.
    for (const name of ['toString', 'constructor', 'valueOf', 'hasOwnProperty', '__proto__']) {
      expect(degradedDescriptionKey(name), name).toBeNull()
    }
  })
})
