import { MalformedPatchError } from './diff'
import {
  DraftMaterialError,
  EmptyDraftError,
  assembleDraft,
  draftId,
  type AssembleDraftInput,
} from './draft'
import type {
  DraftClass,
  MechanicalFinding,
  ReviewVerdict,
  WorkspaceMaterial,
} from './write-shapes'

// D1's identity half (WP-39.6). Every assertion here follows from one sentence of the plan, 5.1
// point 2: a confirmation given on diff N must never authorize diff N+1. Two properties carry that
// sentence, and they are what this file is about. The id is decided by exactly the three fields
// that decide what gets written, so a changed diff is a DIFFERENT draft rather than a draft whose
// hash mismatches. And a draft whose material does not describe itself is not a draft at all,
// because every mechanical check reads the material and silently skips a page that is not in it.

const WIKI = 'general-wiki'
const BASE = '9f1c0d4e2b6a8c7d5e3f1a0b9c8d7e6f5a4b3c2d'
const CHAIN = 'chain-a'
const CREATED_AT = '2026-09-09T08:00:00.000Z'

// 64 lowercase hexadecimal characters, which is what a hex sha256 digest is.
const HEX_SHA256 = /^[0-9a-f]{64}$/

// A modification of one page. Built rather than pasted because several assertions need the same
// diff for two different paths, and because a hunk header that does not match its body is refused
// by `parseUnifiedDiff` before this module ever sees the files.
function modifyPatch(path: string): string {
  return [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1,2 +1,2 @@',
    ' # Heading',
    '-old line',
    '+new line',
    '',
  ].join('\n')
}

function addPatch(path: string): string {
  return [
    `diff --git a/${path} b/${path}`,
    'new file mode 100644',
    'index 0000000..3333333',
    '--- /dev/null',
    `+++ b/${path}`,
    '@@ -0,0 +1,2 @@',
    '+# Heading',
    '+new line',
    '',
  ].join('\n')
}

function removePatch(path: string): string {
  return [
    `diff --git a/${path} b/${path}`,
    'deleted file mode 100644',
    'index 4444444..0000000',
    `--- a/${path}`,
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-# Heading',
    '-old line',
    '',
  ].join('\n')
}

// A rename, which the parser reports as a removal of the old path plus an addition of the new one.
// It is the sharpest case for the self-description rule: exactly one of the two paths has a page.
function renamePatch(from: string, to: string): string {
  return [
    `diff --git a/${from} b/${to}`,
    'similarity index 90%',
    `rename from ${from}`,
    `rename to ${to}`,
    'index 1111111..2222222 100644',
    `--- a/${from}`,
    `+++ b/${to}`,
    '@@ -1,2 +1,2 @@',
    ' # Heading',
    '-old line',
    '+new line',
    '',
  ].join('\n')
}

const MEMORY_PAGE = { path: 'memory.md', content: '# Heading\nnew line\n' }

function material(overrides: Partial<WorkspaceMaterial> = {}): WorkspaceMaterial {
  return {
    wiki: WIKI,
    base: BASE,
    patch: modifyPatch('memory.md'),
    pages: [MEMORY_PAGE],
    ...overrides,
  }
}

function input(overrides: Partial<AssembleDraftInput> = {}): AssembleDraftInput {
  return {
    chain: CHAIN,
    material: material(),
    class: { kind: 'free' },
    checks: [],
    rounds: 0,
    reviewRounds: 0,
    capped: false,
    createdAt: CREATED_AT,
    ...overrides,
  }
}

describe('draftId', () => {
  it('answers a lowercase hex sha256 digest', () => {
    expect(draftId(WIKI, BASE, modifyPatch('memory.md'))).toMatch(HEX_SHA256)
  })

  it('answers the same id for the same three fields, every time', () => {
    const patch = modifyPatch('memory.md')
    expect(draftId(WIKI, BASE, patch)).toBe(draftId(WIKI, BASE, patch))
  })

  it('changes when any one of the three fields changes by a single byte', () => {
    const patch = modifyPatch('memory.md')
    const id = draftId(WIKI, BASE, patch)
    expect(draftId(`${WIKI}x`, BASE, patch)).not.toBe(id)
    expect(draftId(WIKI, `${BASE.slice(0, -1)}0`, patch)).not.toBe(id)
    expect(draftId(WIKI, BASE, `${patch} `)).not.toBe(id)
  })

  it('keeps two field splits apart that a plain concatenation would merge', () => {
    // The id is the authorization boundary: a confirmation names a draft id, so two different
    // (wiki, base) pairs answering one id is a confirmation transferred to a write it was never
    // given for. Under a separator-free join both of these pairs produce the same byte stream,
    // which is why every field is length-prefixed.
    const patch = modifyPatch('memory.md')
    expect(draftId('general-wiki', 'abc', patch)).not.toBe(draftId('example-wik', 'iabc', patch))
    expect(draftId(WIKI, 'abc', 'def')).not.toBe(draftId(WIKI, 'abcd', 'ef'))
    // A separator any field could itself contain moves the boundary rather than marking it.
    expect(draftId('a:b', BASE, patch)).not.toBe(draftId('a', `:b${BASE}`, patch))
  })

  it('keeps a multi-byte split apart, so the prefix counts bytes and not characters', () => {
    const patch = modifyPatch('memory.md')
    expect(draftId('ä', 'b', patch)).not.toBe(draftId('äb', '', patch))
  })

  it('answers for empty fields and tells an empty wiki from an empty base', () => {
    expect(draftId('', '', '')).toMatch(HEX_SHA256)
    expect(draftId('a', '', '')).not.toBe(draftId('', 'a', ''))
    expect(draftId('', '', '')).not.toBe(draftId('', '', ' '))
  })
})

