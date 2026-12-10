import { draftViewOf } from './draft-view'
import type { Draft } from '../../kb/write/write-shapes'

// A patch that modifies one page and deletes another, built as a line array: in a unified diff a
// leading space IS syntax, so a template literal an editor may re-indent would change the fixture
// without changing anything a reader of the test can see.
const PATCH = [
  'diff --git a/guidelines/node.md b/guidelines/node.md',
  '--- a/guidelines/node.md',
  '+++ b/guidelines/node.md',
  '@@ -1,3 +1,2 @@',
  ' # Node',
  '-The rule holds for the parser only, not for the writer.',
  '+The rule holds for the parser.',
  'diff --git a/notes/old.md b/notes/old.md',
  'deleted file mode 100644',
  '--- a/notes/old.md',
  '+++ /dev/null',
  '@@ -1,1 +0,0 @@',
  '-A stale note.',
  '',
].join('\n')

const draft = (over: Partial<Draft> = {}): Draft => ({
  chain: 'chain-1',
  id: 'draft-1',
  wiki: 'general-wiki',
  base: '4f2b8c1',
  patch: PATCH,
  files: [
    { path: 'guidelines/node.md', kind: 'modified', addedLines: 1, removedLines: 1 },
    { path: 'notes/old.md', kind: 'removed', addedLines: 0, removedLines: 1 },
  ],
  pages: [{ path: 'guidelines/node.md', content: '# Node\nThe rule holds for the parser.\n' }],
  rounds: 0,
  reviewRounds: 1,
  class: { kind: 'free' },
  checks: [],
  capped: false,
  createdAt: '2026-09-11T00:00:00.000Z',
  ...over,
})

describe('draftViewOf', () => {
  it('names the target file path and the kind of every piece', () => {
    expect(draftViewOf(draft()).pieces).toEqual([
      {
        path: 'guidelines/node.md',
        kind: 'modified',
        content: '# Node\nThe rule holds for the parser.\n',
        removedLineCount: 1,
      },
      { path: 'notes/old.md', kind: 'removed', removedLineCount: 1 },
    ])
  })

  it('reads the removed lines out of the patch, without the diff marker', () => {
    expect(draftViewOf(draft()).removedLines).toEqual([
      'The rule holds for the parser only, not for the writer.',
      'A stale note.',
    ])
  })

  it('keeps a removed line that starts with a dash of its own', () => {
    // One character is stripped, the marker, never a run of dashes. A removed thematic break comes
    // through the patch as `----` and has to reach the user as `---`.
    const patch = [
      '--- a/a.md',
      '+++ b/a.md',
      '@@ -1,2 +1,0 @@',
      '----',
      '-- a list item',
      '',
    ].join('\n')
    expect(draftViewOf(draft({ patch })).removedLines).toEqual(['---', '- a list item'])
  })

  it('carries the identity the second call authorizes', () => {
    expect(draftViewOf(draft())).toMatchObject({
      chain: 'chain-1',
      draftId: 'draft-1',
      wiki: 'general-wiki',
      base: '4f2b8c1',
    })
  })

  it('carries the review verdict when there is one, and leaves the field out when there is not', () => {
    expect(draftViewOf(draft({ review: { kind: 'approved' } })).review).toEqual({
      kind: 'approved',
    })
    expect('review' in draftViewOf(draft())).toBe(false)
  })

  // The budget every drafted answer asks the user to spend from, and said nothing about until now:
  // a person on their third round could not tell whether they had seven left or none.
  it('says how many feedback rounds the chain has spent', () => {
    expect(draftViewOf(draft({ rounds: 3 })).rounds).toBe(3)
    expect(draftViewOf(draft()).rounds).toBe(0)
  })

  describe('what one round changed, against the draft the user was last handed', () => {
    const page = (content: string) => ({ path: 'guidelines/node.md', content })
    const shown = draft({
      pages: [page('# Node\nThe rule holds for the parser.\nThe writer follows later.\n')],
    })

    it('is absent on the first draft of a chain, where there is nothing to compare against', () => {
      expect('sinceLastRound' in draftViewOf(shown)).toBe(false)
    })

    // The measured case of the whole field. Against the BASE this round removes nothing, because
    // the chain added the page in an earlier round, so `removedLines` and `removedLineCount` are
    // both honestly zero and the person is given no way to see that their line went.
    const ADDS_ONLY = [
      'diff --git a/guidelines/node.md b/guidelines/node.md',
      '--- a/guidelines/node.md',
      '+++ b/guidelines/node.md',
      '@@ -1,1 +1,2 @@',
      ' # Node',
      '+The rule holds for the parser.',
      '',
    ].join('\n')

    it('names the lines the round took out, where the base diff reports none', () => {
      const next = draft({
        patch: ADDS_ONLY,
        pages: [page('# Node\nThe rule holds for the parser.\n')],
      })

      const view = draftViewOf(next, shown)

      expect(view.removedLines).toEqual([])
      expect(view.sinceLastRound).toEqual([
        {
          path: 'guidelines/node.md',
          addedLines: [],
          removedLines: ['The writer follows later.'],
        },
      ])
    })

    it('leaves out a page the round did not touch, and keeps the one it did', () => {
      const vue = { path: 'guidelines/vue.md', content: '# Vue\n' }
      const before = draft({ pages: [page('# Node\n'), vue] })
      const after = draft({ pages: [page('# Node\nA new rule.\n'), vue] })

      expect(draftViewOf(after, before).sinceLastRound).toEqual([
        { path: 'guidelines/node.md', addedLines: ['A new rule.'], removedLines: [] },
      ])
    })

    // A line the round only MOVED is not a line it changed. Without the subsequence match, every
    // line between the first and the last difference would be reported as removed and added again,
    // and the user would be reading edits that never happened.
    it('does not report a line the round only moved', () => {
      const before = draft({
        pages: [page('# Node\nThe parser is strict.\nThe writer follows.\nSee the guidelines.\n')],
      })
      const after = draft({
        pages: [page('# Node\nThe writer follows.\nThe writer is new.\nSee the guidelines.\n')],
      })

      expect(draftViewOf(after, before).sinceLastRound).toEqual([
        {
          path: 'guidelines/node.md',
          addedLines: ['The writer is new.'],
          removedLines: ['The parser is strict.'],
        },
      ])
    })

    // A page the round dropped out of the draft. Its text is gone from what the user is holding,
    // which is what this list answers; whether the wiki keeps its committed version is the base
    // diff's answer and `pieces` says whether the draft still names it.
    it('reports a page that left the draft as every line removed', () => {
      const before = draft({ pages: [page('# Node\nThe rule holds.\n')] })
      const after = draft({ pages: [] })

      expect(draftViewOf(after, before).sinceLastRound).toEqual([
        {
          path: 'guidelines/node.md',
          addedLines: [],
          removedLines: ['# Node', 'The rule holds.'],
        },
      ])
    })

    // Present and empty says the round changed no page text, which is a fact a reader can act on.
    // Absent says the comparison could not be made at all, and the two must not read alike.
    it('is present and empty for a round that changed no page', () => {
      expect(draftViewOf(shown, shown).sinceLastRound).toEqual([])
    })
  })

  it('is data, so it survives a JSON round trip unchanged', () => {
    // A cheap regression guard on this file only: it holds by construction today, and it is here to
    // catch the day somebody puts a `Date`, a `Map` or a class instance on the view. The claim in
    // `uc-docag-7.spec.ts` asserts the machine-readable clause where it can actually fail.
    const view = draftViewOf(draft())
    expect(JSON.parse(JSON.stringify(view))).toEqual(view)
  })
})
