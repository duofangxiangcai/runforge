import {
  BadRequestException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common'
import { TextGenerationService } from '../core/textgen/textgen.service'
import { extractJsonBlock } from '../requirement/requirement-ai'
import type { TicketDigest } from './relay-contract'

// The languages a digest can be asked for. Shared with TextTranslationService's list rather than
// widened here: a reader picks one of the three the app is built in, and anything else is a caller
// bug worth refusing loudly instead of an unpredictable model reply worth rendering.
const LANG_NAMES: Record<string, string> = {
  de: 'German',
  en: 'English',
  zh: 'Chinese',
}

const SYSTEM =
  'You read a cross-border R&D collaboration ticket and pull out what it is asking for. ' +
  'The ticket arrives as its description followed by its comments, oldest first — a timeline. ' +
  'LATER ENTRIES SUPERSEDE EARLIER ONES: when a comment changes, drops or replaces something the ' +
  'description asked for, report the latest position and do not report the one it replaced. ' +
  'Reply with ONLY a compact JSON object, nothing else: ' +
  '{"headline":"...","todos":["...","..."]}. ' +
  '"headline" is ONE sentence saying what this ticket is for, as it stands now. ' +
  '"todos" are the concrete things the ticket currently asks somebody to do, shortest first, at ' +
  'most six, each one short enough to scan. Use an empty array when nothing concrete is asked for. ' +
  'Write both in {lang}, whatever language the ticket is in. ' +
  'Never invent work the ticket does not ask for, and never restate the whole thread — a reader ' +
  'who wanted that would read the ticket.'

// What the model is handed. The comments carry no author and no timestamp: the digest answers "what
// does this ticket ask for", and order is the only thing about a comment that changes that answer.
export interface DigestSource {
  description: string
  comments: string[]
}

// Description first, then each comment on its own labelled line, oldest first. Labelled rather than
// run together so the model can tell where the brief ends and the thread begins — without that
// boundary "supersedes" has nothing to bite on.
function promptText(source: DigestSource): string {
  const parts: string[] = []
  const description = source.description.trim()
  if (description) parts.push(`DESCRIPTION:\n${description}`)
  source.comments
    .map((c) => c.trim())
    .filter(Boolean)
    .forEach((c, i) => parts.push(`COMMENT ${i + 1}:\n${c}`))
  return parts.join('\n\n')
}

// Pulls "what is this ticket asking for" out of a ticket's description AND its comments, for display
// only. Both, because a ticket's requirements move in its thread: a digest built from the description
// alone would state a superseded version of the ask with a straight face.
//
// Nothing here is cached or written back: the digest is recomputed whenever a reader asks for one, so
// it can never disagree with the description it came from. That costs a model call per press, which
// is why the press is a button rather than something that happens on open.
@Injectable()
export class DescriptionDigestService {
  private readonly logger = new Logger(DescriptionDigestService.name)

  constructor(private readonly textgen: TextGenerationService) {}

  async digest(source: DigestSource, lang: string): Promise<TicketDigest> {
    const text = promptText(source)
    // Checked before the empty-text shortcut so a caller asking for an impossible language hears about
    // it whatever the ticket happens to contain — otherwise the bug hides until someone opens a ticket
    // that actually has a description.
    // `Object.hasOwn` before the read: `lang` is caller-supplied, and a plain object literal
    // answers `LANG_NAMES['toString']` (etc.) with the inherited `Object.prototype` member instead
    // of "not found".
    // A 400, not a 503: the request can never succeed, so it must not read as a transient outage
    // that a client retries.
    const langName = Object.hasOwn(LANG_NAMES, lang) ? LANG_NAMES[lang] : undefined
    if (!langName) {
      throw new BadRequestException(`Cannot summarise into '${lang}'`)
    }
    if (!text) return { headline: '', todos: [] }
    if (!this.textgen.available('textgen:relay')) {
      throw new ServiceUnavailableException('AI summary is not available')
    }

    let raw: string
    try {
      raw = await this.textgen.generate(SYSTEM.replace('{lang}', langName), text, {
        purpose: 'textgen:relay',
      })
    } catch (err) {
      // The client gets a generic 503; the cause (timeout, rate limit, provider fault) goes to the log.
      this.logger.warn(
        `AI digest generation failed: ${err instanceof Error ? err.message : String(err)}`,
      )
      throw new ServiceUnavailableException('AI summary failed')
    }
    const parsed = parse(raw)
    if (!parsed) {
      throw new ServiceUnavailableException('AI summary returned no usable JSON')
    }
    return parsed
  }
}

// Refuses rather than salvages. A digest that lost half its todos looks exactly like a complete one,
// so the reader has no way to tell they are acting on a partial list — which makes a wrong-but-
// plausible answer worse here than no answer at all. A missing headline is that case, hence null.
// Individual junk entries inside an otherwise good list are dropped: those the model volunteered, and
// the surrounding list is still the model's own complete answer.
// The object is taken by a brace-balanced scan, not a greedy `{...}` match: a reply that carries prose
// with braces or a second object after the digest would otherwise hand JSON.parse an invalid span.
function parse(raw: string): TicketDigest | null {
  const found = extractJsonBlock(raw)
  if (found === null || typeof found !== 'object' || Array.isArray(found)) return null
  const obj = found as Record<string, unknown>
  if (typeof obj.headline !== 'string' || !obj.headline.trim()) return null
  const todos = Array.isArray(obj.todos)
    ? obj.todos.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    : []
  return { headline: obj.headline.trim(), todos: todos.map((t) => t.trim()) }
}
