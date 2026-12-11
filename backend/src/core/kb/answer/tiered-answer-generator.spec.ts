import type { AnswerEvent, RetrievedContext } from './answer.types'
import { toRetrievedContext, type RetrieveThenGenerate } from './retrieve-then-generate'
import type { AgenticAnswerGenerator } from './agentic-answer-generator'
import {
  COSINE_SCALE,
  multiClauseQuestion,
  rerankedScale,
  resolveConfidenceThreshold,
  RRF_SCALE,
  TieredAnswerGenerator,
  UNKNOWN_SCALE,
} from './tiered-answer-generator'
import type { SearchResult } from '../kb-shape'

async function collect(gen: AsyncIterable<AnswerEvent>): Promise<AnswerEvent[]> {
  const out: AnswerEvent[] = []
  for await (const ev of gen) out.push(ev)
  return out
}

// `documentId` is a parameter because the coverage gate reads it: a pool that lies inside one document
// escalates whatever it scores (see `thinCoverage`), so a case that is about the SCORE gate has to hand
// over a pool that spans two, which the live merge does anyway: it caps each document at two chunks.
function hit(score: number, documentId = 'confluence:a') {
  return {
    title: 'T',
    source: 'confluence' as const,
    score,
    citation: `confluence://${documentId}#b`,
    snippet: 'S',
    via: { source: 'confluence' as const, documentId, anchor: 'b', url: 'https://x' },
  }
}

// Two documents, so only the score under test decides. The second hit is the weaker one, which also
// keeps "the STRONGEST hit is the signal" the thing the score assertions are about.
function spread(score: number) {
  return [hit(score), hit(score / 2, 'confluence:b')]
}

// `retrieve` hands back the whole merged SearchResult — the widening that carries `degraded` up to
// the answer layer. The double is typed as SearchResult on purpose: the production seam is cast
// through `as unknown as RetrieveThenGenerate`, so nothing but this annotation makes the compiler
// check that the double still speaks the contract it is standing in for.
function fakeFast(hits: ReturnType<typeof hit>[], degraded?: SearchResult['degraded']) {
  const result: SearchResult = {
    query: 'q',
    asOf: '2026-08-04T00:00:00Z',
    indexVersion: 3,
    hits,
    reranked: false,
    ...(degraded ? { degraded } : {}),
  }
  return {
    retrieve: jest.fn(async (): Promise<SearchResult> => result),
    // The real one reads each hit's heading section back through KbReadService; here the flat
    // projection is enough: what these cases are about is WHICH tier runs, and that the thing handed
    // to the fast path is the retrieval it just made rather than a rebuilt shape.
    rehydrate: jest.fn(async (r: Pick<SearchResult, 'hits' | 'degraded'>) => toRetrievedContext(r)),
    generateFrom: jest.fn((question: string, retrieved: RetrievedContext) =>
      (async function* (): AsyncIterable<AnswerEvent> {
        yield { type: 'token', text: `fast:${retrieved.chunks.length}` }
        yield { type: 'citations', citations: [] }
        yield { type: 'done' }
      })(),
    ),
  } as unknown as RetrieveThenGenerate
}

function fakeAgentic() {
  return {
    generate: jest.fn(async function* (): AsyncIterable<AnswerEvent> {
      yield { type: 'token', text: 'agentic answer' }
      yield { type: 'citations', citations: [] }
      yield { type: 'done' }
    }),
  } as unknown as AgenticAnswerGenerator
}

