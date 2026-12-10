import type { SearchHit } from './contract'

// The AI assistant's grounding logic (DESIGN-0003 §AI assistant — RAG over the contract). The demo's
// answer is **scripted but grounded**: it is composed only from retrieved chunks and cites only those
// chunks, so the central RAG risk — hallucinated content / citations that point nowhere — cannot
// happen here (a citation always resolves to a real document+anchor). The real path swaps this for a
// bound RAG agent (DESIGN-0015) behind the same shape; the grounding contract is unchanged.

export interface AssistantCitation {
  documentId: string
  anchor: string
  label: string
}

export interface AssistantAnswer {
  // Plain text, never HTML: it quotes the user's question and indexed titles/snippets verbatim, so a
  // consumer renders it with text interpolation (`{{ }}`), never with `v-html`/`innerHTML`.
  text: string
  citations: AssistantCitation[]
}

const MAX_CITED = 3

// Compose a grounded answer from the retrieved chunks. With no hits, the assistant says so and cites
// nothing (never invents an answer). Otherwise it summarises from the top chunks and emits one
// citation chip per cited chunk — every citation is a chunk that was actually retrieved.
export function composeAnswer(question: string, chunks: SearchHit[]): AssistantAnswer {
  const q = question.trim()
  if (chunks.length === 0) {
    return {
      text: q
        ? `I couldn't find anything in the knowledge base for "${q}". Try different terms or widen the scope.`
        : 'Ask a question and I will answer from the knowledge base, with citations.',
      citations: [],
    }
  }

  // Several hits can point at the same document+anchor; citing it twice would inflate the chip list
  // and the "N cited sources" count.
  const seen = new Set<string>()
  const cited = chunks
    .filter((c) => {
      const key = `${c.ref.documentId}#${c.ref.anchor}`
      if (seen.has(key)) {
        return false
      }
      seen.add(key)
      return true
    })
    .slice(0, MAX_CITED)
  const lead = cited[0]
  const sources = cited.map((c) => c.title).join(', ')
  const about = q ? ` about "${q}"` : ''
  const text =
    `Based on the knowledge base, here is what I found${about}:\n\n` +
    `${lead.snippet}\n\n` +
    `This is drawn from ${cited.length} cited ${cited.length === 1 ? 'source' : 'sources'} (${sources}). ` +
    `Open a citation to read the section in context.`

  return {
    text,
    citations: cited.map((c) => ({
      documentId: c.ref.documentId,
      anchor: c.ref.anchor,
      label: `${c.title} · ${c.ref.anchor}`,
    })),
  }
}
