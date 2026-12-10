import { Logger } from '@nestjs/common'
import { contentHash } from './chunking'
import { InMemoryKbStore } from './in-memory-kb-store'
import { KbIndex } from './kb-index'
import { KbReadService } from './kb-read.service'
import { KbSearchService } from './kb-search.service'
import { KbVisibilityService } from './kb-visibility.service'
import { toHit } from './search-hit'

// WP-39.7's half of UC-KNOW-20: a fetch can name the passage it is coming back for.
//
// The mechanism is CHANGE-TOLERANT on purpose. A refusal on a changed page would give citations very
// short lives — files change often, and a citation that expires on any edit anywhere in the page
// expires constantly — and it would leave the caller with nothing at all. The bytes always come
// back; a marker says whether the passage moved. And the comparison is over the PASSAGE, not the
// page: `anchor` already survives re-ingestion as long as the heading does, and this is the other
// half, whether the words under that heading still say what they said.

const BODY = '# Export\n\nSEPA is a mandate.\n'
const ID = 'confluence:billing/sepa'

async function seed(store: InMemoryKbStore, body: string) {
  await store.upsert({
    id: ID,
    source: 'confluence',
    url: 'https://confluence/billing/sepa',
    title: { de: 'SEPA', en: 'SEPA', zh: 'SEPA' },
    sourceLang: 'en',
    contentHash: contentHash(body),
    sourceLastModified: '2026-09-15T00:00:00.000Z',
    ingestedAt: '2026-09-15T00:00:00.000Z',
    tombstoned: false,
    chunks: [
      {
        id: `${ID}#0`,
        documentId: ID,
        anchor: 'Export',
        ordinal: 0,
        content: body,
        tokens: [],
        embedding: [],
      },
    ],
  })
}

function reader(store: InMemoryKbStore) {
  const visibility = new KbVisibilityService()
  return new KbReadService(store, new KbSearchService(store, visibility), visibility)
}

describe('a citation that can be named, and that tolerates change', () => {
  beforeAll(() => Logger.overrideLogger(false))
  afterAll(() => Logger.overrideLogger(console))

  let store: InMemoryKbStore

  beforeEach(async () => {
    store = new InMemoryKbStore(new KbIndex())
    await seed(store, BODY)
  })

  // The hash a search hit reports is what a fetch names. One scale, produced in one place.
  it('reports the passage revision on a hit and on the fetch, and they agree', async () => {
    const doc = (await store.get(ID))!
    const hit = toHit(doc.chunks[0], doc, 1)
    const fetched = await reader(store).resolveCitation(ID, 'Export', 'jack')

    expect(hit.revision).toBe(contentHash(BODY))
    expect(fetched?.revision).toBe(hit.revision)
  })

  it('says nothing when the passage has not moved', async () => {
    const fetched = await reader(store).resolveCitation(ID, 'Export', 'jack', contentHash(BODY))
    expect(fetched?.citationChanged).toBeUndefined()
    expect(fetched?.snippet).toBe(BODY)
  })

  // A refusal would leave the caller with nothing. The bytes come back and the marker says why to
  // look again.
  it('returns the bytes AND the marker when it has', async () => {
    const before = contentHash(BODY)
    await seed(store, '# Export\n\nSEPA is a mandate, and it expires.\n')

    const fetched = await reader(store).resolveCitation(ID, 'Export', 'jack', before)

    expect(fetched?.citationChanged).toBe(true)
    expect(fetched?.snippet).toContain('expires')
    expect(fetched?.revision).not.toBe(before)
  })

  it('says nothing when the caller named no revision', async () => {
    await seed(store, '# Export\n\nSomething else entirely.\n')
    const fetched = await reader(store).resolveCitation(ID, 'Export', 'jack')
    expect(fetched?.citationChanged).toBeUndefined()
  })

  // The whole point of comparing the passage rather than the page: an edit elsewhere on the page
  // must not expire a citation into a part of it that nobody touched.
  it('does not expire a citation because another passage on the page changed', async () => {
    const doc = (await store.get(ID))!
    const untouched = doc.chunks[0]
    await store.upsert({
      ...doc,
      contentHash: contentHash(`${BODY}elsewhere`),
      chunks: [
        untouched,
        {
          id: `${ID}#1`,
          documentId: ID,
          anchor: 'Other',
          ordinal: 1,
          content: 'rewritten\n',
          tokens: [],
          embedding: [],
        },
      ],
    })

    const fetched = await reader(store).resolveCitation(ID, 'Export', 'jack', contentHash(BODY))

    expect(fetched?.citationChanged).toBeUndefined()
  })
})

// Without an anchor there is no one passage to compare, so the named revision is checked against
// every passage of the document: the read is marked only when none of them still hashes to it. The
// scale is the one a hit reports (the hash of one passage), so a revision taken from any hit on the
// page is honoured by a whole-document read of that page.
describe('a whole-document read that names a revision', () => {
  beforeAll(() => Logger.overrideLogger(false))
  afterAll(() => Logger.overrideLogger(console))

  let store: InMemoryKbStore

  beforeEach(async () => {
    store = new InMemoryKbStore(new KbIndex())
    await seed(store, BODY)
  })

  it('says nothing while a passage of the document still hashes to it', async () => {
    const fetched = await reader(store).getDocument(ID, 'jack', contentHash(BODY))
    expect(fetched).toBeDefined()
    expect(fetched?.citationChanged).toBeUndefined()
  })

  it('returns the document AND the marker once no passage hashes to it', async () => {
    const before = contentHash(BODY)
    await seed(store, '# Export\n\nSEPA is a mandate, and it expires.\n')

    const fetched = await reader(store).getDocument(ID, 'jack', before)

    expect(fetched?.citationChanged).toBe(true)
    expect(fetched?.id).toBe(ID)
  })

  it('does not mark the read because a passage other than the named one changed', async () => {
    const doc = (await store.get(ID))!
    await store.upsert({
      ...doc,
      contentHash: contentHash(`${BODY}elsewhere`),
      chunks: [
        doc.chunks[0],
        {
          id: `${ID}#1`,
          documentId: ID,
          anchor: 'Other',
          ordinal: 1,
          content: 'rewritten\n',
          tokens: [],
          embedding: [],
        },
      ],
    })

    const fetched = await reader(store).getDocument(ID, 'jack', contentHash(BODY))

    expect(fetched?.citationChanged).toBeUndefined()
  })

  it('says nothing when the caller named no revision', async () => {
    await seed(store, '# Export\n\nSomething else entirely.\n')
    const fetched = await reader(store).getDocument(ID, 'jack')
    expect(fetched?.citationChanged).toBeUndefined()
  })
})
