import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common'
import { readFailed, readOk, type ReadOutcome } from '../core/read-outcome'
import { TextGenerationService } from '../core/textgen/textgen.service'
import { extractJsonBlock } from '../requirement/requirement-ai'
import type { RelayDirection, RelayType, TrilingualTitle } from './relay-contract'

const SYSTEM =
  'You fill a DE↔CN collaboration-ticket form from a natural-language brief. ' +
  'Reply with ONLY a compact JSON object, nothing else: ' +
  '{"title":{"de":"...","en":"...","zh":"..."},"ticketType":"Feature|Bug|Question|Spec",' +
  '"direction":"DE→CN|CN→DE","description":"..."}. ' +
  'The title is one concise line (max 80 chars) in all three languages. ' +
  '"description" is a 1–3 sentence summary. Write it in German if the brief is in German, and in ' +
  'English for every other brief — including a Chinese one. Never write the description in Chinese. ' +
  'Pick "direction" only if the brief implies who hands work to whom; otherwise use "DE→CN". ' +
  'Never invent requirements that are not in the brief. ' +
  'If the brief does not give you enough information to confidently determine a field, OMIT that ' +
  'field from the JSON entirely — never guess or invent a value just to fill every key.'

const TYPES: ReadonlySet<RelayType> = new Set(['Feature', 'Bug', 'Question', 'Spec'])
const DIRECTIONS: ReadonlySet<RelayDirection> = new Set<RelayDirection>(['DE→CN', 'CN→DE'])

export type SuggestionParseFailure = 'no-json-object' | 'unparseable-json' | 'no-usable-field'

export interface FormSuggestion {
  title?: TrilingualTitle
  ticketType?: RelayType
  direction?: RelayDirection
  description?: string
}

// Real-AI form fill for the /tickets create dialog (DESIGN-0008 §AI form-fill — the "reserved agent
// path" realized via the BFF). The model only PROPOSES values; the human reviews and submits. No
// model / parse failure surfaces as 503 so the frontend can fall back to its offline heuristic.
//
// The proposed description is English (German brief in, German out) because a ticket is stored in
// English or German and never in Chinese — see write-language.ts. A Chinese brief is the common case
// here, and having the model answer in the brief's language put Chinese straight into the field the
// author is about to submit. This is the default, not the enforcement: the author can still type over
// it, which is what the form's own translate control and the write guard are for.
@Injectable()
export class FormSuggestionService {
  private readonly logger = new Logger(FormSuggestionService.name)

  constructor(private readonly textgen: TextGenerationService) {}

  async suggest(brief: string): Promise<FormSuggestion> {
    const text = brief.trim()
    if (!text) {
      throw new BadRequestException('brief must not be empty')
    }
    if (!this.textgen.available('textgen:relay')) {
      throw new ServiceUnavailableException('AI suggestion is not available')
    }
    let raw: string
    try {
      raw = await this.textgen.generate(SYSTEM, text, { purpose: 'textgen:relay' })
    } catch (err) {
      // The client gets a generic 503 and falls back to its heuristic; the cause goes to the log.
      this.logger.warn(
        `AI suggestion generation failed: ${err instanceof Error ? err.message : String(err)}`,
      )
      throw new ServiceUnavailableException('AI suggestion failed')
    }
    const parsed = this.parse(raw)
    if (!parsed.ok) {
      throw new ServiceUnavailableException(
        `AI suggestion returned no usable JSON (${parsed.reason})`,
      )
    }
    return parsed.value
  }

  /**
   * An outcome, not a nullable `FormSuggestion`.
   *
   * `{}` is a legitimate-looking `FormSuggestion` — every field is optional — and it is truthy, so
   * a model reply whose JSON parsed but carried no field the validation accepted used to resolve
   * `suggest` with an empty suggestion instead of the 503 this class's contract promises. The
   * frontend's offline heuristic is bound to that 503; an empty success silently replaced it with
   * a form the author was handed blank, with no sign anything had gone wrong.
   *
   * The three failures are named separately because they are different facts about the model's
   * answer (no JSON at all, malformed JSON, well-formed JSON with nothing usable in it) and the
   * 503's message carries the one that happened.
   *
   * The object is taken by a brace-balanced scan rather than a greedy `{...}` match, so prose with
   * braces or a second object after the answer does not turn a valid reply into unparseable JSON.
   */
  private parse(raw: string): ReadOutcome<FormSuggestion, SuggestionParseFailure> {
    if (!raw.includes('{')) return readFailed('no-json-object')
    const found = extractJsonBlock(raw)
    if (found === null || typeof found !== 'object' || Array.isArray(found)) {
      return readFailed('unparseable-json')
    }
    const obj = found as Record<string, unknown>
    const out: FormSuggestion = {}
    // A title is all three languages or none: a blank part would hand the author a half-empty
    // title that looks filled in. The 80-char limit stays a prompt instruction, not a cut: the
    // author reviews and edits every proposed value before submitting.
    const title = obj.title as Partial<TrilingualTitle> | undefined
    const part = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
    if (title && part(title.de) && part(title.en) && part(title.zh)) {
      out.title = { de: part(title.de), en: part(title.en), zh: part(title.zh) }
    }
    if (TYPES.has(obj.ticketType as RelayType)) {
      out.ticketType = obj.ticketType as RelayType
    }
    if (DIRECTIONS.has(obj.direction as RelayDirection)) {
      out.direction = obj.direction as RelayDirection
    }
    if (typeof obj.description === 'string' && obj.description.trim()) {
      out.description = obj.description.trim()
    }
    // Not `readOk(out)`: an object with no field is the empty success this reader must never
    // produce, because it is the value a fully successful suggestion of "nothing" would have.
    if (Object.keys(out).length === 0) return readFailed('no-usable-field')
    return readOk(out)
  }
}
