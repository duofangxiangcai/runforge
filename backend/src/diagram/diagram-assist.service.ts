import { BadRequestException, Inject, Injectable, Logger, Optional } from '@nestjs/common'
import { KbReadService } from '../core/kb/kb-read.service'
import { hasSearchableQuestion, multiQuerySearch } from '../core/kb/multi-query'
import type { DegradedReason, SearchHit, SearchResult } from '../core/kb/kb-shape'
import type { TextStreamFn } from '../core/kb/answer/anthropic-answer-generator'
import { errorMessage } from '../core/util/error-message'
import {
  asDiagramType,
  buildAnnotation,
  extractSteps,
  type Annotation,
  type DiagramType,
} from '../agent/diagram-artifact'
import {
  annotationToRequirements,
  type EarsClause,
  type EarsKind,
  type RequirementsDraft,
} from './ears'

// Injection token for the text streamer SOURCE (CLI-first -> Anthropic API -> null). A thunk rather
// than the streamer itself: the Anthropic key is provisioned in CoreModule.onModuleInit, which runs
// after every provider factory, so a streamer resolved at assembly time never sees it (see
// diagram.module.ts). The thunk returning `null` => no model configured, so the service goes straight
// to the deterministic fallback. Defined here (not in the module) so the service file has no import
// cycle with the module.
export const DIAGRAM_TEXT_STREAMER = Symbol('DIAGRAM_TEXT_STREAMER')

export type DiagramStreamerSource = () => TextStreamFn | null

export type Provenance = 'ai-grounded' | 'deterministic'

// What the KB contributed to an `ai-grounded` result. `provenance: 'ai-grounded'` alone says the model
// wrote this from knowledge-base excerpts — it does not say the excerpts were all the KB had. With a
// dead embedder the excerpts are empty and the model dutifully "grounds" an annotation in nothing
// (design 2026-08-04 §6.1). `degraded` is that missing qualifier, structured so a caller can branch on
// it; absent means the retrieval behind this result was trustworthy.
export interface KbGrounding {
  provenance: Provenance
  degraded?: { reason: DegradedReason }
}

// Deterministic output makes no claim about the KB at all, so it carries no caveat. That holds on both
// paths that produce it: when no model is configured the KB is never consulted, and when the model
// answer is unusable (or the model or retrieval fails) the KB excerpts are discarded together with
// it, so nothing in the output rests on them. Attaching a caveat there would be the false positive
// that teaches callers to ignore the field.
function aiGrounded(retrieved: SearchResult): KbGrounding {
  return {
    provenance: 'ai-grounded',
    ...(retrieved.degraded ? { degraded: retrieved.degraded } : {}),
  }
}

const RETRIEVE_LIMIT = 6
// The most model output one call buffers. Both answers are a small JSON object (an annotation, or a
// handful of EARS clauses); an answer past this budget is a runaway, and buffering it whole would
// hand an unbounded string to the parser and to the client. Past it the call falls back.
export const MAX_MODEL_ANSWER_CHARS = 64_000
const EARS_KINDS: ReadonlySet<string> = new Set<EarsKind>(['ubiquitous', 'event', 'guard', 'todo'])

const ANNOTATE_SYSTEM = [
  'You produce a structured annotation for a software diagram.',
  'Ground your output ONLY in the provided knowledge-base excerpts and the diagram; invent nothing.',
  'Return ONLY a JSON object with keys: title (string), description (string),',
  'nodeNotes (array of strings), assumptions (array of strings). No prose, no markdown fences.',
].join(' ')

const REQUIREMENTS_SYSTEM = [
  'You draft EARS-style software requirements from a structured annotation.',
  'Ground ONLY in the annotation and the provided knowledge-base excerpts; invent nothing.',
  "Each clause kind is one of: 'ubiquitous', 'event', 'guard', 'todo'.",
  "Use 'todo' for genuine gaps rather than fabricating a requirement.",
  'Return ONLY a JSON object with keys: title (string), story (string), invest (string),',
  'clauses (array of objects {kind, text}). No prose, no markdown fences.',
].join(' ')

// Concatenate a streamed answer into one string (these endpoints parse JSON, so streaming buys nothing).
// Throws past MAX_MODEL_ANSWER_CHARS; leaving the loop early closes the stream.
async function collect(stream: AsyncIterable<string>): Promise<string> {
  let out = ''
  for await (const piece of stream) {
    out += piece
    if (out.length > MAX_MODEL_ANSWER_CHARS) {
      throw new Error(`model answer exceeds ${MAX_MODEL_ANSWER_CHARS} characters`)
    }
  }
  return out
}

// The balanced JSON object that starts at `start` (a `{`), string- and escape-aware, or null when it
// never closes.
function balancedObjectAt(text: string, start: number): string | null {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
    } else if (ch === '"') {
      inString = true
    } else if (ch === '{') {
      depth++
    } else if (ch === '}') {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

// Pull the first JSON object out of a model answer, tolerating ```json fences and surrounding prose.
// Each `{` is tried as the start of a balanced object, so prose with braces before the payload, or a
// second object or example after it, does not discard a correct answer.
function parseJson(text: string): unknown {
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    const candidate = balancedObjectAt(text, start)
    if (candidate === null) break
    try {
      return JSON.parse(candidate)
    } catch {
      // Not JSON (prose in braces): try the next `{`.
    }
  }
  return null
}

function asStringArray(v: unknown): string[] | null {
  return Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null
}

