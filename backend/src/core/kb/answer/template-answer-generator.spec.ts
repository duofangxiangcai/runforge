import { DEFAULT_SNIPPET_MAX } from '../search-hit'
import { CUT_MARKER } from './retrieve-then-generate'
import { TemplateAnswerGenerator } from './template-answer-generator'
import type { AnswerChunk, AnswerEvent, RetrievedContext } from './answer.types'

async function collect(gen: AsyncIterable<AnswerEvent>): Promise<AnswerEvent[]> {
  const out: AnswerEvent[] = []
  for await (const ev of gen) {
    out.push(ev)
  }
  return out
}

const CHUNKS: AnswerChunk[] = [
  {
    documentId: 'confluence:billing/sepa-mandate',
    anchor: 'Nightly run',
    title: 'SEPA mandate export',
    snippet: 'The export job writes one file per mandate.',
  },
  {
    documentId: 'confluence:finance/rechnung-lauf',
    anchor: 'Abrechnung',
    title: 'Invoice run',
    snippet: 'Billing bundles open items.',
  },
]

const from = (
  chunks: AnswerChunk[],
  degraded?: RetrievedContext['degraded'],
): RetrievedContext => ({
  chunks,
  degraded,
})

function textOf(events: AnswerEvent[]): string {
  return events
    .filter((e) => e.type === 'token')
    .map((e) => (e as Extract<AnswerEvent, { type: 'token' }>).text)
    .join('')
}

function citationsOf(events: AnswerEvent[]): Extract<AnswerEvent, { type: 'citations' }> {
  return events.find((e) => e.type === 'citations') as Extract<AnswerEvent, { type: 'citations' }>
}

