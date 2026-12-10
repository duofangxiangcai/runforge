import { readRelevance } from './relevance'
import {
  PAGE_EXCERPT,
  RELEVANCE_EXAMPLE_ANSWER,
  RELEVANCE_SYSTEM,
  renderRelevance,
} from './relevance-prompt'
import type { AgentPage } from './pages'

const page = (documentId: string, title: string, content: string): AgentPage => ({
  documentId,
  title,
  url: `https://wiki.invalid/${title}`,
  content,
})

const NIGHTLY = page(
  'gitlab:wiki/export/nightly-run',
  'The nightly run',
  '# The nightly run\n\nIt runs at 02:00.\n',
)
const LONG = page(
  'gitlab:wiki/db/variants',
  'Variants',
  `# Variants\n\n${'x'.repeat(PAGE_EXCERPT * 2)}`,
)

describe('RELEVANCE_SYSTEM', () => {
  // The drift guard `intent-prompt.spec.ts` runs for its own example: a prompt that shows a shape
  // its reader refuses is the one failure a test can close here, and an example buried in a string
  // literal is exactly where it would go unnoticed.
  it('shows an example the reader accepts', () => {
    const offered = [NIGHTLY]
    const read = readRelevance(
      RELEVANCE_EXAMPLE_ANSWER.replace(/<id>/g, NIGHTLY.documentId),
      offered,
    )

    expect(read.pages).toEqual(offered)
    expect(read.summary.trim()).not.toBe('')
  })

  it('tells the model that a mention is not documentation of the topic', () => {
    expect(RELEVANCE_SYSTEM).toMatch(/mention/i)
  })

  // The empty answer has to be reachable in the model's eyes, or the one case this step exists for
  // is the one it never gives.
  it('says an empty list is a correct answer', () => {
    expect(RELEVANCE_SYSTEM).toMatch(/empty/i)
  })
})

describe('renderRelevance', () => {
  it('labels the request verbatim and names every offered page by its id', () => {
    const rendered = renderRelevance('document the nightly export', [NIGHTLY, LONG])

    expect(rendered).toContain('document the nightly export')
    expect(rendered).toContain(NIGHTLY.documentId)
    expect(rendered).toContain(LONG.documentId)
    expect(rendered).toContain(NIGHTLY.title)
  })

  // The cap is what keeps five corpus pages from becoming the whole context window. It is stated in
  // the rendering rather than left to be inferred, so a model that sees a cut page knows it was cut.
  it('cuts a long page and says that it cut it', () => {
    const rendered = renderRelevance('anything', [LONG])

    expect(rendered).not.toContain('x'.repeat(PAGE_EXCERPT + 1))
    expect(rendered).toMatch(/cut|truncat/i)
  })

  it('leaves a short page whole', () => {
    expect(renderRelevance('anything', [NIGHTLY])).toContain(NIGHTLY.content)
  })
})