describe('TieredAnswerGenerator', () => {
  it('a confident top hit stays on the fast path', async () => {
    const fast = fakeFast(spread(0.03))
    const agentic = fakeAgentic()
    const tiered = new TieredAnswerGenerator(fast, agentic, null)
    const events = await collect(tiered.generate('q', 'wang', { limit: 5 }))
    expect(events[0]).toEqual({ type: 'token', text: 'fast:2' })
    expect(agentic.generate).not.toHaveBeenCalled()
  })

  it('a low-confidence top hit escalates to agentic', async () => {
    const fast = fakeFast([hit(0.001)])
    const agentic = fakeAgentic()
    const tiered = new TieredAnswerGenerator(fast, agentic, null)
    const events = await collect(tiered.generate('q', 'wang', { limit: 5 }))
    expect(events[0]).toEqual({ type: 'token', text: 'agentic answer' })
    expect(agentic.generate).toHaveBeenCalledWith('q', 'wang', { limit: 5 })
  })

  it('zero hits escalates to agentic regardless of any threshold', async () => {
    const fast = fakeFast([])
    const agentic = fakeAgentic()
    const tiered = new TieredAnswerGenerator(fast, agentic, null)
    await collect(tiered.generate('q', 'wang', { limit: 5 }))
    expect(agentic.generate).toHaveBeenCalled()
  })

  it('deepSearch=true escalates even with a confident top hit', async () => {
    const fast = fakeFast([hit(0.03)])
    const agentic = fakeAgentic()
    const tiered = new TieredAnswerGenerator(fast, agentic, null)
    const events = await collect(tiered.generate('q', 'wang', { limit: 5, deepSearch: true }))
    expect(events[0]).toEqual({ type: 'token', text: 'agentic answer' })
    // `deepSearch` is deliberately NOT forwarded — it is this tier's own escalation switch, and the
    // inner generator has no branch on it. Asserted with an exact object rather than left implicit:
    // passing `opts` through wholesale used to be indistinguishable from passing `{ limit }`, so the
    // decision had nothing pinning it.
    expect(agentic.generate).toHaveBeenCalledWith('q', 'wang', { limit: 5 })
  })

  it('with no agentic generator configured, always stays on the fast path (even deepSearch=true)', async () => {
    const fast = fakeFast([hit(0.001)])
    const tiered = new TieredAnswerGenerator(fast, null, null)
    const events = await collect(tiered.generate('q', 'wang', { limit: 5, deepSearch: true }))
    expect(events[0]).toEqual({ type: 'token', text: 'fast:1' })
  })

  it('a custom threshold is honored on a cosine-like scale: below it escalates', async () => {
    const fast = fakeFast([hit(0.72)])
    const agentic = fakeAgentic()
    const tiered = new TieredAnswerGenerator(fast, agentic, null, 0.8)
    const events = await collect(tiered.generate('q', 'wang', { limit: 5 }))
    expect(events[0]).toEqual({ type: 'token', text: 'agentic answer' })
    expect(agentic.generate).toHaveBeenCalledWith('q', 'wang', { limit: 5 })
  })

  it('a custom threshold is honored on a cosine-like scale: at/above it stays on the fast path', async () => {
    const fast = fakeFast(spread(0.85))
    const agentic = fakeAgentic()
    const tiered = new TieredAnswerGenerator(fast, agentic, null, 0.8)
    const events = await collect(tiered.generate('q', 'wang', { limit: 5 }))
    expect(events[0]).toEqual({ type: 'token', text: 'fast:2' })
    expect(agentic.generate).not.toHaveBeenCalled()
  })

  it('a strong later hit keeps the fast path even when the first hit is weak (max-score confidence)', async () => {
    const fast = fakeFast([hit(0.5), hit(0.85, 'confluence:b')])
    const agentic = fakeAgentic()
    const tiered = new TieredAnswerGenerator(fast, agentic, null, 0.8)
    const events = await collect(tiered.generate('q', 'wang', { limit: 5 }))
    expect(events[0]).toEqual({ type: 'token', text: 'fast:2' })
    expect(agentic.generate).not.toHaveBeenCalled()
  })

  it('escalates only when EVERY hit is below threshold', async () => {
    const fast = fakeFast([hit(0.5), hit(0.7, 'confluence:b')])
    const agentic = fakeAgentic()
    const tiered = new TieredAnswerGenerator(fast, agentic, null, 0.8)
    const events = await collect(tiered.generate('q', 'wang', { limit: 5 }))
    expect(events[0]).toEqual({ type: 'token', text: 'agentic answer' })
  })

  // ── the coverage gate (finding 2026-09-16: the score gate could only ever fire on zero hits).
  // KB_CONFIDENCE_THRESHOLD is 0.015 while the in-memory store's RRF scores start at 1/61 = 0.016393,
  // so this is the score a real deployment sees at its very weakest, and it clears the configured gate.
  it('escalates a pool that lies inside a single document, even at a score no threshold can catch', async () => {
    const fast = fakeFast([hit(0.016393), hit(0.016393)])
    const agentic = fakeAgentic()
    const tiered = new TieredAnswerGenerator(fast, agentic, null)
    const events = await collect(tiered.generate('q', 'wang', { limit: 5 }))
    expect(events[0]).toEqual({ type: 'token', text: 'agentic answer' })
    expect(agentic.generate).toHaveBeenCalled()
  })

  // The other half, or the gate would simply be "escalate always": the same weak RRF score across two
  // documents is a pool the merge could spread, and escalation costs 20-50x.
  it('does not escalate the same weak scores once they span two documents', async () => {
    const fast = fakeFast([hit(0.016393), hit(0.016393, 'confluence:b')])
    const agentic = fakeAgentic()
    const tiered = new TieredAnswerGenerator(fast, agentic, null)
    const events = await collect(tiered.generate('q', 'wang', { limit: 5 }))
    expect(events[0]).toEqual({ type: 'token', text: 'fast:2' })
    expect(agentic.generate).not.toHaveBeenCalled()
  })

  // ── carrying `degraded` to the answer layer (design 2026-08-04 §6.1, human ruling 2026-08-04).
  // This generator consumes `fast.retrieve` directly and never `fast.generate`, so if it drops the
  // merged result nothing downstream can recover it.
  it('emits the retrieval caveat before the fast path answer it qualifies', async () => {
    const fast = fakeFast(spread(0.03), { reason: 'embedder-unavailable' })
    const tiered = new TieredAnswerGenerator(fast, fakeAgentic(), null)
    const events = await collect(tiered.generate('q', 'wang', { limit: 5 }))
    expect(events[0]).toEqual({ type: 'degraded', reason: 'embedder-unavailable' })
    expect(events[1]).toEqual({ type: 'token', text: 'fast:2' })
  })

  // The structured event is not enough on its own: it reaches a UI that branches on it, while the
  // PROSE is the only channel a template/CLI-only deployment has. So the single-shot generator has to
  // be TOLD, not just preceded — this is the fast-path half of the widened AnswerGenerator seam.
  it('hands the fast path the retrieval’s trustworthiness, not only its hits', async () => {
    const fast = fakeFast(spread(0.03), { reason: 'grants-unavailable' })
    const tiered = new TieredAnswerGenerator(fast, fakeAgentic(), null)
    await collect(tiered.generate('q', 'wang', { limit: 5 }))
    const handed = jest.mocked(fast.generateFrom).mock.calls[0][1]
    expect(handed.degraded).toEqual({ reason: 'grants-unavailable' })
    expect(handed.chunks).toHaveLength(2)
  })

  // The fast path's own rehydration, not the raw hits: an answer written on this branch has to stand on
  // the same heading sections as one written by `fast.generate`, or the quality of the context would
  // depend on which tier happened to run.
  it('hands over the rehydrated context, read as the asking user', async () => {
    const fast = fakeFast(spread(0.03))
    await collect(new TieredAnswerGenerator(fast, fakeAgentic(), null).generate('q', 'wang'))
    expect(jest.mocked(fast.rehydrate)).toHaveBeenCalledWith(expect.anything(), 'wang')
    expect(jest.mocked(fast.generateFrom).mock.calls[0][1]).toBe(
      await jest.mocked(fast.rehydrate).mock.results[0].value,
    )
  })

  it('leaves it undefined when the retrieval was trustworthy', async () => {
    // Anti-vacuity for the above: `degraded` is copied across, not manufactured.
    const fast = fakeFast(spread(0.03))
    await collect(
      new TieredAnswerGenerator(fast, fakeAgentic(), null).generate('q', 'wang', { limit: 5 }),
    )
    expect(jest.mocked(fast.generateFrom).mock.calls[0][1].degraded).toBeUndefined()
  })

  // The dangerous shape: a dead embedder returns zero hits, zero hits is exactly what triggers
  // escalation, and the agentic loop then searches through the same dead embedder. Without this the
  // stream is indistinguishable from "the KB genuinely has nothing".
  it('emits the caveat BEFORE escalating, so the agentic answer is not read as trustworthy', async () => {
    const fast = fakeFast([], { reason: 'index-empty' })
    const agentic = fakeAgentic()
    const tiered = new TieredAnswerGenerator(fast, agentic, null)
    const events = await collect(tiered.generate('q', 'wang', { limit: 5 }))
    expect(events[0]).toEqual({ type: 'degraded', reason: 'index-empty' })
    expect(events[1]).toEqual({ type: 'token', text: 'agentic answer' })
    expect(agentic.generate).toHaveBeenCalled()
  })

  // The caveat is still emitted when there is no agentic generator to escalate to.
  it('emits the caveat on the no-agentic path too', async () => {
    const fast = fakeFast([hit(0.001)], { reason: 'reranker-unavailable' })
    const events = await collect(
      new TieredAnswerGenerator(fast, null, null).generate('q', 'wang', {
        limit: 5,
        deepSearch: true,
      }),
    )
    expect(events[0]).toEqual({ type: 'degraded', reason: 'reranker-unavailable' })
  })

  // The false-positive half: a signal that fires on a healthy search trains the caller to ignore it.
  it('a trustworthy retrieval emits no caveat at all, on either branch', async () => {
    const fastEvents = await collect(
      new TieredAnswerGenerator(fakeFast(spread(0.03)), fakeAgentic(), null).generate('q', 'wang', {
        limit: 5,
      }),
    )
    const agenticEvents = await collect(
      new TieredAnswerGenerator(fakeFast([]), fakeAgentic(), null).generate('q', 'wang', {
        limit: 5,
      }),
    )
    expect(fastEvents.some((e) => e.type === 'degraded')).toBe(false)
    expect(agenticEvents.some((e) => e.type === 'degraded')).toBe(false)
  })
})

