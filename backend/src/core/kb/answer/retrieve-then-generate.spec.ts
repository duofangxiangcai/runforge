import type { KbReadService } from '../kb-read.service'
import type { SearchHit, SearchResult } from '../kb-shape'
import type { AnswerChunk, AnswerEvent, AnswerGenerator, RetrievedContext } from './answer.types'
import {
  degradedEvents,
  MAX_CONTEXT_CHARS,
  MAX_SECTION_CHARS,
  rehydrate,
  RetrieveThenGenerate,
  toAnswerChunk,
  toRetrievedContext,
} from './retrieve-then-generate'

async function collect(gen: AsyncIterable<AnswerEvent>): Promise<AnswerEvent[]> {
  const out: AnswerEvent[] = []
  for await (const ev of gen) out.push(ev)
  return out
}

function fakeRead(degraded?: SearchResult['degraded']): KbReadService {
  return {
    // A reader that resolves no section: the rehydration then keeps the retrieved snippets, which is
    // what every assertion below about the merge itself is written against. The rehydrating behaviour
    // has its own doubles further down.
    resolveCitation: jest.fn(async () => undefined),
    recordNoHits: jest.fn(),
    searchKb: jest.fn(async (query: string) => ({
      ...(degraded ? { degraded } : {}),
      query,
      asOf: '2026-07-14T00:00:00Z',
      indexVersion: 1,
      // Two hits in two documents, which is the whole point of the multi-query merge this class
      // wraps: with a single hit, "hands over the hits" and "hands over hits[0]" look the same.
      hits: [
        {
          title: 'SEPA export',
          source: 'confluence',
          score: 0.02,
          citation: 'confluence://billing/sepa#export',
          snippet: 'exported nightly',
          via: {
            source: 'confluence',
            documentId: 'confluence:billing/sepa',
            anchor: 'export',
            url: 'https://x',
          },
        },
        {
          title: 'Payroll run',
          source: 'confluence',
          score: 0.01,
          citation: 'confluence://hr/payroll#run',
          snippet: 'runs on the 25th',
          via: {
            source: 'confluence',
            documentId: 'confluence:hr/payroll',
            anchor: 'run',
            url: 'https://y',
          },
        },
      ],
    })),
  } as unknown as KbReadService
}

function fakeInner(): AnswerGenerator {
  return {
    async *generate(question: string, retrieved: RetrievedContext): AsyncIterable<AnswerEvent> {
      yield { type: 'token', text: `${retrieved.chunks.length} chunk(s) for "${question}"` }
      yield { type: 'citations', citations: [] }
      yield { type: 'done' }
    },
  }
}