describe('TemplateAnswerGenerator', () => {
  const gen = new TemplateAnswerGenerator()

  it('emits token → citations → done, citing only retrieved chunks', async () => {
    const events = await collect(gen.generate('how are mandates exported?', from(CHUNKS)))
    expect(events.at(-1)).toEqual({ type: 'done' })
    expect(textOf(events)).toContain('export job writes one file per mandate')
    const cites = citationsOf(events).citations
    expect(cites.length).toBeGreaterThan(0)
    expect(
      cites.every((c) =>
        CHUNKS.some((k) => k.documentId === c.documentId && k.anchor === c.anchor),
      ),
    ).toBe(true)
  })

  // The prose STATES a count and names the titles, so the citation list is not free to be shorter:
  // "drawn from 2 cited sources (SEPA mandate export, Invoice run)" with only one clickable citation
  // is an answer that contradicts itself. The two assertions above cannot see that — `length > 0` is
  // satisfied by one, and `every(...)` only gets easier as the list shrinks — so the count the prose
  // claims is read back out of the prose and compared, and identity+order is pinned.
  it('cites every source the prose says it drew from, in order', async () => {
    const events = await collect(gen.generate('how are mandates exported?', from(CHUNKS)))
    const cites = citationsOf(events).citations
    const claimed = /drawn from (\d+) cited source/.exec(textOf(events))
    expect(claimed).not.toBeNull()
    expect(cites).toHaveLength(Number(claimed?.[1]))
    expect(cites).toEqual([
      {
        documentId: 'confluence:billing/sepa-mandate',
        anchor: 'Nightly run',
        label: 'SEPA mandate export · Nightly run',
      },
      {
        documentId: 'confluence:finance/rechnung-lauf',
        anchor: 'Abrechnung',
        label: 'Invoice run · Abrechnung',
      },
    ])
  })

  // Two documents of one repository that open with the same heading get the same title, and used to
  // render the same label twice in one list. Here too, and here the absence of `marker` is the point as
  // well: this prose names its sources in words and carries no [n] for a reader to resolve, so an
  // invented number would be the lie the field exists to avoid (answer.types.ts).
  it('separates two labels that would render the same, and marks none of them', async () => {
    const colliding: AnswerChunk[] = [
      { documentId: 'gitlab:pk/README', anchor: 'Index', title: 'pk', snippet: 'a' },
      { documentId: 'gitlab:pk/CLAUDE', anchor: 'Index', title: 'pk', snippet: 'b' },
    ]
    const cites = citationsOf(await collect(gen.generate('q', from(colliding)))).citations
    expect(cites.map((c) => c.label)).toEqual(['pk (README) · Index', 'pk (CLAUDE) · Index'])
    expect(cites.every((c) => c.marker === undefined)).toBe(true)
  })

  // …and the same agreement above MAX_CITED, where `cited` is a strict prefix of `chunks`. A 2-chunk
  // fixture alone cannot tell "cites everything it was given" from "cites everything it claimed".
  it('holds the same agreement when the pool is larger than the citation cap', async () => {
    const many: AnswerChunk[] = Array.from({ length: 5 }, (_, i) => ({
      documentId: `confluence:doc-${i}`,
      anchor: `a${i}`,
      title: `Doc ${i}`,
      snippet: `snippet ${i}`,
    }))
    const events = await collect(gen.generate('q', from(many)))
    const cites = citationsOf(events).citations
    const text = textOf(events)
    expect(/drawn from 3 cited sources/.test(text)).toBe(true)
    expect(cites.map((c) => c.documentId)).toEqual([
      'confluence:doc-0',
      'confluence:doc-1',
      'confluence:doc-2',
    ])
    // The named titles and the clickable citations are the same three, not merely the same count.
    expect(text).toContain('(Doc 0, Doc 1, Doc 2)')
  })

  // This generator is the fallback EVERY model failure lands on, and rehydration (WP-40.5) redefined
  // the field it quotes from under it: `snippet` was a whitespace-collapsed line of at most
  // DEFAULT_SNIPPET_MAX characters and is now the whole heading section, real markdown, up to
  // MAX_SECTION_CHARS = 4000, sometimes carrying the notes `rehydrate` writes for the MODEL.
  describe('the quoted passage is what a person can be shown', () => {
    // A section of the shape rehydration produces: markdown lines, well past the old budget, with
    // the cut note in the middle of it.
    const section = [
      '## Nightly run',
      '',
      ...Array.from(
        { length: 40 },
        (_, i) => `- step ${i}: the export job writes one file per mandate`,
      ),
      '',
      `[... ${CUT_MARKER}: 9000 of its 13000 characters are not shown ...]`,
      '[... what follows is a passage the search matched further down this same section ...]',
      '',
      'The run reconciles the ledger afterwards.',
    ].join('\n')
    const rehydrated: AnswerChunk[] = [{ ...CHUNKS[0], snippet: section }, CHUNKS[1]]

    it('cuts the rehydrated section back to the budget the snippet had', async () => {
      const text = textOf(
        await collect(gen.generate('how are mandates exported?', from(rehydrated))),
      )
      expect(section.length).toBeGreaterThan(DEFAULT_SNIPPET_MAX)
      // The quotation, not the whole answer: the sentences around it are this generator's own and
      // are not what ran over budget.
      const quoted = text.split('\n\n')[1]
      expect(quoted.length).toBeLessThanOrEqual(DEFAULT_SNIPPET_MAX)
      expect(quoted.endsWith('…')).toBe(true)
      // Still an answer about the right thing, so the cut is not just a way of saying nothing.
      expect(quoted).toContain('the export job writes one file per mandate')
    })

    it('never shows the internal note the cut was written for', async () => {
      const text = textOf(
        await collect(gen.generate('how are mandates exported?', from(rehydrated))),
      )
      expect(text).not.toContain(CUT_MARKER)
      expect(text).not.toContain('a passage the search matched further down')
      expect(text).not.toContain('[...')
    })

    it('leaves a snippet that is already short exactly as it is', async () => {
      // Anti-vacuity: the cut above must not be reachable by a generator that simply prints less.
      const text = textOf(await collect(gen.generate('q', from(CHUNKS))))
      expect(text).toContain('The export job writes one file per mandate.')
    })
  })

  it('with no chunks: says so and cites nothing (never invents)', async () => {
    const events = await collect(gen.generate('unknown thing', from([])))
    expect(citationsOf(events).citations).toEqual([])
    expect(textOf(events).toLowerCase()).toContain("couldn't find")
  })

  // design 2026-08-04 §6.1. "I couldn't find anything in the knowledge base for X" asserts a fact
  // about the CORPUS. Over a dead embedder that is an outage reported as an answer, and for a
  // template/CLI-only deployment (no Anthropic key → `agentic` is null) this prose is the only channel
  // there is — the structured `degraded` event reaches a UI, not a terminal.
  describe('a degraded retrieval is never reported as an answer', () => {
    it('does not claim the knowledge base is empty when retrieval was degraded', async () => {
      const events = await collect(
        gen.generate('sepa mandate', from([], { reason: 'embedder-unavailable' })),
      )
      const text = textOf(events)
      expect(text.toLowerCase()).not.toContain("couldn't find")
      expect(text.toLowerCase()).not.toContain('could not find')
      // …and says what actually happened, so the reader can act on it.
      expect(text).toContain('embedder-unavailable')
      expect(citationsOf(events).citations).toEqual([])
    })

    it('still says the plain thing when retrieval was trustworthy', async () => {
      // Anti-vacuity for the test above: the two paths really are different, and the honest
      // "nothing here" answer is not collateral damage.
      const text = textOf(await collect(gen.generate('sepa mandate', from([]))))
      expect(text.toLowerCase()).toContain("couldn't find")
      expect(text).not.toContain('degraded')
    })

    it('qualifies the prose even when a degraded retrieval did return hits', async () => {
      const text = textOf(
        await collect(gen.generate('sepa', from(CHUNKS, { reason: 'reranker-unavailable' }))),
      )
      expect(text).toContain('Based on the knowledge base')
      expect(text).toContain('reranker-unavailable')
    })

    it('leaves the no-question prompt alone', async () => {
      const text = textOf(await collect(gen.generate('  ', from([], { reason: 'index-empty' }))))
      expect(text).toContain('Ask a question')
    })
  })
})
