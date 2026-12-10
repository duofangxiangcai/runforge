import { ucScenario } from '../../testing/uc-scenario'
import { coverageOf } from './coverage'
import { pagesOf, type PageReader } from './pages'
import { FURTHER_CHANGES, routeRequest } from './route'
import type { ContractKbDocument } from '../../kb/kb-read'
import type { Intent } from './intent'
import type { SearchHit, SearchResult } from '../../kb/kb-shape'

// The anchors in this file come from `npx ts-node src/harness/uc-runner/cli.ts --package WP-40.5
// --stubs`, run from `backend/`, and must be re-read from that command if a scenario line is ever
// edited. They are never written or repaired by hand.
//
// `UC-DOCAG-2` is one sentence about three inputs: "The agent checks the knowledge base first. The
// result of that check decides the next step." So the claims run the real check (`coverageOf`), the
// real fetch (`pagesOf`) and the real table (`routeRequest`) over one fixture, rather than
// asserting the table with a coverage value written out by hand.

const WIKI = 'workbench-demo/general-wiki'
const PAGE = 'export/nightly-run.md'
const DOCUMENT_ID = `wiki:${WIKI}/${PAGE}`

// Longer than a snippet, which is the substance half of the first scenario: a hit carries one chunk
// cut to 500 characters, and "the agent returns the existing documentation" has to mean the page.
const LINE = 'The export runs at 02:00 and writes one file per tenant. '
const BODY = `# The nightly run\n\n${LINE.repeat(20)}`

const hit = (documentId: string): SearchHit => ({
  title: 'The nightly run',
  source: 'gitlab',
  score: 0.9,
  citation: 'gitlab://export/nightly-run#the-nightly-run',
  snippet: `${BODY.slice(0, 499)}...`,
  via: {
    source: 'gitlab',
    documentId,
    anchor: 'The nightly run',
    url: 'https://wiki.invalid/nightly-run',
  },
})

const searched = (hits: SearchHit[]): SearchResult => ({
  query: 'the nightly export',
  asOf: '2026-09-11T00:00:00.000Z',
  indexVersion: 1,
  hits,
  reranked: false,
})

const reader: PageReader = {
  getDocument: (id: string): Promise<ContractKbDocument | undefined> =>
    Promise.resolve(
      id !== DOCUMENT_ID
        ? undefined
        : {
            id,
            source: 'gitlab',
            contentType: 'markdown',
            sourceLang: 'en',
            title: { de: 'The nightly run', en: 'The nightly run', zh: 'The nightly run' },
            body: { en: BODY },
            translations: { en: 'authoritative' },
            url: 'https://wiki.invalid/nightly-run',
            lastModified: '2026-09-10T00:00:00.000Z',
            asOf: '2026-09-11T00:00:00.000Z',
          },
    ),
}

const change = (fields: Partial<Intent>): Intent => ({
  kind: 'change',
  adds: false,
  removes: false,
  verdict: 'none',
  ...fields,
})

ucScenario(
  {
    uc: 'UC-DOCAG-2',
    anchor: '27a11863',
    scenario: 'A documented topic is returned instead of a code analysis',
  },
  async () => {
    const result = searched([hit(DOCUMENT_ID)])
    const coverage = coverageOf(result)
    expect(coverage).toBe('documented')

    // "Then the agent returns the existing documentation": the whole page through the reader, not
    // the 500-character snippet the hit carries.
    const pages = await pagesOf(result.hits, reader, 'mmg', [WIKI])
    expect(pages).toHaveLength(1)
    expect(pages[0].content).toBe(BODY)
    expect(pages[0].content.length).toBeGreaterThan(result.hits[0].snippet.length)
    expect(pages[0].target).toEqual({ wiki: WIKI, path: PAGE })

    // "And the request does not ask to expand or to shorten that documentation" is the verdict
    // being `none`, which is the row that returns the text and asks about further changes.
    const step = routeRequest(change({ adds: true }), coverage, false)
    expect(step).toEqual({ kind: 'return-pages' })
    // "And the agent does not analyze the code."

    // "And the agent asks the user about further additions or removals". The step is a decision and
    // carries no text, so the clause is asserted on the sentence this row owes: `FURTHER_CHANGES`
    // is what `DocAgentService` renders into `followUp` on the `documented` outcome, and a sentence
    // that named only one direction would leave half the clause unmet.
    expect(FURTHER_CHANGES.trim()).not.toBe('')
    expect(FURTHER_CHANGES).toMatch(/add/i)
    expect(FURTHER_CHANGES).toMatch(/remov/i)
  },
)

ucScenario(
  {
    uc: 'UC-DOCAG-2',
    anchor: 'ad86bcd0',
    scenario: 'A removal request for an undocumented topic finds nothing',
  },
  () => {
    // Nothing found AND nothing degraded, which is the only combination that makes "not documented"
    // an honest answer rather than a search that could not look.
    const coverage = coverageOf(searched([]))
    expect(coverage).toBe('not-documented')

    const step = routeRequest(change({ removes: true }), coverage, false)
    expect(step).toEqual({ kind: 'not-found' })
    // No chain is opened on the way: nothing here forms a draft.

    // "And the agent asks the user about further additions or removals", the same clause the first
    // scenario ends on and the same sentence: the `not-found` outcome carries `FURTHER_CHANGES` in
    // its `followUp` field, so the two returning rows cannot answer the user differently.
    expect(FURTHER_CHANGES.trim()).not.toBe('')
    expect(FURTHER_CHANGES).toMatch(/add/i)
    expect(FURTHER_CHANGES).toMatch(/remov/i)
  },
)

ucScenario(
  {
    uc: 'UC-DOCAG-2',
    anchor: '8e9693c7',
    scenario: 'The code analysis runs only when the user supplies no information',
  },
  () => {
    const coverage = coverageOf(searched([]))
    const adding = change({ adds: true })

    expect(routeRequest(adding, coverage, false)).toEqual({ kind: 'analyze-code' })
    // ONLY when. The same request with the information supplied drafts from what the user wrote and
    // reads no code at all, which is the half of the scenario an assertion on the first line alone
    // would leave unproved.
    expect(routeRequest(adding, coverage, true)).toEqual({
      kind: 'draft',
      direction: 'add',
      material: 'user-supplied',
    })
  },
)