describe('RetrieveThenGenerate', () => {
  // One question is one search as far as the telemetry goes: the variants do not record themselves,
  // and the merged result is recorded once.
  it('records the question once and keeps its variants from recording', async () => {
    const read = fakeRead()
    const rtg = new RetrieveThenGenerate(read, fakeInner())
    const merged = await rtg.retrieve('Where is the SEPA mandate stored? Which table?', 'wang', 5)

    const calls = (read.searchKb as jest.Mock).mock.calls
    expect(calls.length).toBeGreaterThan(1)
    for (const call of calls) expect(call[3]).toEqual({ record: false })
    expect(read.recordNoHits).toHaveBeenCalledTimes(1)
    expect(read.recordNoHits).toHaveBeenCalledWith(
      'Where is the SEPA mandate stored? Which table?',
      'wang',
      merged,
    )
  })

  it('retrieve() passes username through to KbReadService.searchKb via multiQuerySearch', async () => {
    const read = fakeRead()
    const rtg = new RetrieveThenGenerate(read, fakeInner())
    const result = await rtg.retrieve('how is sepa exported?', 'wang', 5)
    expect(result.hits).toHaveLength(2)
    expect((read.searchKb as jest.Mock).mock.calls[0][1]).toBe('wang')
  })

  // ── carrying `degraded` to the answer layer (design 2026-08-04 §6.1, human ruling 2026-08-04).
  // `retrieve()` used to return `SearchHit[]`, which threw the merged result — and with it the only
  // evidence that the silence was untrustworthy — away one call before the generator.
  it('retrieve() hands back the merged result, degraded included', async () => {
    const rtg = new RetrieveThenGenerate(fakeRead({ reason: 'embedder-unavailable' }), fakeInner())
    const result = await rtg.retrieve('how is sepa exported?', 'wang', 5)
    expect(result.degraded).toEqual({ reason: 'embedder-unavailable' })
  })

  it('generate() emits the caveat BEFORE the first token of the answer it qualifies', async () => {
    const rtg = new RetrieveThenGenerate(fakeRead({ reason: 'grants-unavailable' }), fakeInner())
    const events = await collect(rtg.generate('how is sepa exported?', 'wang', { limit: 5 }))
    expect(events[0]).toEqual({ type: 'degraded', reason: 'grants-unavailable' })
    expect(events[1]).toMatchObject({ type: 'token' })
    // Still an answer, not an error: degradation qualifies the answer, it does not replace it.
    expect(events.at(-1)).toEqual({ type: 'done' })
  })

  it('generate() emits no caveat when the retrieval was trustworthy', async () => {
    const rtg = new RetrieveThenGenerate(fakeRead(), fakeInner())
    const events = await collect(rtg.generate('how is sepa exported?', 'wang'))
    expect(events.some((e) => e.type === 'degraded')).toBe(false)
    expect(events[0]).toMatchObject({ type: 'token' })
  })
  it('generate() retrieves then hands AnswerChunks to the inner generator', async () => {
    const rtg = new RetrieveThenGenerate(fakeRead(), fakeInner())
    const events = await collect(rtg.generate('how is sepa exported?', 'wang', { limit: 5 }))
    expect(events[0]).toEqual({ type: 'token', text: '2 chunk(s) for "how is sepa exported?"' })
    expect(events.at(-1)).toEqual({ type: 'done' })
  })

  // A count alone would be pinned by the fixture's size; this pins identity and order, so dropping,
  // reordering or substituting a hit on the last step before the model all move an asserted value.
  // That step is the end of the multi-query merge: whatever is discarded here is discarded silently,
  // and the generator then answers from a context it has no way to know was cut.
  it('generate() hands over every merged hit, in rank order, not just the top one', async () => {
    const seen: RetrievedContext[] = []
    const capturing: AnswerGenerator = {
      async *generate(_question: string, retrieved: RetrievedContext): AsyncIterable<AnswerEvent> {
        seen.push(retrieved)
        yield { type: 'done' }
      },
    }
    const rtg = new RetrieveThenGenerate(fakeRead(), capturing)
    await collect(rtg.generate('how is sepa exported?', 'wang', { limit: 5 }))
    expect(seen[0].chunks).toEqual([
      {
        documentId: 'confluence:billing/sepa',
        anchor: 'export',
        title: 'SEPA export',
        snippet: 'exported nightly',
      },
      {
        documentId: 'confluence:hr/payroll',
        anchor: 'run',
        title: 'Payroll run',
        snippet: 'runs on the 25th',
      },
    ])
  })

  // The other half of design §6.1: the `degraded` EVENT precedes the prose, but the single-shot
  // generator also has to be told, or a template/CLI-only deployment writes "I couldn't find anything
  // in the knowledge base" over a dead embedder with nothing in the prose channel contradicting it.
  it('generate() tells the inner generator how trustworthy the retrieval was', async () => {
    const seen: RetrievedContext[] = []
    const capturing: AnswerGenerator = {
      async *generate(_question: string, retrieved: RetrievedContext): AsyncIterable<AnswerEvent> {
        seen.push(retrieved)
        yield { type: 'done' }
      },
    }
    const degraded = new RetrieveThenGenerate(
      fakeRead({ reason: 'embedder-unavailable' }),
      capturing,
    )
    await collect(degraded.generate('how is sepa exported?', 'wang', { limit: 5 }))
    expect(seen[0].degraded).toEqual({ reason: 'embedder-unavailable' })
    // Anti-vacuity: it is copied from the retrieval, not manufactured on every call.
    await collect(
      new RetrieveThenGenerate(fakeRead(), capturing).generate('how is sepa exported?', 'wang', {
        limit: 5,
      }),
    )
    expect(seen[1].degraded).toBeUndefined()
  })

  it('generateFrom() skips retrieval — generates directly from given chunks', async () => {
    const read = fakeRead()
    const rtg = new RetrieveThenGenerate(read, fakeInner())
    const chunks: AnswerChunk[] = [{ documentId: 'd', anchor: 'a', title: 'T', snippet: 's' }]
    const events = await collect(rtg.generateFrom('q', { chunks, degraded: undefined }))
    expect(events[0]).toEqual({ type: 'token', text: '1 chunk(s) for "q"' })
    expect(read.searchKb).not.toHaveBeenCalled()
  })
})

