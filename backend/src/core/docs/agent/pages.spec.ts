import type { ContractKbDocument } from '../../kb/kb-read'
import type { SearchHit } from '../../kb/kb-shape'
import { foreignPages, namedPages, pagesOf, sourceOfDocumentId, type AgentPage } from './pages'

// A wiki addressed the way a deployment addresses one: a GitLab project path WITH its namespace,
// so this fixture carries the slash that `pageOfWikiDocumentId` warns a blind split gets wrong.
const WIKI = 'workbench-demo/general-wiki'
const BODY = '# The nightly run\n\nIt runs at 02:00 and writes one file per tenant.'

const document = (id: string, body = BODY): ContractKbDocument => ({
  id,
  source: 'gitlab',
  contentType: 'markdown',
  sourceLang: 'en',
  title: { de: 'The nightly run', en: 'The nightly run', zh: 'The nightly run' },
  body: { en: body },
  translations: { en: 'authoritative' },
  url: `https://wiki.invalid/${id}`,
  lastModified: '2026-09-10T00:00:00.000Z',
  asOf: '2026-09-11T00:00:00.000Z',
})

const hit = (documentId: string, snippet = 'a chunk cut to 500 characters'): SearchHit => ({
  title: 'The nightly run',
  source: 'gitlab',
  score: 0.9,
  citation: 'gitlab://export/nightly-run#top',
  snippet,
  via: { source: 'gitlab', documentId, anchor: 'top', url: `https://wiki.invalid/${documentId}` },
})

const readerOver = (docs: ContractKbDocument[]) => {
  const asked: string[][] = []
  return {
    asked,
    getDocument: (id: string, username: string): Promise<ContractKbDocument | undefined> => {
      asked.push([id, username])
      return Promise.resolve(docs.find((d) => d.id === id))
    },
  }
}

describe('pagesOf', () => {
  it('returns the whole page and never the snippet the hit carries', async () => {
    const id = `wiki:${WIKI}/export/nightly-run.md`
    const pages = await pagesOf([hit(id)], readerOver([document(id)]), 'mmg', [WIKI])
    expect(pages).toHaveLength(1)
    expect(pages[0].content).toBe(BODY)
    expect(pages[0].documentId).toBe(id)
    expect(pages[0].title).toBe('The nightly run')
    expect(pages[0].url).toBe(`https://wiki.invalid/${id}`)
  })

  it('names the wiki and the page path of a wiki document', async () => {
    const id = `wiki:${WIKI}/export/nightly-run.md`
    const pages = await pagesOf([hit(id)], readerOver([document(id)]), 'mmg', [WIKI])
    expect(pages[0].target).toEqual({ wiki: WIKI, path: 'export/nightly-run.md' })
  })

  it('resolves a wiki whose own name carries a slash, rather than splitting at the first one', async () => {
    const id = `wiki:${WIKI}/memory.md`
    const pages = await pagesOf([hit(id)], readerOver([document(id)]), 'mmg', [WIKI])
    expect(pages[0].target).toEqual({ wiki: WIKI, path: 'memory.md' })
    expect(pages[0].target).not.toEqual({ wiki: 'example', path: 'general-wiki/memory.md' })
  })

  it('returns a document of another source with no target, because it is still documentation', async () => {
    const id = 'confluence:billing/sepa-mandate'
    const pages = await pagesOf([hit(id)], readerOver([document(id)]), 'mmg', [WIKI])
    expect(pages).toHaveLength(1)
    expect(pages[0].content).toBe(BODY)
    expect(pages[0].target).toBeUndefined()
  })

  it('reads one document once when several hits point at it', async () => {
    const id = `wiki:${WIKI}/export/nightly-run.md`
    const reader = readerOver([document(id)])
    const pages = await pagesOf([hit(id), hit(id)], reader, 'mmg', [WIKI])
    expect(pages).toHaveLength(1)
    expect(reader.asked).toEqual([[id, 'mmg']])
  })

  it('keeps the rank order the search gave', async () => {
    const first = `wiki:${WIKI}/a.md`
    const second = `wiki:${WIKI}/b.md`
    const reader = readerOver([document(first), document(second)])
    const pages = await pagesOf([hit(second), hit(first)], reader, 'mmg', [WIKI])
    expect(pages.map((p) => p.documentId)).toEqual([second, first])
  })

  it('drops a hit the reader does not answer for, instead of falling back to its snippet', async () => {
    const gone = `wiki:${WIKI}/gone.md`
    const pages = await pagesOf([hit(gone)], readerOver([]), 'mmg', [WIKI])
    expect(pages).toEqual([])
  })

  // The record is on the CONTRACT and never in the body: the ingest strips the front-matter block
  // before it chunks, so a reader that parsed `content` would read every stored page as declaring
  // nothing. That was the live defect: the agent's system candidates and its code analysis both
  // asked the body, so neither ever found a code path.
  it('carries what the page declares about itself off the contract document', async () => {
    const id = `wiki:${WIKI}/export/nightly-run.md`
    const declared = {
      ...document(id),
      facts: { codePaths: [{ repo: 'backend', glob: 'src/**' }] },
    }
    const pages = await pagesOf([hit(id)], readerOver([declared]), 'mmg', [WIKI])
    expect(pages[0].facts?.codePaths).toEqual([{ repo: 'backend', glob: 'src/**' }])
    // And the body is still the body: carrying the record does not put a block back into the text.
    expect(pages[0].content).toBe(BODY)
  })

  it('leaves the record absent for a document that declares nothing', async () => {
    const id = `wiki:${WIKI}/export/nightly-run.md`
    const pages = await pagesOf([hit(id)], readerOver([document(id)]), 'mmg', [WIKI])
    expect(pages[0].facts).toBeUndefined()
  })

  it('reads as the asking user, so a page they may not see never reaches them', async () => {
    const id = `wiki:${WIKI}/a.md`
    const reader = readerOver([document(id)])
    await pagesOf([hit(id)], reader, 'someone-else', [WIKI])
    expect(reader.asked).toEqual([[id, 'someone-else']])
  })
})