describe('assembleDraft', () => {
  it('turns the material patch into the files field', () => {
    const draft = assembleDraft(input())
    expect(draft.files).toEqual([
      { path: 'memory.md', kind: 'modified', addedLines: 1, removedLines: 1 },
    ])
  })

  it('copies every field through and sets the id from the content hash', () => {
    const checks: MechanicalFinding[] = [
      { check: 'copy-state', page: 'memory.md', detail: 'the page declares neither state' },
    ]
    const forced: DraftClass = {
      kind: 'forced',
      reasons: [{ kind: 'rule-layer', path: 'memory.md', layer: 'L1' }],
    }
    const draft = assembleDraft(
      input({ chain: 'chain-b', class: forced, checks, rounds: 3, reviewRounds: 1, capped: true }),
    )
    expect(draft).toEqual({
      chain: 'chain-b',
      id: draftId(WIKI, BASE, modifyPatch('memory.md')),
      wiki: WIKI,
      base: BASE,
      patch: modifyPatch('memory.md'),
      files: [{ path: 'memory.md', kind: 'modified', addedLines: 1, removedLines: 1 }],
      pages: [MEMORY_PAGE],
      rounds: 3,
      reviewRounds: 1,
      class: forced,
      checks,
      capped: true,
      createdAt: CREATED_AT,
    })
  })

  // The verdict is an INPUT here and never something this function produces, which is the division
  // of labour that keeps the assembler pure: the reviewer is a port and a port call is I/O, so it
  // belongs to the service that holds the ports (`write-gate.service.ts`). What this function owes
  // is that the verdict it was handed reaches the draft unchanged, because that draft is what the
  // gate reads back at authorize instead of asking a second time (`write-shapes.ts`'s
  // `Draft.review`).
  it('carries the review verdict and the attempts it took onto the draft', () => {
    const review: ReviewVerdict = { kind: 'refused', detail: 'the page states a rule for L5' }
    const draft = assembleDraft(input({ review, reviewRounds: 2 }))
    expect(draft.review).toEqual(review)
    expect(draft.reviewRounds).toBe(2)
  })

  // Absent, not `undefined`. The one draft that carries no verdict is the one whose reviewer was
  // never asked because a mechanical check had already found something, and the shape says the
  // field is then ABSENT (`write-shapes.ts`). A key holding `undefined` reads as a verdict to
  // `'review' in draft` and to anything counting the fields of a stored draft, and it survives
  // `structuredClone` in the store, so the difference outlives this function.
  it('leaves the review field off entirely when no verdict was handed in', () => {
    const draft = assembleDraft(input({ reviewRounds: 0 }))
    expect(draft.reviewRounds).toBe(0)
    expect(Object.keys(draft)).not.toContain('review')
  })

  it('leaves the chain out of the id, so the same material in two chains is one id', () => {
    // Two chains can legitimately produce a byte-identical draft, from two people fixing the same
    // typo or from feedback that undoes itself (plan 5.1 point 2). They are not the same draft, and
    // that is the store's problem to solve by keying on (chain, id), not the hash's.
    const here = assembleDraft(input({ chain: 'chain-a' }))
    const there = assembleDraft(input({ chain: 'chain-b' }))
    expect(there.id).toBe(here.id)
    expect(there.chain).not.toBe(here.chain)
  })

  it('takes the timestamp it is given rather than reading a clock, so it is reproducible', () => {
    const given = input({ createdAt: '2020-01-01T00:00:00.000Z' })
    expect(assembleDraft(given).createdAt).toBe('2020-01-01T00:00:00.000Z')
    expect(assembleDraft(given)).toEqual(assembleDraft(given))
  })

  it('refuses an empty patch, and whitespace is empty', () => {
    // A draft with nothing in it would pass every check and every class decision, so it would reach
    // the writer as an authorized write of nothing at all.
    for (const patch of ['', ' ', '\n', '\r\n', '\t', '  \n  \n']) {
      expect(() => assembleDraft(input({ material: material({ patch, pages: [] }) }))).toThrow(
        EmptyDraftError,
      )
    }
  })

  it('lets a malformed patch fail rather than assembling a draft with no files in it', () => {
    // `parseUnifiedDiff` fails closed by design, and swallowing that here would produce a draft
    // whose empty file list reads as "this draft changes nothing anybody has to answer for".
    const given = input({ material: material({ patch: 'not a patch', pages: [] }) })
    expect(() => assembleDraft(given)).toThrow(MalformedPatchError)
  })

  it('refuses an added page the material does not carry', () => {
    // A page the diff touches but the material does not carry is a page every mechanical check
    // silently skips, so the draft would report a clean bill of health for a page nobody read.
    const patch = addPatch('guidelines/node.md')
    expect(() => assembleDraft(input({ material: material({ patch, pages: [] }) }))).toThrow(
      DraftMaterialError,
    )
  })

  it('refuses a modified page the material does not carry', () => {
    expect(() => assembleDraft(input({ material: material({ pages: [] }) }))).toThrow(
      DraftMaterialError,
    )
  })

  it('names the page it is missing, because that is the only actionable part of a refusal', () => {
    const patch = addPatch('guidelines/node.md')
    expect(() => assembleDraft(input({ material: material({ patch, pages: [] }) }))).toThrow(
      /guidelines\/node\.md/,
    )
  })

  it('refuses a page the diff does not touch at all', () => {
    // Content nobody classified: the class decision of `UC-KNOW-12` reads the diff, so a page that
    // arrives beside the diff is judged by nothing.
    const pages = [MEMORY_PAGE, { path: 'other.md', content: '# Other\n' }]
    expect(() => assembleDraft(input({ material: material({ pages }) }))).toThrow(
      DraftMaterialError,
    )
    expect(() => assembleDraft(input({ material: material({ pages }) }))).toThrow(/other\.md/)
  })

  it('refuses a page for a path the diff removes', () => {
    // A removed page has no content left to check (`write-shapes.ts:58-59`), so a page carried for
    // it is either stale content or a page the material is quietly reinstating.
    const patch = removePatch('stale.md')
    const pages = [{ path: 'stale.md', content: '# Heading\nold line\n' }]
    expect(() => assembleDraft(input({ material: material({ patch, pages }) }))).toThrow(
      DraftMaterialError,
    )
  })

  it('accepts a removal-only draft, which carries no pages by definition', () => {
    const patch = removePatch('stale.md')
    const draft = assembleDraft(input({ material: material({ patch, pages: [] }) }))
    expect(draft.files).toEqual([
      { path: 'stale.md', kind: 'removed', addedLines: 0, removedLines: 2 },
    ])
    expect(draft.pages).toEqual([])
  })

  it('refuses duplicate paths in the material pages', () => {
    // Two pages for one path mean two different answers to "what does this page say now", and the
    // checks would judge whichever one they happened to read first.
    const pages = [MEMORY_PAGE, { path: 'memory.md', content: '# Heading\nsomething else\n' }]
    expect(() => assembleDraft(input({ material: material({ pages }) }))).toThrow(
      DraftMaterialError,
    )
  })

  describe('on a rename, where one path survives and the other does not', () => {
    const patch = renamePatch('old.md', 'new.md')
    const newPage = { path: 'new.md', content: '# Heading\nnew line\n' }

    it('accepts the page of the surviving path only', () => {
      const draft = assembleDraft(input({ material: material({ patch, pages: [newPage] }) }))
      expect(draft.files).toEqual([
        { path: 'old.md', kind: 'removed', addedLines: 0, removedLines: 0 },
        { path: 'new.md', kind: 'added', addedLines: 1, removedLines: 1 },
      ])
    })

    it('refuses the page of the removed path', () => {
      const pages = [{ path: 'old.md', content: '# Heading\nold line\n' }]
      expect(() => assembleDraft(input({ material: material({ patch, pages }) }))).toThrow(
        DraftMaterialError,
      )
    })

    it('refuses both pages together', () => {
      const pages = [{ path: 'old.md', content: '# Heading\nold line\n' }, newPage]
      expect(() => assembleDraft(input({ material: material({ patch, pages }) }))).toThrow(
        DraftMaterialError,
      )
    })
  })

  it('compares paths byte for byte, so a page written another way is not that page', () => {
    // The parser normalizes a path to forward slashes, and the material comes from the workspace.
    // Comparing strictly means a material that spells the same page differently is refused, which
    // is the direction that fails closed: the alternative is a check reading a page it believes is
    // the one the diff touched.
    const pages = [{ path: './memory.md', content: '# Heading\nnew line\n' }]
    expect(() => assembleDraft(input({ material: material({ pages }) }))).toThrow(
      DraftMaterialError,
    )
  })
})
