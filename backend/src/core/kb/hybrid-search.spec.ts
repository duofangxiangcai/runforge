import { MockEmbedder, tokenize } from './embedding'
import {
  hybridSearchCandidates,
  lexicalCorpusStats,
  lexicalScore,
  reciprocalRankFusion,
} from './hybrid-search'
import type { HybridQuery } from './hybrid-search'
import type { IndexSnapshot } from './kb-index'
import type { KbChunk, KbDocument } from './kb-shape'

const embedder = new MockEmbedder()

// These tests are about ranking, so they read the `hit` of each candidate. The projection lives here,
// in the test, rather than as a second production entry point beside `hybridSearchCandidates` —
// that entry point existed, had no caller, and is what this helper replaces.
const hitsOf = (
  snapshot: IndexSnapshot,
  query: HybridQuery,
  canSee?: (document: KbDocument) => boolean,
) => hybridSearchCandidates(snapshot, query, canSee).map((c) => c.hit)

const mkDoc = (id: string, source: KbDocument['source']): KbDocument => ({
  id: `${source}:${id}`,
  source,
  url: `https://x/${id}`,
  title: { de: id, en: id, zh: id },
  sourceLang: 'en',
  contentHash: 'h',
  sourceLastModified: '2026-06-01T00:00:00Z',
  ingestedAt: '2026-06-08T00:00:00Z',
  tombstoned: false,
  chunks: [],
})

const mkChunk = async (
  document: KbDocument,
  anchor: string,
  content: string,
): Promise<KbChunk> => ({
  id: `${document.id}#${anchor}`,
  documentId: document.id,
  anchor,
  ordinal: 0,
  content,
  tokens: tokenize(content),
  embedding: await embedder.embed(content),
})

const snapshotOf = async (
  entries: { document: KbDocument; content: string; anchor?: string }[],
): Promise<IndexSnapshot> => ({
  version: 1,
  asOf: '2026-06-08T00:00:00Z',
  chunks: await Promise.all(
    entries.map(async (e) => ({
      document: e.document,
      chunk: await mkChunk(e.document, e.anchor ?? 'h0', e.content),
    })),
  ),
})

// Corpus statistics from the chunk texts a test names, so the numbers stay readable in the test.
const statsOf = (chunks: string[]) =>
  lexicalCorpusStats(chunks.map((c) => ({ tokens: tokenize(c) })))

// This block used to assert the score AS a fraction of distinct query tokens present (0.5 for one
// of two tokens). That expectation was the defect itself, not a contract worth keeping: a score
// that only counts presence gives a chunk that names a term and one that defines it the same
// number, so the leg cannot rank inside a match at all. What is asserted instead is relative
// ranking, which is the only thing the fused caller reads the score for.
describe('lexicalScore', () => {
  it('weighs a rare term above a common one', () => {
    const corpus = [
      'the nightly billing run exports mandates',
      'the billing run is scheduled every night',
      'billing and invoicing share the same run',
      'webdb is the shared cluster database',
    ]
    const stats = statsOf(corpus)
    // 'billing' is in three of the four chunks, 'webdb' in one; both chunks are six tokens long and
    // hold their term once, so only the inverse document frequency separates them.
    expect(lexicalScore(['webdb'], tokenize(corpus[3]), stats)).toBeGreaterThan(
      lexicalScore(['billing'], tokenize(corpus[0]), stats),
    )
  })

  it('does not let the stopwords of a question outweigh the term it asks about', () => {
    // The measured German question. Under presence scoring the filler chunks held three of the four
    // query tokens (0.75) and the defining chunk only two (0.5), so the one token carrying the
    // question lost to two articles and a question word.
    const fillers = Array.from(
      { length: 20 },
      (_, i) => `was ist die zuordnung nummer ${i} und wie ist die abrechnung dazu zu lesen`,
    )
    const defining = 'webdb bezeichnet die geteilte cluster datenbank der testumgebung'
    const stats = statsOf([...fillers, defining])
    const question = tokenize('Was ist die webDB?')
    expect(lexicalScore(question, tokenize(defining), stats)).toBeGreaterThan(
      lexicalScore(question, tokenize(fillers[0]), stats),
    )
  })

  it('rises with term frequency at equal length', () => {
    const discusses = 'webdb holds the mandant tables and webdb is refreshed nightly from webdb'
    const mentions = 'the mandant tables are refreshed nightly and the tooling is unrelated webdb'
    const stats = statsOf([discusses, mentions])
    expect(lexicalScore(['webdb'], tokenize(discusses), stats)).toBeGreaterThan(
      lexicalScore(['webdb'], tokenize(mentions), stats),
    )
  })

  it('keeps a bare heading below the body that discusses the term', () => {
    const heading = '1. webdb - Fakten'
    const body =
      'webdb is the shared cluster database of the test environment, every mandant lives in the ' +
      'same webdb schema and no liquibase ever runs against webdb'
    const stats = statsOf([heading, body, 'unrelated notes on the nightly cron worker'])
    expect(lexicalScore(['webdb'], tokenize(body), stats)).toBeGreaterThan(
      lexicalScore(['webdb'], tokenize(heading), stats),
    )
  })

  it('is 0 without a matching token, for an empty query and for an empty corpus', () => {
    const stats = statsOf(['webdb is the shared cluster database'])
    expect(lexicalScore(['sepa'], tokenize('webdb is the shared cluster database'), stats)).toBe(0)
    expect(lexicalScore([], ['webdb'], stats)).toBe(0)
    expect(lexicalScore(['webdb'], ['webdb'], statsOf([]))).toBe(0)
  })
})