// ── the code-search channel (spec 2026-08-11 §3.1). The doubles below say only WHICH generator ran:
// a fast path whose own token can never be mistaken for either agentic marker, and two agentic
// stand-ins that report nothing but their own identity.

// Zero hits → lowConfidence → escalation is unconditional, so these tests isolate the CHOICE of
// generator from the decision to escalate at all.
function fastWithNoHits() {
  return fakeFast([])
}

// 0.99 clears the default 0.015 threshold by a wide margin, across two documents so the coverage gate
// does not fire either, so no escalation on any scale this repo ships with.
function fastWithConfidentHit() {
  return fakeFast(spread(0.99))
}

function markerAgentic(mark: string) {
  return {
    generate: async function* (): AsyncIterable<AnswerEvent> {
      yield { type: 'token', text: mark }
      yield { type: 'done' }
    },
  } as unknown as AgenticAnswerGenerator
}

async function textOf(events: AsyncIterable<AnswerEvent>): Promise<string> {
  let out = ''
  for await (const ev of events) {
    if (ev.type === 'token') out += ev.text
  }
  return out
}

describe('the code-search channel of TieredAnswerGenerator', () => {
  it('when codeSearch is true and it escalates, it takes the generator with the code tools', async () => {
    const gen = new TieredAnswerGenerator(
      fastWithNoHits(),
      markerAgentic('PLAIN'),
      markerAgentic('WITH-CODE'),
    )
    expect(await textOf(gen.generate('q', 'u', { codeSearch: true }))).toContain('WITH-CODE')
  })

  it('when codeSearch is absent it takes the original one — non-admin behaviour does not change by a single byte', async () => {
    const gen = new TieredAnswerGenerator(
      fastWithNoHits(),
      markerAgentic('PLAIN'),
      markerAgentic('WITH-CODE'),
    )
    expect(await textOf(gen.generate('q', 'u'))).toContain('PLAIN')
  })

  it('when codeSearch is true but the code channel is not configured (null), it falls back to the plain agentic one instead of not escalating', async () => {
    const gen = new TieredAnswerGenerator(fastWithNoHits(), markerAgentic('PLAIN'), null)
    expect(await textOf(gen.generate('q', 'u', { codeSearch: true }))).toContain('PLAIN')
  })

  it('when codeSearch is true but it should not escalate at all (a high-confidence hit), neither agentic one runs', async () => {
    const gen = new TieredAnswerGenerator(
      fastWithConfidentHit(),
      markerAgentic('PLAIN'),
      markerAgentic('WITH-CODE'),
    )
    // Both the event list and the answer text have to be looked at. If you only look at the text,
    // hoisting `if (useCode) yield ...` out of `if (escalateTo && ...)` leaves **this whole file
    // green** — that mutant would make a request running on the fast path announce "searching the
    // code…" as well, and the frontend would then show a status that never gets any code results.
    const types: string[] = []
    let text = ''
    for await (const ev of gen.generate('q', 'u', { codeSearch: true })) {
      types.push(ev.type)
      if (ev.type === 'token') text += ev.text
    }
    expect(text).not.toContain('WITH-CODE')
    expect(text).not.toContain('PLAIN')
    expect(types).not.toContain('code_search_started')
  })

  // `code_search_started` ordering (answer.types.ts): emitted before escalation, so it necessarily
  // precedes any token the inner generator produces — same rationale as `degraded`.
  it('when it takes the code channel, it emits code_search_started once before the first token', async () => {
    const gen = new TieredAnswerGenerator(
      fastWithNoHits(),
      markerAgentic('PLAIN'),
      markerAgentic('WITH-CODE'),
    )
    const types: string[] = []
    for await (const ev of gen.generate('q', 'u', { codeSearch: true })) {
      types.push(ev.type)
    }
    expect(types).toContain('code_search_started')
    expect(types.indexOf('code_search_started')).toBeLessThan(types.indexOf('token'))
    // "Once" has to be asserted too. `toContain` + the `indexOf` ordering also pass when the event
    // is yielded twice, and a duplicated start event makes a UI that counts events believe two
    // parallel searches are running.
    expect(types.filter((t) => t === 'code_search_started')).toHaveLength(1)
  })

  it('does not emit this event when it does not take the code channel', async () => {
    const gen = new TieredAnswerGenerator(
      fastWithNoHits(),
      markerAgentic('PLAIN'),
      markerAgentic('WITH-CODE'),
    )
    const types: string[] = []
    for await (const ev of gen.generate('q', 'u')) {
      types.push(ev.type)
    }
    expect(types).not.toContain('code_search_started')
  })

  // When codeSearch=true but the code channel is not configured (agenticWithCode === null), the
  // plain agentic one runs — emitting this event anyway would be a lie (falsely claiming the code
  // channel was taken). Whether this event is emitted has to follow "which generator was actually
  // used", not "what the caller asked for": `useCode` is exactly that distinction, and this test
  // case pins it down.
  it('does not emit this event when codeSearch is true but the code channel is not configured — you cannot claim the code channel was taken if it was not', async () => {
    const gen = new TieredAnswerGenerator(fastWithNoHits(), markerAgentic('PLAIN'), null)
    const types: string[] = []
    for await (const ev of gen.generate('q', 'u', { codeSearch: true })) {
      types.push(ev.type)
    }
    expect(types).not.toContain('code_search_started')
  })
  // Unlike `deepSearch`, `history` **must** be passed through: it is the inner agentic loop's only
  // source of multi-turn context, and this line used to rebuild `{ limit }` explicitly, in which
  // shape any new field would have been silently swallowed here.
  it('passes history through to the agentic loop after escalation', async () => {
    const fast = fakeFast(spread(0.03))
    const agentic = fakeAgentic()
    const tiered = new TieredAnswerGenerator(fast, agentic, null)
    const history = [{ question: 'q0', answer: 'a0' }]

    await collect(tiered.generate('q', 'wang', { limit: 5, deepSearch: true, history }))

    expect(agentic.generate).toHaveBeenCalledWith('q', 'wang', { limit: 5, history })
  })
})