describe('degradedEvents', () => {
  it('turns a degraded result into exactly one event, and a healthy one into none', () => {
    expect(degradedEvents({ degraded: { reason: 'index-empty' } })).toEqual([
      { type: 'degraded', reason: 'index-empty' },
    ])
    expect(degradedEvents({})).toEqual([])
  })
})

describe('toAnswerChunk', () => {
  it('flattens a SearchHit into an AnswerChunk', () => {
    const chunk = toAnswerChunk({
      title: 'T',
      source: 'confluence',
      score: 1,
      citation: 'confluence://a#b',
      snippet: 'S',
      via: { source: 'confluence', documentId: 'confluence:a', anchor: 'b', url: 'https://x' },
    })
    expect(chunk).toEqual({ documentId: 'confluence:a', anchor: 'b', title: 'T', snippet: 'S' })
  })
})

describe('toRetrievedContext', () => {
  const hits = [
    {
      title: 'T',
      source: 'confluence' as const,
      score: 1,
      citation: 'confluence://a#b',
      snippet: 'S',
      via: {
        source: 'confluence' as const,
        documentId: 'confluence:a',
        anchor: 'b',
        url: 'https://x',
      },
    },
    {
      title: 'U',
      source: 'confluence' as const,
      score: 0.5,
      citation: 'confluence://c#d',
      snippet: 'S2',
      via: {
        source: 'confluence' as const,
        documentId: 'confluence:c',
        anchor: 'd',
        url: 'https://y',
      },
    },
  ]

  it('flattens every hit in order and carries the retrieval’s trustworthiness with them', () => {
    expect(toRetrievedContext({ hits, degraded: { reason: 'reranker-unavailable' } })).toEqual({
      chunks: [
        { documentId: 'confluence:a', anchor: 'b', title: 'T', snippet: 'S' },
        { documentId: 'confluence:c', anchor: 'd', title: 'U', snippet: 'S2' },
      ],
      degraded: { reason: 'reranker-unavailable' },
    })
  })

  it('leaves `degraded` undefined for a trustworthy retrieval', () => {
    expect(toRetrievedContext({ hits, degraded: undefined }).degraded).toBeUndefined()
  })
})