describe('reciprocalRankFusion', () => {
  it('rewards an id ranked highly in both legs over one ranked in a single leg', () => {
    const fused = reciprocalRankFusion([
      ['a', 'b'],
      ['a', 'c'],
    ])
    expect(fused.get('a')).toBeGreaterThan(fused.get('b')!)
    expect(fused.get('a')).toBeGreaterThan(fused.get('c')!)
  })
})

describe('hybridSearchCandidates', () => {
  const sepa = mkDoc('billing/sepa', 'confluence')
  const confluence = mkDoc('finance/rechnung', 'confluence')
  const gitlab = mkDoc('svc/home', 'gitlab')

  const run = async (q: string, limit = 5) =>
    hitsOf(
      await snapshotOf([
        {
          document: sepa,
          content: 'Mandates are exported as part of the nightly billing run',
          anchor: 'Export',
        },
        {
          document: confluence,
          content: 'Die Rechnung und Abrechnung der Mandate',
          anchor: 'Lauf',
        },
        {
          document: gitlab,
          content: 'A scheduled worker drives unrelated cron jobs',
          anchor: 'Cron',
        },
      ]),
      { tokens: tokenize(q), embedding: await embedder.embed(q), limit },
    )

  it('returns cited chunks ranked by relevance with a flattened citation', async () => {
    const snapshot = await snapshotOf([
      {
        document: sepa,
        content: 'Mandates are exported as part of the nightly billing run',
        anchor: 'Export',
      },
      { document: confluence, content: 'Die Rechnung und Abrechnung der Mandate', anchor: 'Lauf' },
      {
        document: gitlab,
        content: 'A scheduled worker drives unrelated cron jobs',
        anchor: 'Cron',
      },
    ])
    const hits = hitsOf(snapshot, {
      tokens: tokenize('nightly billing run'),
      embedding: await embedder.embed('nightly billing run'),
      limit: 5,
    })
    expect(hits[0].via.documentId).toBe('confluence:billing/sepa')
    expect(hits[0].citation).toBe('confluence://billing/sepa#export')
    expect(hits[0].score).toBeGreaterThan(0)
    expect(hits[0].snippet).toContain('nightly billing run')
  })

  it('matches cross-lingually — an EN query reaches a DE document via the shared concept', async () => {
    const snapshot = await snapshotOf([
      {
        document: sepa,
        content: 'Mandates are exported as part of the nightly billing run',
        anchor: 'Export',
      },
      { document: confluence, content: 'Die Rechnung und Abrechnung der Mandate', anchor: 'Lauf' },
    ])
    const hits = hitsOf(snapshot, {
      tokens: tokenize('invoice billing'),
      embedding: await embedder.embed('invoice billing'),
      limit: 5,
    })
    expect(hits.map((h) => h.via.documentId)).toContain('confluence:finance/rechnung')
  })

  it('honours the limit and returns nothing for an empty snapshot', async () => {
    expect(await run('billing', 1)).toHaveLength(1)
    const empty: IndexSnapshot = { version: 0, asOf: '', chunks: [] }
    expect(
      hitsOf(empty, { tokens: ['x'], embedding: await embedder.embed('x'), limit: 5 }),
    ).toEqual([])
  })
})

