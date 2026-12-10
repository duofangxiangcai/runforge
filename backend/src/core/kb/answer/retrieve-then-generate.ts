import type { KbReadService } from '../kb-read.service'
import { multiQuerySearch } from '../multi-query'
import type { SearchHit, SearchResult } from '../kb-shape'
import type {
  AnswerChunk,
  AnswerEvent,
  AnswerGenerator,
  KbAnswerGenerator,
  KbAskOptions,
  RetrievedContext,
} from './answer.types'

export function toAnswerChunk(h: SearchHit): AnswerChunk {
  return { documentId: h.via.documentId, anchor: h.via.anchor, title: h.title, snippet: h.snippet }
}

// The one projection from a retrieval to what a single-shot generator answers from. One function, for
// the same reason `degradedEvents` is one function: every caller that flattens hits into chunks must
// carry `degraded` across with them, and a second hand-rolled `{ chunks: … }` literal is exactly where
// that would get dropped (design 2026-08-04 §6.1). The two production call sites go through `rehydrate`
// below, which falls back to exactly this projection when there is nothing to rehydrate.
export function toRetrievedContext(
  result: Pick<SearchResult, 'hits' | 'degraded'>,
): RetrievedContext {
  return { chunks: result.hits.map(toAnswerChunk), degraded: result.degraded }
}

// The generator answers from the heading SECTION a hit sits in, not from the 480-character embedding
// chunk that happened to match. Measured 2026-09-16: a three-document answer was written from ~2.5 KB
// of text in total, and the question "which way does the customer ui reach the Paradise database"
// was answered from the bullet list under a diagram while the diagram itself (a sibling chunk of the
// same anchor, never retrieved) was the thing that held the call chain. The answer named the wrong
// service and never named the frontend at all. 480 is the TEI 512-token bound (chunking.ts:88-97) and
// is justified for the EMBEDDER; nothing ever said the generation unit has to equal the embedding unit.
//
// What this rebuilds. `KbReadService.resolveCitation` resolves an anchor to the whole heading section
// (`findAnchor`, kb-read.ts, joins the contiguous run of chunks that share the anchor) and returns it
// as stored: real markdown, with its lists and fences, instead of the whitespace-collapsed
// 500-character `snippet`. What retrieval itself matched is appended when the resolved section does not
// already carry it, so a read that is stale or fails costs nothing that retrieval had found.
//
// THE SIZE, and why it is capped. A heading section is whatever an author wrote under one heading. The
// corpus this runs on has 2865 of them: median 902 characters, p95 3432, but 110 over 4000 and one of
// 144739 (the WIP table of projects/sampleapp/sampleapp-vulnerabilities). Retrieval merges four query variants
// and hands over up to sixteen hits, so joining without a bound makes a single hit into that one section
// a 144 KB user message, and the prompt size stops being a property of the code and becomes a property
// of whatever an author last pasted into a wiki page. The two caps below bound one source and the set of
// them; a source that had to be cut SAYS SO in its own body, because an answer written from the first
// 4000 characters of a section must not be able to tell the reader what the rest of it does not contain
// (findings #8 and #9 are exactly that sentence, made about the corpus from a 480-character chunk).

// One source. 4000 characters is roughly a printed page and leaves 96% of the corpus's sections whole.
export const MAX_SECTION_CHARS = 4000

// All the sources of one answer, spent in rank order. Eight median sections are ~7 KB, so this binds
// only when several long ones are retrieved at once, and then it binds the rank-lowest of them.
export const MAX_CONTEXT_CHARS = 24000

// What a source is still allowed once the total is spent, so that a rank-low source is never dropped
// or left emptier than it was before rehydration existed. It is a floor on `room`, not on the result:
// the passages retrieval matched are kept on top of it, so a source can come out around a kilobyte
// and the true ceiling is MAX_CONTEXT_CHARS plus roughly that per source, not MAX_CONTEXT_CHARS flat.
const MIN_SECTION_CHARS = 700

// The floor under the section's own head when a source carries many matched passages: without it, a
// section that matched eight queries would be handed over as eight snippets and no heading at all.
const MIN_HEAD_CHARS = 400

// The phrase a cut source carries in its body, and the phrase a generator's prompt has to name so the
// model can recognise one. Exported because those two strings must not drift apart: a prompt naming a
// marker the body no longer carries is a rule the model has no way to follow.
export const CUT_MARKER = 'section cut here'