// ── ruling 2026-09-17 §5: the escalation to the agentic tier ─────────────────────────────────────
//
// The three questions below are the ones the live campaign measured (flow-f2-answer-multi.js,
// 2026-09-16 against the running backend): each names several parts, each came back with one of them
// answered and the rest sitting in the corpus, and no gate that reads the retrieval could see it,
// because every pool was healthy and spanned two documents or more.
const MEASURED_Q1 =
  'Wie kommt eine neu released Dienst-Version am Ende in den Rancher-Katalog? Beschreibe den ' +
  'ganzen Weg: wo die Container-Images gebaut und hingepusht werden, wie daraus im HELM-Repo ' +
  'ein neuer Sprint-Ordner mit dem passenden Image-Tag entsteht (Branch, Versionsschema, ' +
  'welche Datei den Tag pinnt) und wie Rancher diesen Katalog sieht und die Version ' +
  'installierbar macht.'

const MEASURED_Q2 =
  'Wie haengen PSA, PCA, PPA und das SampleApp zusammen und wer ruft wen auf? Ich brauche die ' +
  'Aufrufrichtung vom Kundenui bis in die Paradise-Datenbank, welche SampleApp-Repos auf ' +
  'welcher Schicht sitzen und welche Rolle sampleapp-core, sampleapp-ppa und sampleapp-pca dabei ' +
  'jeweils spielen.'