// A page of a wiki this write path holds, and a page of a source it does not. `target` is the only
// difference the readers below look at, and in a live deployment every retrieved page looks like the
// second one until a source reader ingests a wiki (`pages.ts`).
const held: AgentPage = {
  documentId: `wiki:${WIKI}/export/nightly-run.md`,
  title: 'The nightly run',
  url: 'https://wiki.invalid/nightly-run',
  content: BODY,
  target: { wiki: WIKI, path: 'export/nightly-run.md' },
}

const away: AgentPage = {
  documentId: 'gitlab:bitbucket/PARUT/paradise-knowledge/projects/kube-cockpit/kube-cockpit',
  title: 'kube-cockpit',
  url: 'https://gitlab.invalid/PARUT/paradise-knowledge/-/blob/master/kube-cockpit.md',
  content: 'kube-cockpit runs the cluster views.',
}

describe('foreignPages', () => {
  it('keeps the pages carrying no target and drops the ones this path can address', () => {
    expect(foreignPages([held, away])).toEqual([away])
  })

  it('answers an empty list for material that is entirely this path own', () => {
    expect(foreignPages([held])).toEqual([])
  })
})

describe('sourceOfDocumentId', () => {
  it('names the scheme in front of the first colon and nothing beyond it', () => {
    // The scheme is the only part of an id that can be read as a name here. Where the project ends
    // and the page path begins is the reader's question, which is why the page is named by its
    // title and its link rather than by a slice of its id.
    expect(sourceOfDocumentId(away.documentId)).toBe('gitlab')
    expect(sourceOfDocumentId(held.documentId)).toBe('wiki')
  })

  it('answers a plain noun for an id carrying no scheme at all', () => {
    expect(sourceOfDocumentId('a-bare-id')).toBe('the knowledge base')
    expect(sourceOfDocumentId(':leading-colon')).toBe('the knowledge base')
  })
})

describe('namedPages', () => {
  it('names the source, the title and the link, which is what a person opens', () => {
    const named = namedPages([away])
    expect(named).toContain('gitlab')
    expect(named).toContain('"kube-cockpit"')
    expect(named).toContain(away.url)
  })

  it('falls back to the document id where the store holds no url', () => {
    // A corpus page carries an empty url rather than an invented one (`wikiPages`), and a line
    // reading `(…)` with nothing in it would send the person nowhere.
    expect(namedPages([{ ...away, url: '   ' }])).toContain(`(${away.documentId})`)
  })

  it('answers one line per page', () => {
    expect(namedPages([away, { ...away, title: 'another page' }]).split('\n')).toHaveLength(2)
  })
})
