import type { DegradedReason } from '../kb-shape'
import { DEFAULT_SNIPPET_MAX } from '../search-hit'
import { citationLabels } from './answer.types'
import type { AnswerCitation, AnswerEvent, AnswerGenerator, RetrievedContext } from './answer.types'

// The no-model grounded generator (spec §3.1). Mirrors the demo's frontend `composeAnswer`: it
// summarises from the top retrieved chunks and cites only those chunks, so a hallucinated citation
// cannot occur. Used when no Anthropic key is provisioned, and as AnthropicAnswerGenerator's fallback.
const MAX_CITED = 3

export class TemplateAnswerGenerator implements AnswerGenerator {
  async *generate(question: string, retrieved: RetrievedContext): AsyncIterable<AnswerEvent> {
    const q = question.trim()
    const { chunks, degraded } = retrieved
    if (chunks.length === 0) {
      yield { type: 'token', text: emptyAnswerText(q, degraded?.reason) }
      yield { type: 'citations', citations: [] }
      yield { type: 'done' }
      return
    }

    const cited = chunks.slice(0, MAX_CITED)
    const sources = cited.map((c) => c.title).join(', ')
    const text =
      `Based on the knowledge base, here is what I found about "${q}":\n\n` +
      `${passage(cited[0].snippet)}\n\n` +
      `This is drawn from ${cited.length} cited ${cited.length === 1 ? 'source' : 'sources'} (${sources}). ` +
      `Open a citation to read the section in context.` +
      caveat(degraded?.reason)

    yield { type: 'token', text }
    // Every chunk this sentence just claimed to be drawing from, and no other: the prose states a
    // count and names the titles, so a citation list shorter than `cited` ships a self-contradicting
    // answer — "drawn from 2 cited sources (A, B)" with only A clickable.
    // No `marker` anywhere in here, and that absence is the truth rather than an omission: this prose
    // names its sources in words and carries no `[n]` for a reader to follow (answer.types.ts).
    const labels = citationLabels(cited)
    const citations: AnswerCitation[] = cited.map((c, i) => ({
      documentId: c.documentId,
      anchor: c.anchor,
      label: labels[i],
    }))
    yield { type: 'citations', citations }
    yield { type: 'done' }
  }
}

// The lines `rehydrate` writes INTO a section it had to cut (retrieve-then-generate.ts): the
// "section cut here" note and the one that introduces a passage matched further down. Both are a
// whole line of their own, bracketed and elided at both ends, and both are addressed to the MODEL,
// which is told in the prompt what they mean (anthropic-answer-generator.ts). Matched by that shape
// rather than by their exact wording, so a reworded note is still caught; the spec pins the coupling
// to `CUT_MARKER` itself, which is the file that owns the string.
const INTERNAL_NOTE = /^\s*\[\.\.\..*\.\.\.\]\s*$/

// The one source this prose quotes, cut back to what it is allowed to put in front of a person.
//
// `snippet` used to BE this: one whitespace-collapsed line of at most DEFAULT_SNIPPET_MAX characters,
// straight off `toHit` (search-hit.ts). Rehydration (WP-40.5) redefined it as the whole heading
// section, real markdown, up to MAX_SECTION_CHARS = 4000 characters, possibly carrying the internal
// notes above. Nothing in this generator noticed, so the fallback that EVERY model failure takes
// answered a person with four kilobytes of raw section plus a machine-readable marker line.
//
// Cut back to the old budget rather than to a new one of its own: this prose is a sentence with a
// quotation in it, the reader has the citation to open for the rest, and the number that describes
// "a quotation" is the one the citation-bearing contract already uses.
function passage(snippet: string): string {
  const prose = snippet
    .split('\n')
    .filter((line) => !INTERNAL_NOTE.test(line))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  // The same cut as `toHit`'s, ellipsis included, so a reader can tell a quotation that stops early
  // from a section that ends there.
  return prose.length > DEFAULT_SNIPPET_MAX ? `${prose.slice(0, DEFAULT_SNIPPET_MAX - 1)}…` : prose
}

// The empty-result prose. The `reason` branch is the whole point of widening this seam (design
// 2026-08-04 §6.1): the plain sentence asserts, as a fact, that the corpus has nothing on the subject,
// and over a dead embedder or an unreachable index that is an outage reported as an answer.
// `formatToolResult` already qualifies this for the MODEL on the agentic path; this is the same
// qualification for the single-shot prose channel, which is the ONLY channel a template/CLI-only
// deployment has.
function emptyAnswerText(q: string, reason?: DegradedReason): string {
  if (!q) {
    return 'Ask a question and I will answer from the knowledge base, with citations.'
  }
  if (reason) {
    return (
      `I could not search the knowledge base reliably just now (${reason}), so I cannot say whether ` +
      `it has anything about "${q}" — this is not a "nothing found" answer. Retry once that is resolved.`
    )
  }
  return `I couldn't find anything in the knowledge base for "${q}". Try different terms or widen the scope.`
}

// A degraded retrieval that still found hits is still answered from them (the `degraded` contract in
// answer.types.ts) — but the prose must not present a partial pool as the whole of what the KB knows,
// which is the same failure as the empty path in a quieter form.
function caveat(reason?: DegradedReason): string {
  return reason
    ? ` Note: retrieval was degraded (${reason}), so these may not be the only or the best matching sections.`
    : ''
}