const MEASURED_Q3 =
  'How do PSA, PCA, PPA and sampleapp relate to each other, and who calls whom? I need the call ' +
  'direction from the customer ui down to the Paradise database, which sampleapp ' +
  'repositories sit on which tier, and what the roles of sampleapp-core, sampleapp-ppa and ' +
  'sampleapp-pca are.'

describe('multiClauseQuestion', () => {
  it.each([MEASURED_Q1, MEASURED_Q2, MEASURED_Q3])(
    'fires on a question the live campaign measured as answered in one part of several',
    (question) => {
      expect(multiClauseQuestion(question)).toBe(true)
    },
  )

  // The half that decides whether this gate is affordable at all. Escalation costs 20-50x, so a gate
  // that fires on ordinary questions is worse than the dead one it replaces, and every line here is a
  // question a person really asks.
  it.each([
    'Welche Datei pinnt den Image-Tag im HELM-Repo?',
    'Wie kommt eine neu released Dienst-Version in den Rancher-Katalog?',
    'Wo liegen die Sprint-Ordner der Charts?',
    'Was ist ein Sprint-Ordner?',
    // Measured live on 2026-09-17: this one retrieved 8 hits over 6 documents at a top score of
    // 0.03055, so neither retrieval-side gate had anything to say about it either.
    'Wie viele Server betreibt der Rancher-Cluster?',
    'Wie haengen PSA und PCA zusammen?',
    'Warum schlaegt der Build nach dem Release fehl, obwohl die Tests gruen sind?',
    'How does the customer ui reach the Paradise database?',
    'Which file pins the image tag?',
    'Can I disable rerank without a redeploy, and how long does that take to apply?',
    'Beschreibe den Aufbau des SampleApp.',
  ])('does not fire on the ordinary one-part question %p', (question) => {
    expect(multiClauseQuestion(question)).toBe(false)
  })

  it('fires on two questions asked as two sentences', () => {
    expect(multiClauseQuestion('Wo liegt der Sprint-Ordner? Und wer legt ihn an?')).toBe(true)
  })

  it('does not count a question mark that closes nothing', () => {
    expect(multiClauseQuestion('Wo? Genau wo liegt der Ordner?')).toBe(false)
  })

  it('fires on a typed-out list of sub-questions', () => {
    expect(
      multiClauseQuestion('Beschreibe den Weg:\n1. wo gebaut wird\n2. wo der Tag gepinnt wird'),
    ).toBe(true)
  })

  it('does not read a version number as a list item', () => {
    expect(multiClauseQuestion('Welche Charts gehoeren zu Paradise 7.10 und 7.12?')).toBe(false)
  })

  // The conjunction rule has to separate "und" joining two QUESTIONS from "und" joining two nouns,
  // which is the ordinary German shape and must stay silent.
  it('fires when a conjunction joins two interrogatives', () => {
    expect(multiClauseQuestion('Wie wird gebaut und wo wird das Image abgelegt?')).toBe(true)
  })

  it('stays silent when the same conjunction only joins two nouns', () => {
    expect(multiClauseQuestion('Wie haengen sampleapp-core und sampleapp-pca zusammen?')).toBe(
      false,
    )
  })

  it('fires on three distinct question words even without a conjunction', () => {
    expect(multiClauseQuestion('Wer hat wann was am Chart geaendert?')).toBe(true)
  })

  it('fires on a question naming three systems', () => {
    expect(multiClauseQuestion('Laeuft PSA ueber PCA oder ueber PPA?')).toBe(true)
  })

  it('does not fire on a question naming two of them', () => {
    expect(multiClauseQuestion('Ruft PCA den PSA auf?')).toBe(false)
  })

  // A comma does the same job as the conjunction: three names side by side are a list either way.
  it('fires on three systems listed with commas', () => {
    expect(multiClauseQuestion('Wie haengen PSA, PCA und PPA zusammen?')).toBe(true)
  })

  // The counter-example that made counting acronyms untenable: a format, a protocol and a target, all
  // three on ONE path. This is the most ordinary question shape in this domain and it has one part, so
  // escalating it at 20-50x is exactly what the gate must not do.
  it('does not read one path through three acronyms as a multi-part question', () => {
    expect(multiClauseQuestion('Wie kommt die CSV per SFTP in die PCA?')).toBe(false)
  })

  // A question typed in capitals would otherwise make every word an acronym and escalate outright.
  it('does not read a shouted question as a list of systems', () => {
    expect(multiClauseQuestion('WO LIEGT DER SPRINT ORDNER DER CHARTS')).toBe(false)
  })

  it('reads a multi-part question in a language that has no spaces to tokenize on', () => {
    expect(multiClauseQuestion('镜像在哪里构建，以及 Rancher 如何看到这个目录？')).toBe(true)
  })

  it('leaves the one-part question in that same language alone', () => {
    expect(multiClauseQuestion('镜像标签在哪个文件里？')).toBe(false)
  })
})

