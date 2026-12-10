import { readRelevance, UnreadableRelevanceError } from './relevance'
import type { AgentPage } from './pages'

// The reader of the relevance judgement. Its cases are the ones `coverageOf` cannot answer: a
// search that returned hits has returned its top N whatever the query was, so "the knowledge base
// already documents that topic" needs a reading of the pages and not a count of them.

const page = (documentId: string, title: string): AgentPage => ({
  documentId,
  title,
  url: `https://wiki.invalid/${title}`,
  content: `# ${title}\n\nSomething about ${title}.\n`,
})

const NIGHTLY = page('gitlab:wiki/export/nightly-run', 'The nightly run')
const VARIANTS = page('gitlab:wiki/db/variants', 'Product line variants')
const OFFERED = [NIGHTLY, VARIANTS]

describe('readRelevance', () => {
  it('keeps the pages the answer names, in the order they were offered', () => {
    const answer = JSON.stringify({
      documents: [VARIANTS.documentId, NIGHTLY.documentId],
      summary: 'Both pages cover the nightly export.',
    })

    const relevance = readRelevance(answer, OFFERED)

    // The OFFERED order and not the answer's. The pages came back ranked, and a model listing them
    // in another order has said which ones are relevant, never which one ranks higher.
    expect(relevance.pages).toEqual([NIGHTLY, VARIANTS])
    expect(relevance.summary).toBe('Both pages cover the nightly export.')
  })

  it('drops the pages the answer leaves out', () => {
    const answer = JSON.stringify({
      documents: [NIGHTLY.documentId],
      summary: 'Only the nightly run page covers this.',
    })

    expect(readRelevance(answer, OFFERED).pages).toEqual([NIGHTLY])
  })

  // The case this whole module exists for: a search that answered with its top N and nothing in it
  // is about the topic. An empty list is a real answer and the caller reads it as "not documented",
  // which is the row that goes on to analyze the code and draft.
  it('answers an empty list when no page documents the topic', () => {
    const answer = JSON.stringify({
      documents: [],
      summary: 'Neither page says anything about baking.',
    })

    const relevance = readRelevance(answer, OFFERED)

    expect(relevance.pages).toEqual([])
    expect(relevance.summary).toBe('Neither page says anything about baking.')
  })

  it('reads one fenced block, because a model reaches for a code fence out of habit', () => {
    const answer = [
      '```json',
      JSON.stringify({ documents: [], summary: 'Nothing matches.' }),
      '```',
    ]

    expect(readRelevance(answer.join('\n'), OFFERED).summary).toBe('Nothing matches.')
  })

  // Every refusal below throws rather than answering "nothing is relevant". An unreadable judgement
  // read as an empty list is the expensive direction: it sends the agent off to draft a page about
  // a topic the knowledge base may well already cover, and `UC-KNOW-2` calls a copy across layers a
  // defect. The caller turns the throw into the `model-gave-up` outcome, so the person is told, and
  // no operator is called out to a deployment whose search ran perfectly well.
  it.each([
    ['prose in front of the JSON', 'Here you go:\n{"documents": [], "summary": "no"}'],
    ['no JSON at all', 'None of these pages are relevant.'],
    ['a documents field that is not an array', '{"documents": "none", "summary": "no"}'],
    ['a document id that is not a string', '{"documents": [7], "summary": "no"}'],
    ['a missing summary', '{"documents": []}'],
    ['a summary that is not a string', '{"documents": [], "summary": 12}'],
  ])('refuses %s', (_case, raw) => {
    expect(() => readRelevance(raw, OFFERED)).toThrow(UnreadableRelevanceError)
  })

  // A named page nobody offered is the reranker's rule applied here: `rerankCandidates` throws when
  // a reranker returns a hit it was never given, because an answer about something else is not a
  // worse answer, it is an answer to another question. Dropping the unknown id quietly would leave
  // an answer that reads as a verdict on the pages actually shown.
  it('refuses a document it was never offered', () => {
    const answer = JSON.stringify({ documents: ['gitlab:wiki/other'], summary: 'this one' })

    expect(() => readRelevance(answer, OFFERED)).toThrow(UnreadableRelevanceError)
  })

  // A page list with nothing said about it is the page dump this change removes. The `documented`
  // outcome owes the user a sentence, so an answer that names pages and says nothing is unreadable
  // rather than half an outcome.
  it('refuses named pages with a blank summary', () => {
    const answer = JSON.stringify({ documents: [NIGHTLY.documentId], summary: '   ' })

    expect(() => readRelevance(answer, OFFERED)).toThrow(UnreadableRelevanceError)
  })

  // The mirror of the rule above, and NOT an error: nothing relevant plus nothing said is a
  // complete answer, because the caller renders no summary on that row at all.
  it('allows an empty list with a blank summary', () => {
    const answer = JSON.stringify({ documents: [], summary: '' })

    expect(readRelevance(answer, OFFERED)).toEqual({ pages: [], summary: '' })
  })

  it('answers nothing relevant when no page was offered, without reading the text', () => {
    expect(readRelevance('not json at all', [])).toEqual({ pages: [], summary: '' })
  })
})
