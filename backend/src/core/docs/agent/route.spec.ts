import type { Coverage } from './coverage'
import type { Intent } from './intent'
import { FURTHER_CHANGES, routeRequest } from './route'

const COVERAGES: Coverage[] = ['documented', 'not-documented', 'cannot-look']

const change = (fields: Partial<Intent>): Intent => ({
  kind: 'change',
  adds: false,
  removes: false,
  verdict: 'none',
  ...fields,
})

const question: Intent = { kind: 'question', adds: false, removes: false, verdict: 'none' }

describe('routeRequest', () => {
  it('answers a question whatever the knowledge base said', () => {
    // Row one of the table, and the one row that overlaps another: a question on a degraded search
    // matches row one and row eight both. The table is read top to bottom, so the question wins,
    // and that is the right way round. Row eight exists to keep a degraded search from producing a
    // not-found sentence or a code analysis, and a question produces neither.
    for (const coverage of COVERAGES) {
      expect(routeRequest(question, coverage, false)).toEqual({ kind: 'answer' })
      expect(routeRequest(question, coverage, true)).toEqual({ kind: 'answer' })
    }
  })

  it('returns the pages and asks when the user passed no verdict on them', () => {
    expect(routeRequest(change({ adds: true }), 'documented', false)).toEqual({
      kind: 'return-pages',
    })
  })

  it('drafts an addition when the user calls the existing documentation too thin', () => {
    expect(routeRequest(change({ adds: true, verdict: 'too-thin' }), 'documented', false)).toEqual({
      kind: 'draft',
      direction: 'add',
      material: 'existing-pages',
    })
  })

  it('reports the ramifications before it drafts a removal', () => {
    expect(
      routeRequest(change({ removes: true, verdict: 'too-long' }), 'documented', false),
    ).toEqual({ kind: 'report-then-draft', direction: 'remove' })
  })

  // The ruling of 2026-09-17, in the table. A deployment whose corpus is a repository no wiki reader
  // writes back to holds every page with no target at all (`pages.ts`), so these four cases are the
  // rows that deployment actually walks.
  describe('when no page in hand is one this write path can edit', () => {
    it('does not draft a removal, so the person can be told where to make it', () => {
      expect(
        routeRequest(change({ removes: true, verdict: 'too-long' }), 'documented', false, false),
      ).toEqual({ kind: 'not-editable' })
    })

    it('does not draft a modification either, because the removing half cannot happen', () => {
      // A request that expands AND cuts is a modification. The verdict sends it to the addition
      // row, and `intent.removes` is what says the row cannot be walked: no wiki this path holds
      // carries the lines it would cut.
      expect(
        routeRequest(
          change({ adds: true, removes: true, verdict: 'too-thin' }),
          'documented',
          false,
          false,
        ),
      ).toEqual({ kind: 'not-editable' })
    })

    it('still drafts a pure addition, because it can live somewhere this path can write', () => {
      // "Prefer a real placement in a wiki the write path can address over refusing." The draft is
      // written as a delta that links to the page it is beside, which is `change-set-prompt.ts`'s
      // half of the same ruling.
      expect(
        routeRequest(change({ adds: true, verdict: 'too-thin' }), 'documented', false, false),
      ).toEqual({ kind: 'draft', direction: 'add', material: 'existing-pages' })
    })

    it('still returns the pages when the user passed no verdict, because nothing is changed', () => {
      for (const intent of [change({ adds: true }), change({ removes: true })]) {
        expect(routeRequest(intent, 'documented', false, false)).toEqual({ kind: 'return-pages' })
      }
    })

    it('decides nothing about the undocumented rows, which hold no page to be uneditable', () => {
      expect(routeRequest(change({ removes: true }), 'not-documented', false, false)).toEqual({
        kind: 'not-found',
      })
      expect(routeRequest(change({ adds: true }), 'not-documented', false, false)).toEqual({
        kind: 'analyze-code',
      })
    })
  })

  it('reads the material as editable when the caller says nothing about it', () => {
    // The default is the row every caller stood on before the parameter existed, and two callers
    // still rely on it: the use-case specs whose fixtures are pages of the wiki under test.
    const intent = change({ removes: true, verdict: 'too-long' })
    expect(routeRequest(intent, 'documented', false)).toEqual(
      routeRequest(intent, 'documented', false, true),
    )
  })

  it('ignores what the user supplied on the documented rows', () => {
    const intent = change({ adds: true, verdict: 'too-thin' })
    expect(routeRequest(intent, 'documented', true)).toEqual(
      routeRequest(intent, 'documented', false),
    )
  })

  it('finds nothing to remove when the topic is undocumented', () => {
    expect(routeRequest(change({ removes: true }), 'not-documented', false)).toEqual({
      kind: 'not-found',
    })
  })

  it('drafts from what the user supplied when the topic is undocumented', () => {
    expect(routeRequest(change({ adds: true }), 'not-documented', true)).toEqual({
      kind: 'draft',
      direction: 'add',
      material: 'user-supplied',
    })
  })

  it('analyzes the code when the topic is undocumented and the user supplied nothing', () => {
    expect(routeRequest(change({ adds: true }), 'not-documented', false)).toEqual({
      kind: 'analyze-code',
    })
  })

  it('reads no verdict on the undocumented rows, because there is no existing text to judge', () => {
    for (const verdict of ['none', 'too-thin', 'too-long'] as const) {
      expect(routeRequest(change({ adds: true, verdict }), 'not-documented', false)).toEqual({
        kind: 'analyze-code',
      })
    }
  })

  it('reports unavailable on a search that could not run, and never a not-found', () => {
    for (const intent of [change({ adds: true }), change({ removes: true })]) {
      for (const supplied of [true, false]) {
        const step = routeRequest(intent, 'cannot-look', supplied)
        expect(step).toEqual({ kind: 'unavailable' })
      }
    }
  })
})

describe('FURTHER_CHANGES', () => {
  it('asks about additions AND removals, which is the clause both returning rows owe', () => {
    // `UC-DOCAG-2` ends its first and its second scenario with "And the agent asks the user about
    // further additions or removals". A `RouteStep` carries no text, so the sentence lives here and
    // `DocAgentService` renders it into `followUp` on the `documented` and the `not-found` outcome.
    // A sentence naming one direction would answer half the clause and read as green.
    expect(FURTHER_CHANGES.trim()).not.toBe('')
    expect(FURTHER_CHANGES).toMatch(/add/i)
    expect(FURTHER_CHANGES).toMatch(/remov/i)
  })
})