// ── rehydration: the generator answers from the heading section, not from the embedding chunk.
describe('rehydrate', () => {
  // The measured shape: the section "Systemüberblick" was split into two chunks, retrieval returned
  // the second one (the bullet list) and the answer was written without the first (the diagram that
  // carries the actual call chain).
  const DIAGRAM =
    '# Systemüberblick\n\n```\nBrowser -> sampleapp-frontend -> sampleapp-pca -> PSA\n```'
  const BULLETS = '- **sampleapp-core** ist reine Maven-Lib\n- **sampleapp-pca** ist der Adapter'

  function hit(
    anchor: string,
    snippet: string,
    documentId = 'gitlab:projects/sampleapp/sampleapp',
  ) {
    return {
      title: 'SampleApp (Plattform)',
      source: 'gitlab' as const,
      score: 0.02,
      citation: `gitlab://${documentId}#${anchor}`,
      snippet,
      via: { source: 'gitlab' as const, documentId, anchor, url: 'https://x' },
    }
  }

  function reader(sections: Record<string, string>, username?: string[]) {
    return {
      resolveCitation: jest.fn(async (documentId: string, anchor: string, user: string) => {
        username?.push(user)
        const snippet = sections[`${documentId}#${anchor}`]
        return snippet ? { document: {}, anchor, snippet } : undefined
      }),
    } as unknown as KbReadService
  }

  // The one that matters: the sibling chunk the model never saw is in the source body it is handed,
  // and it is there as markdown rather than as a single collapsed line.
  it('hands over the section the reader resolves, not only the chunk that matched', async () => {
    const retrieved = await rehydrate(
      reader({ 'gitlab:projects/sampleapp/sampleapp#Systemüberblick': DIAGRAM }),
      { hits: [hit('Systemüberblick', BULLETS.replace(/\s+/g, ' '))], degraded: undefined },
      'wang',
    )
    expect(retrieved.chunks).toHaveLength(1)
    expect(retrieved.chunks[0].snippet).toContain('sampleapp-frontend -> sampleapp-pca')
    expect(retrieved.chunks[0].snippet).toContain('```')
    // …and what retrieval itself found is still there, after it: both pieces, not one of them.
    expect(retrieved.chunks[0].snippet).toContain('sampleapp-core** ist reine Maven-Lib')
  })

  it('collapses two hits of one section into one source and keeps both their bodies', async () => {
    const retrieved = await rehydrate(
      reader({ 'gitlab:projects/sampleapp/sampleapp#Systemüberblick': DIAGRAM }),
      {
        hits: [hit('Systemüberblick', 'first piece'), hit('Systemüberblick', 'second piece')],
        degraded: undefined,
      },
      'wang',
    )
    expect(retrieved.chunks).toHaveLength(1)
    expect(retrieved.chunks[0].snippet).toContain('first piece')
    expect(retrieved.chunks[0].snippet).toContain('second piece')
  })

  // Anti-duplication: the retrieved snippet of an unsplit section IS the resolved text with its
  // whitespace collapsed, so without the containment check the model would be shown every such section
  // twice and could cite the same place under two numbers.
  it('does not repeat the resolved text when the retrieved snippet is the same chunk', async () => {
    const retrieved = await rehydrate(
      reader({ 'gitlab:a#A': 'Line one.\nLine two.' }),
      { hits: [hit('A', 'Line one. Line two.', 'gitlab:a')], degraded: undefined },
      'wang',
    )
    expect(retrieved.chunks[0].snippet).toBe('Line one.\nLine two.')
  })

  it('keeps the retrieved snippet when the reader resolves nothing', async () => {
    const retrieved = await rehydrate(
      reader({}),
      { hits: [hit('A', 'only the snippet', 'gitlab:a')], degraded: undefined },
      'wang',
    )
    expect(retrieved.chunks[0].snippet).toBe('only the snippet')
  })

  // A read that fails must not cost an answer retrieval already produced.
  it('falls back to the snippets when the reader throws', async () => {
    const throwing = {
      resolveCitation: jest.fn(async () => {
        throw new Error('store unreachable')
      }),
    } as unknown as KbReadService
    const retrieved = await rehydrate(
      throwing,
      { hits: [hit('A', 'only the snippet', 'gitlab:a')], degraded: undefined },
      'wang',
    )
    expect(retrieved.chunks[0].snippet).toBe('only the snippet')
  })

  // The rehydrating read goes through the reader's own visibility check, and it can only do that if it
  // is told who is asking; reading a section back under the wrong name would hand the model text the
  // asker is not allowed to see.
  it('resolves as the asking user', async () => {
    const seen: string[] = []
    await rehydrate(
      reader({ 'gitlab:a#A': 'body' }, seen),
      { hits: [hit('A', 's', 'gitlab:a')], degraded: undefined },
      'wang',
    )
    expect(seen).toEqual(['wang'])
  })

  it('carries `degraded` across, and reads nothing at all for an empty retrieval', async () => {
    const read = reader({})
    const retrieved = await rehydrate(
      read,
      { hits: [] as SearchHit[], degraded: { reason: 'embedder-unavailable' } },
      'wang',
    )
    expect(retrieved).toEqual({ chunks: [], degraded: { reason: 'embedder-unavailable' } })
    expect(read.resolveCitation).not.toHaveBeenCalled()
  })

  // ── the size budget. A heading section is whatever an author wrote under one heading: the corpus
  // this runs on holds one of 144739 characters, so an unbounded join makes the prompt size a property
  // of the wiki rather than of this code.
  const LINES = Array.from({ length: 600 }, (_, i) => `line ${i} of the release procedure`)
  const LONG = LINES.join('\n')

  it('cuts a source over the per-source cap and says in its body how much is missing', async () => {
    const retrieved = await rehydrate(
      reader({ 'gitlab:a#A': LONG }),
      { hits: [hit('A', LINES[500], 'gitlab:a')], degraded: undefined },
      'wang',
    )
    const shown = retrieved.chunks[0].snippet
    // The cap plus the note and the one matched passage the note announces, nothing like the 21 KB.
    expect(shown.length).toBeLessThanOrEqual(MAX_SECTION_CHARS + 200)
    expect(shown).toContain(LINES[0])
    expect(shown).not.toContain(LINES[599])
    // An answer written from this must not be able to speak for the part that is missing, so the body
    // says the section is cut and by how much, in the text the model reads.
    expect(shown).toContain('section cut here')
    expect(shown).toContain(String(LONG.length))
  })

  // The dedup runs against what is actually SHOWN. Checking it against the whole resolved section would
  // drop exactly the passage the question reached, because that passage is in the section and the
  // section's tail is what was cut.
  it('keeps the passage the search matched when it lies beyond the cut', async () => {
    const retrieved = await rehydrate(
      reader({ 'gitlab:a#A': LONG }),
      { hits: [hit('A', LINES[500], 'gitlab:a')], degraded: undefined },
      'wang',
    )
    const shown = retrieved.chunks[0].snippet
    expect(shown).toContain('section cut here')
    expect(shown).toContain(LINES[500])
    // And it arrives after the note, which is where it sits in the document.
    expect(shown.indexOf('section cut here')).toBeLessThan(shown.indexOf(LINES[500]))
  })

  it('leaves a section that fits whole, with no note about a cut', async () => {
    const retrieved = await rehydrate(
      reader({ 'gitlab:a#A': DIAGRAM }),
      { hits: [hit('A', 'Browser', 'gitlab:a')], degraded: undefined },
      'wang',
    )
    expect(retrieved.chunks[0].snippet).toBe(DIAGRAM)
    expect(retrieved.chunks[0].snippet).not.toContain('section cut here')
  })

  it('bounds the whole context, and still gives the last source its section head', async () => {
    const anchors = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']
    const sections = Object.fromEntries(anchors.map((a) => [`gitlab:a#${a}`, LONG]))
    const retrieved = await rehydrate(
      reader(sections),
      {
        hits: anchors.map((a) => hit(a, LINES[500], 'gitlab:a')),
        degraded: undefined,
      },
      'wang',
    )
    const total = retrieved.chunks.reduce((n, c) => n + c.snippet.length, 0)
    // Eight unbounded sections would be ~173 KB. The ceiling is the context budget plus the per-source
    // floor that keeps a rank-low source from being emptied out.
    expect(total).toBeLessThanOrEqual(MAX_CONTEXT_CHARS + anchors.length * 1000)
    expect(total).toBeGreaterThan(MAX_CONTEXT_CHARS)
    // No source is dropped or left with less than its own head plus what the search matched in it.
    expect(retrieved.chunks).toHaveLength(8)
    const last = retrieved.chunks[7].snippet
    expect(last).toContain(LINES[0])
    expect(last).toContain(LINES[500])
    // The budget is spent in rank order, so the last source is the one that had to give way.
    expect(last.length).toBeLessThan(retrieved.chunks[0].snippet.length)
  })

  it('generate() is what the fast path actually hands the inner generator', async () => {
    const seen: RetrievedContext[] = []
    const capturing: AnswerGenerator = {
      async *generate(_question: string, retrieved: RetrievedContext): AsyncIterable<AnswerEvent> {
        seen.push(retrieved)
        yield { type: 'done' }
      },
    }
    const read = fakeRead()
    ;(read.resolveCitation as jest.Mock).mockImplementation(
      async (_id: string, anchor: string) => ({
        anchor,
        snippet: `full section for ${anchor}`,
      }),
    )
    await collect(new RetrieveThenGenerate(read, capturing).generate('q', 'wang', { limit: 5 }))
    expect(seen[0].chunks.map((c) => c.snippet)).toEqual([
      'full section for export\n\nexported nightly',
      'full section for run\n\nruns on the 25th',
    ])
  })
})