describe('the multi-part gate inside the generator', () => {
  it('escalates a multi-part question that retrieval had no reason to complain about', async () => {
    // A healthy pool: two documents, a score well clear of the threshold. Both retrieval-side gates
    // stay silent, which is exactly the measured case.
    const fast = fakeFast(spread(0.03))
    const agentic = fakeAgentic()
    const tiered = new TieredAnswerGenerator(fast, agentic, null)
    const events = await collect(tiered.generate(MEASURED_Q1, 'wang', { limit: 5 }))
    expect(events[0]).toEqual({ type: 'token', text: 'agentic answer' })
    expect(agentic.generate).toHaveBeenCalledWith(MEASURED_Q1, 'wang', { limit: 5 })
  })

  it('leaves the same healthy pool on the fast path for a one-part question', async () => {
    const fast = fakeFast(spread(0.03))
    const agentic = fakeAgentic()
    const tiered = new TieredAnswerGenerator(fast, agentic, null)
    const events = await collect(
      tiered.generate('Welche Datei pinnt den Image-Tag?', 'wang', { limit: 5 }),
    )
    expect(events[0]).toEqual({ type: 'token', text: 'fast:2' })
    expect(agentic.generate).not.toHaveBeenCalled()
  })

  it('does not escalate a multi-part question when there is nothing to escalate to', async () => {
    const fast = fakeFast(spread(0.03))
    const events = await collect(
      new TieredAnswerGenerator(fast, null, null).generate(MEASURED_Q1, 'wang'),
    )
    expect(events[0]).toEqual({ type: 'token', text: 'fast:2' })
  })
})