export async function rehydrate(
  read: Pick<KbReadService, 'resolveCitation'>,
  result: Pick<SearchResult, 'hits' | 'degraded'>,
  username: string,
): Promise<RetrievedContext> {
  if (result.hits.length === 0) {
    return toRetrievedContext(result)
  }
  // Grouped by section FIRST: two chunks of one section are ONE source once they are rebuilt from the
  // same anchor, and numbering the same text twice in the prompt would spend the context twice and
  // invite two citations pointing at one place.
  const sections = new Map<string, SearchHit[]>()
  for (const h of result.hits) {
    const key = `${h.via.documentId}#${h.via.anchor}`
    const group = sections.get(key)
    if (group) {
      group.push(h)
    } else {
      sections.set(key, [h])
    }
  }
  // Read in parallel, spend sequentially: a Map iterates in insertion order, which is the merged rank
  // order, so what one section leaves of the total budget goes to the next section by rank and the
  // reads still cost one round trip rather than one per section.
  const groups = [...sections.values()]
  const texts = await Promise.all(
    groups.map((hits) => sectionText(read, hits[0].via.documentId, hits[0].via.anchor, username)),
  )
  const chunks: AnswerChunk[] = []
  let spent = 0
  for (const [i, hits] of groups.entries()) {
    const room = Math.max(MIN_SECTION_CHARS, Math.min(MAX_SECTION_CHARS, MAX_CONTEXT_CHARS - spent))
    const chunk = sectionChunk(hits, texts[i], room)
    // Counted on what is actually handed over, not on what was asked for, so the running total is the
    // prompt's real size.
    spent += chunk.snippet.length
    chunks.push(chunk)
  }
  return { chunks, degraded: result.degraded }
}

function sectionChunk(hits: SearchHit[], section: string | undefined, room: number): AnswerChunk {
  const first = hits[0]
  const body = (section ?? '').trim()
  const retrieved = hits.map((h) => (h.snippet ?? '').trim()).filter((s) => s.length > 0)
  if (!body) {
    // Nothing was resolved: this is the projection the path produced before rehydration existed, and a
    // read that fails or finds nothing must not cost an answer retrieval already produced.
    return { ...toAnswerChunk(first), snippet: join(retrieved) || first.snippet }
  }
  // Substring, not equality: the retrieved snippet of a chunk IS that chunk's text with its whitespace
  // collapsed, so without this every section would be handed over with its own middle repeated after it.
  const whole = flatten(body)
  const extra = retrieved.filter((s) => !whole.includes(flatten(s)))
  if (body.length + charsOf(extra) <= room) {
    // The section fits. It goes first because that is its place in the document: it starts at the
    // heading, and anything retrieved under the same anchor sits at or after it.
    return { ...toAnswerChunk(first), snippet: join([body, ...extra]) }
  }
  // Over budget. What retrieval matched is kept whole (it is the part of the section the question
  // actually reached, and each piece is at most 500 characters), the head of the section fills what is
  // left of the room, down to MIN_HEAD_CHARS. The reservation covers EVERY retrieved passage, not just
  // the ones outside the section, because once the section is cut any of them can fall outside the head;
  // a section that keeps most of them inside its head simply comes in under budget.
  const head = cutAtLine(body, Math.max(MIN_HEAD_CHARS, room - charsOf(retrieved)))
  // Deduplicated against what is actually SHOWN rather than against the whole section: a passage the
  // search matched down in the part that had to be cut is the one passage the model must not lose.
  const shown = flatten(head)
  const kept = retrieved.filter((s) => !shown.includes(flatten(s)))
  const missing = body.length - head.length
  const note = `[... ${CUT_MARKER}: ${missing} of its ${body.length} characters are not shown ...]`
  const after = kept.length
    ? `${note}\n[... what follows is a passage the search matched further down this same section ...]`
    : note
  return { ...toAnswerChunk(first), snippet: join([head, after, ...kept]) }
}

function join(pieces: string[]): string {
  return pieces.filter((p) => p.length > 0).join('\n\n')
}

function charsOf(pieces: string[]): number {
  return pieces.reduce((n, p) => n + p.length + 2, 0)
}