describe('hybridSearchCandidates with a canSee filter', () => {
  it('excludes a candidate whose document canSee rejects, before ranking', async () => {
    const confluenceDoc = mkDoc('billing/sepa', 'confluence')
    const gitlabDoc = mkDoc('svc/home', 'gitlab')
    const snapshot = await snapshotOf([
      {
        document: confluenceDoc,
        content: 'Mandates are exported as part of the nightly billing run',
      },
      { document: gitlabDoc, content: 'A scheduled worker drives the nightly billing run' },
    ])
    const hits = hitsOf(
      snapshot,
      {
        tokens: tokenize('nightly billing run'),
        embedding: await embedder.embed('nightly billing run'),
        limit: 5,
      },
      (doc) => doc.source !== 'gitlab',
    )
    expect(hits.map((h) => h.via.documentId)).not.toContain('gitlab:svc/home')
    expect(hits.map((h) => h.via.documentId)).toContain('confluence:billing/sepa')
  })

  it('defaults to no filtering when canSee is omitted', async () => {
    const confluenceDoc = mkDoc('billing/sepa', 'confluence')
    const gitlabDoc = mkDoc('svc/home', 'gitlab')
    const snapshot = await snapshotOf([
      {
        document: confluenceDoc,
        content: 'Mandates are exported as part of the nightly billing run',
      },
      { document: gitlabDoc, content: 'A scheduled worker drives the nightly billing run' },
    ])
    const hits = hitsOf(snapshot, {
      tokens: tokenize('nightly billing run'),
      embedding: await embedder.embed('nightly billing run'),
      limit: 5,
    })
    expect(hits.map((h) => h.via.documentId)).toContain('gitlab:svc/home')
  })
})

// The two ranking cases measured against the running deployment, where 'Was ist die webDB?' was
// answered with "the sources contain no definition" although the corpus defines the term. Both
// start from the same cause: the lexical leg scored bare token presence, so it could not tell a
// chunk that discusses a term from one that merely names it.
describe('hybridSearchCandidates ranks by what a chunk says about the term', () => {
  const webdbDoc = mkDoc('testdaten/webdb', 'confluence')
  const handbook = mkDoc('handbuch/lauf', 'confluence')

  // Ordered so that the chunk ids put the heading first alphabetically: that is the order the
  // previous id tie-break produced, and it is the order this test has to overturn.
  const heading = '## 1. webDB - Fakten'
  const body =
    'webDB ist die geteilte Cluster-DB der Testumgebung, jeder Mandant liegt im selben ' +
    'webDB-Schema unter eigenem Praefix, und gegen webDB laeuft kein Liquibase, die Tabellen ' +
    'werden per Skript gepflegt.'

  it('puts the body that defines a term above the heading that only names it', async () => {
    const snapshot = await snapshotOf([
      { document: webdbDoc, content: heading, anchor: 'a-fakten' },
      { document: webdbDoc, content: body, anchor: 'b-fakten-text' },
      {
        document: handbook,
        content: 'Der naechtliche Cron-Worker laeuft unabhaengig.',
        anchor: 'c',
      },
    ])
    // The keyword variant multi-query.ts derives from the question, i.e. the single token. The two
    // legs disagree on it: BM25 puts the body first (three occurrences against one), while the
    // vector leg prefers the heading, because a three-token heading is nothing but the term. RRF
    // fuses opposite ranks to the same score, so the tie-break decides, and it is content length
    // now rather than the chunk id.
    const hits = hitsOf(snapshot, {
      tokens: tokenize('webDB'),
      embedding: await embedder.embed('webDB'),
      limit: 5,
    })
    expect(hits[0].citation).toBe('confluence://testdaten/webdb#b-fakten-text')
    expect(hits.map((h) => h.citation)).toContain('confluence://testdaten/webdb#a-fakten')
  })

  it('answers the German question with the definition, not with a stopword carrier', async () => {
    // Twenty chunks of German prose that hold 'was', 'ist' and 'die' but never the term asked
    // about: three of the four query tokens, which used to score 0.75 against the defining chunk's
    // 0.5, and the definition ended up below all of them.
    //
    // Their vocabulary is picked so that no word hashes onto a query token's dimension:
    // MockEmbedder is a bag of tokens over 64 dimensions, and a collision there adds to the cosine
    // of a chunk that shares nothing with the query. That noise is the mock's, not the ranking's,
    // and a real embedding has no equivalent, so it stays out of the fixture.
    const fillers = Array.from({ length: 20 }, (_, i) => ({
      document: handbook,
      anchor: `f${i}`,
      content:
        `was ist die Zuordnung der Mandanten Nummer ${i} und wie ein Monatslauf am Morgen ` +
        'gestartet wird, wenn Belege im Konto spaeter verbucht werden und mehr Posten entstehen',
    }))
    const snapshot = await snapshotOf([
      ...fillers,
      {
        document: webdbDoc,
        anchor: 'fakten',
        content: 'webDB bezeichnet die geteilte Cluster-Datenbank der Testumgebung',
      },
    ])
    const question = 'Was ist die webDB?'
    const hits = hitsOf(snapshot, {
      tokens: tokenize(question),
      embedding: await embedder.embed(question),
      limit: 8,
    })
    expect(hits[0].citation).toBe('confluence://testdaten/webdb#fakten')
  })
})