// Validate the model's annotation shape; null => caller falls back to deterministic.
function validateAnnotation(v: unknown): Annotation | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  const nodeNotes = asStringArray(o.nodeNotes)
  const assumptions = asStringArray(o.assumptions)
  if (
    typeof o.title !== 'string' ||
    typeof o.description !== 'string' ||
    !nodeNotes ||
    !assumptions
  ) {
    return null
  }
  return { title: o.title, description: o.description, nodeNotes, assumptions }
}

// Validate the model's EARS draft shape; null => caller falls back to deterministic.
function validateRequirements(v: unknown): RequirementsDraft | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (typeof o.title !== 'string' || typeof o.story !== 'string' || typeof o.invest !== 'string')
    return null
  if (!Array.isArray(o.clauses) || o.clauses.length === 0) return null
  const clauses: EarsClause[] = []
  for (const c of o.clauses) {
    if (!c || typeof c !== 'object') return null
    const cc = c as Record<string, unknown>
    if (typeof cc.text !== 'string' || !cc.text.trim()) return null
    if (typeof cc.kind !== 'string' || !EARS_KINDS.has(cc.kind)) return null
    clauses.push({ kind: cc.kind as EarsKind, text: cc.text })
  }
  return { title: o.title, story: o.story, invest: o.invest, clauses }
}

function sourcesText(hits: SearchHit[]): string {
  return hits.map((h, i) => `[${i + 1}] ${h.title}\n${h.snippet}`).join('\n\n')
}

@Injectable()
export class DiagramAssistService {
  private readonly logger = new Logger(DiagramAssistService.name)

  constructor(
    private readonly kb: KbReadService,
    @Optional()
    @Inject(DIAGRAM_TEXT_STREAMER)
    private readonly streamer: DiagramStreamerSource = () => null,
  ) {}

  // The whole SearchResult, not `.hits` — dropping the merged result here is what left the KB's
  // "I could not be reached" indistinguishable from its "I have nothing" one layer up.
  private async retrieve(query: string, username: string): Promise<SearchResult> {
    const merged = await multiQuerySearch(
      (q, l) => this.kb.searchKb(q, username, l, { record: false }),
      query,
      RETRIEVE_LIMIT,
    )
    // One question, one record: the variants above did not record themselves.
    this.kb.recordNoHits(query, username, merged)
    return merged
  }

  // The model path both endpoints share: retrieve, prompt, collect, parse, validate. Null => the caller
  // answers with its deterministic fallback. A failure anywhere on the path (the KB, the streamer, an
  // oversized answer) degrades rather than becoming a 500, because these endpoints always return a
  // valid payload; it is logged, so a broken model path stays distinguishable from an unusable answer.
  private async grounded<T>(
    query: string,
    username: string,
    system: string,
    userText: (sources: string) => string,
    validate: (v: unknown) => T | null,
  ): Promise<{ value: T; grounding: KbGrounding } | null> {
    const streamer = this.streamer()
    if (!streamer) return null
    try {
      const retrieved = await this.retrieve(query, username)
      const text = await collect(
        streamer({ system, userText: userText(sourcesText(retrieved.hits)) }),
      )
      const value = validate(parseJson(text))
      return value ? { value, grounding: aiGrounded(retrieved) } : null
    } catch (err) {
      this.logger.warn(
        `Diagram assist model path failed, answering deterministically: ${errorMessage(err)}`,
      )
      return null
    }
  }

  // A retrieval query that concatenates to blank = the caller neither wrote an idea nor drew a diagram.
  // It used to travel all the way into `multiQuerySearch` and dereference an empty variant array — a
  // 500, an input error reported as "the server is broken".
  //
  // Why the check sits at the method entry and not inside `retrieve()`: `retrieve` is only called when a
  // streamer is configured, so putting it there would make the same request a 400 on a machine with a
  // model configured and a 200 on one without — two answers to the same input error, decided by the
  // deployment configuration. The criterion is borrowed from the retrieval side itself, so the boundary
  // is never more permissive than it (see hasSearchableQuestion).
  private requireGrounding(query: string, missing: string): string {
    if (!hasSearchableQuestion(query)) {
      throw new BadRequestException(missing)
    }
    return query
  }

  async annotate(
    idea: string,
    diagramType: DiagramType,
    diagramCode: string,
    username: string,
  ): Promise<{ annotation: Annotation } & KbGrounding> {
    const query = this.requireGrounding(
      `${idea}\n${diagramCode}`,
      'Nothing to annotate: "idea" or "diagramCode" must carry text.',
    )
    const result = await this.grounded(
      query,
      username,
      ANNOTATE_SYSTEM,
      (sources) =>
        `Idea: ${idea}\n\nDiagram (${asDiagramType(diagramType)}):\n${diagramCode}\n\nKnowledge-base excerpts:\n${sources}`,
      validateAnnotation,
    )
    return result
      ? { annotation: result.value, ...result.grounding }
      : { annotation: buildAnnotation(idea, extractSteps(idea)), provenance: 'deterministic' }
  }

  async draftRequirements(
    idea: string,
    diagramCode: string,
    annotation: Annotation,
    username: string,
  ): Promise<{ requirements: RequirementsDraft } & KbGrounding> {
    const query = this.requireGrounding(
      `${annotation.title}\n${annotation.description}\n${idea}`,
      'Nothing to draft from: the annotation title/description or "idea" must carry text.',
    )
    const result = await this.grounded(
      query,
      username,
      REQUIREMENTS_SYSTEM,
      (sources) =>
        `Idea: ${idea}\n\nAnnotation:\n${JSON.stringify(annotation)}\n\nDiagram:\n${diagramCode}\n\nKnowledge-base excerpts:\n${sources}`,
      validateRequirements,
    )
    return result
      ? { requirements: result.value, ...result.grounding }
      : { requirements: annotationToRequirements(annotation), provenance: 'deterministic' }
  }
}