// Cut to `room` characters at the last line break inside it, so the head ends on a line of the document
// instead of mid-word. A break in the first half of the room is ignored: a section whose first line is
// itself very long (a table row, a pasted URL) would otherwise give up nearly all of its budget. The
// hard cut drops a trailing lone high surrogate, for the reason `safeSliceEnd` (chunking.ts) exists:
// half a surrogate pair is mangled to U+FFFD by the UTF-8 encoding of the model call.
function cutAtLine(text: string, room: number): string {
  if (text.length <= room) {
    return text
  }
  const head = text.slice(0, room)
  const nl = head.lastIndexOf('\n')
  return nl > room / 2
    ? head.slice(0, nl).trimEnd()
    : head.replace(/[\uD800-\uDBFF]$/, '').trimEnd()
}

// A read that fails must not cost the answer: retrieval already succeeded, and the snippets alone are
// what this path produced before rehydration existed.
async function sectionText(
  read: Pick<KbReadService, 'resolveCitation'>,
  documentId: string,
  anchor: string,
  username: string,
): Promise<string | undefined> {
  try {
    return (await read.resolveCitation(documentId, anchor, username))?.snippet
  } catch {
    return undefined
  }
}

// The comparison form. `snippet` is the same text whitespace-collapsed and cut at 500 with an ellipsis
// (search-hit.ts), so two renderings of one chunk only recognise each other once both are flattened the
// same way and the cut marker is off the end.
function flatten(text: string): string {
  return text.replace(/\s+/g, ' ').trim().replace(/…$/, '')
}

// The one place a retrieval's `degraded` becomes an AnswerEvent — every generator that retrieves goes
// through it, so there is a single rule for when the caveat is emitted (and, just as important, when
// it is NOT: a trustworthy retrieval yields nothing at all, or the field would train callers to
// ignore it). Returns an array so a caller can `yield*` it unconditionally.
export function degradedEvents(result: Pick<SearchResult, 'degraded'>): AnswerEvent[] {
  return result.degraded ? [{ type: 'degraded', reason: result.degraded.reason }] : []
}

// Tier 2 / fast path (design 2026-07-14 §2.2): the multi-query retrieval this repo has always used,
// now username-aware, feeding the existing single-shot AnswerGenerator (Anthropic or template) — no
// tool calling, no multi-round loop. `retrieve`/`generateFrom` are split out from `generate` so
// TieredAnswerGenerator (Task 9) can inspect retrieval confidence before deciding whether to escalate,
// without paying for a second search.
export class RetrieveThenGenerate implements KbAnswerGenerator {
  constructor(
    private readonly read: KbReadService,
    private readonly inner: AnswerGenerator,
  ) {}

  // Returns the whole merged SearchResult, not just its hits: `degraded` has to reach the answer
  // layer, and a `SearchHit[]` return is exactly how it stopped there before (design 2026-08-04 §6.1
  // — with TEI down the generator wrote prose asserting the KB has nothing on the subject). The type
  // is deliberately the widening that BREAKS every caller rather than an extra optional field: an
  // optional field is satisfied by omission, which is how the original bug survived `tsc`.
  async retrieve(question: string, username: string, limit?: number): Promise<SearchResult> {
    const merged = await multiQuerySearch(
      (q, l) => this.read.searchKb(q, username, l, { record: false }),
      question,
      limit,
    )
    // One question, one record: the variants above did not record themselves.
    this.read.recordNoHits(question, username, merged)
    return merged
  }

  generateFrom(question: string, retrieved: RetrievedContext): AsyncIterable<AnswerEvent> {
    return this.inner.generate(question, retrieved)
  }

  // The rehydrating projection, exposed because TieredAnswerGenerator retrieves through `retrieve` and
  // then generates through `generateFrom`; without this it would hand the model the raw chunks while
  // this class's own `generate` hands it sections, which is the same answer lane producing two
  // different qualities of context depending on which tier happened to run.
  rehydrate(
    result: Pick<SearchResult, 'hits' | 'degraded'>,
    username: string,
  ): Promise<RetrievedContext> {
    return rehydrate(this.read, result, username)
  }

  // Only `opts.limit` is read here: this is the single-shot tier, with no escalation to ask for and no
  // toolbox to put code search in — `deepSearch` / `codeSearch` are ignored, exactly as today.
  async *generate(
    question: string,
    username: string,
    opts?: KbAskOptions,
  ): AsyncIterable<AnswerEvent> {
    const result = await this.retrieve(question, username, opts?.limit)
    // Before the generation, never after: the caveat has to precede the prose it qualifies.
    yield* degradedEvents(result)
    yield* this.generateFrom(question, await this.rehydrate(result, username))
  }
}