// ── the score scale and the startup guard over the configured threshold ──────────────────────────
describe('resolveConfidenceThreshold', () => {
  it('takes the scale default when nothing is configured, and says the RRF gate cannot fire', () => {
    const gate = resolveConfidenceThreshold(RRF_SCALE, undefined)
    expect(gate).toMatchObject({
      threshold: RRF_SCALE.defaultThreshold,
      source: 'default',
      rejected: false,
    })
    expect(gate.canFire).toBe(false)
    expect(gate.message).toContain('never fire')
  })

  // The defect this ruling is about: 0.015 is what `.env.example` ships and what both of the
  // developer's deployments carry, and on the in-memory store it sits BELOW the lowest score a
  // non-empty retrieval can produce (1/61 = 0.016393), so that gate had never once fired.
  it('refuses 0.015 on the RRF scale instead of installing a gate that can never fire', () => {
    const gate = resolveConfidenceThreshold(RRF_SCALE, '0.015')
    expect(gate.rejected).toBe(true)
    expect(gate.threshold).toBe(RRF_SCALE.defaultThreshold)
    expect(gate.message).toContain('KB_CONFIDENCE_THRESHOLD=0.015')
    expect(gate.message).toContain('0.016393')
    expect(gate.message).toContain('never fire')
  })

  // Point 10 of the review: `.env.example` shipped exactly this number, so the line that refused it
  // also announced a fallback to the same value, on every boot of the default configuration. A report
  // that contradicts itself in its own second half reads as a bug in the guard.
  it('does not announce a fallback to the very value it just refused', () => {
    const gate = resolveConfidenceThreshold(RRF_SCALE, '0.015')
    expect(gate.message).not.toContain(`Falling back to ${RRF_SCALE.defaultThreshold}`)
    expect(gate.message).toContain('that same number')
  })

  it('accepts a value inside the RRF band', () => {
    const gate = resolveConfidenceThreshold(RRF_SCALE, '0.02')
    expect(gate).toMatchObject({
      threshold: 0.02,
      source: 'config',
      rejected: false,
      canFire: true,
    })
  })

  // The other direction, and the expensive one: above the band, every question escalates.
  it('refuses a cosine number on the RRF scale and says it would escalate everything', () => {
    const gate = resolveConfidenceThreshold(RRF_SCALE, '0.8')
    expect(gate.rejected).toBe(true)
    expect(gate.threshold).toBe(RRF_SCALE.defaultThreshold)
    expect(gate.message).toContain('escalate every question')
  })

  it('accepts the same number on a cosine store, where it means something', () => {
    const gate = resolveConfidenceThreshold(COSINE_SCALE, '0.8')
    expect(gate).toMatchObject({ threshold: 0.8, source: 'config', rejected: false, canFire: true })
  })

  it('refuses 0.015 on a cosine store too, where e5 never scores that low', () => {
    const gate = resolveConfidenceThreshold(COSINE_SCALE, '0.015')
    expect(gate.rejected).toBe(true)
    expect(gate.threshold).toBe(COSINE_SCALE.defaultThreshold)
  })

  it('gives a cosine store a default that can actually fire', () => {
    const gate = resolveConfidenceThreshold(COSINE_SCALE, undefined)
    expect(gate.threshold).toBe(COSINE_SCALE.defaultThreshold)
    expect(gate.canFire).toBe(true)
    expect(gate.alwaysFires).toBe(false)
  })

  // `KB_CONFIDENCE_THRESHOLD=` (present but empty, the shape a half-filled .env has) is
  // `Number('') === 0`, which is finite, so it used to pin the gate at 0 and switch low-confidence
  // escalation off without a word.
  it('refuses an empty KB_CONFIDENCE_THRESHOLD instead of reading it as a deliberate 0', () => {
    const gate = resolveConfidenceThreshold(RRF_SCALE, '')
    expect(gate.rejected).toBe(true)
    expect(gate.threshold).toBe(RRF_SCALE.defaultThreshold)
  })

  it.each([undefined, 'abc'])('falls back without complaining for %p', (raw) => {
    expect(resolveConfidenceThreshold(RRF_SCALE, raw)).toMatchObject({
      source: 'default',
      rejected: false,
    })
  })

  // A store this build cannot ask, and a reranked path, have no known range, so the guard must not
  // invent one to judge the operator's number against.
  it.each([UNKNOWN_SCALE, rerankedScale(COSINE_SCALE)])(
    'takes a configured value as given when the range is not known',
    (scale) => {
      expect(resolveConfidenceThreshold(scale, '0.015')).toMatchObject({
        threshold: 0.015,
        source: 'config',
        rejected: false,
      })
    },
  )

  it('says in its own line that a reranked path is not the store scale any more', () => {
    const gate = resolveConfidenceThreshold(rerankedScale(COSINE_SCALE), '0.5')
    expect(gate.message).toContain('reranker')
    expect(gate.message).toContain(COSINE_SCALE.name)
  })
})
