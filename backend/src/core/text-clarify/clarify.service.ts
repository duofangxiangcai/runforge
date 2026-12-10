import { Injectable, ServiceUnavailableException } from '@nestjs/common'
import { TextGenerationService } from '../textgen/textgen.service'
import { parseClarifyProtocol } from './clarify-protocol'
import type { ClarifyRoundResult, ClarifyTurn } from './clarify.types'

function buildSystemPrompt(domainContext: string): string {
  return [
    'You help a person turn an ambiguous piece of writing into a clear, unambiguous version.',
    'Domain context for this text: ' + domainContext,
    'Ask clarifying questions ONE AT A TIME until you have enough to remove ambiguity — do not guess.',
    'Before outputting DONE, check the draft against every ambiguity category named in the domain ' +
      'context above. If any of them is still unresolved, you MUST output QUESTION, not DONE — do not ' +
      'guess a value for it.',
    'Your question must be answerable in a single short sentence. If you have multiple things to ask, ' +
      'ask only the most important one now — you will get another turn.',
    'Once every category is resolved, stop asking and produce the final clear version.',
    'Respond with EXACTLY two lines of output, nothing else:',
    'Line 1: either the word QUESTION or the word DONE.',
    'Line 2 onward: if QUESTION, your single next question; if DONE, the full rewritten clear text.',
  ].join(' ')
}

// The leading protocol tag of a response that did NOT parse, with whatever separator a model put
// after it. `parseClarifyProtocol` splits on the first newline, so a model answering `DONE` or
// `DONE: <text>` on one line produces no parse at all and the whole string used to be handed to the
// user as their clarified text, tag included. The word boundary keeps `DONENESS` from being read as
// a tag with `NESS` behind it.
const LEADING_MARKER = /^(?:QUESTION|DONE)\b[\s:—–-]*/i

// What is left of an unparseable response once the tag is off, or '' when the tag was the whole of
// it. An empty remainder is a model that produced nothing, not a clarified sentence.
function withoutLeadingMarker(raw: string): string {
  return raw.trim().replace(LEADING_MARKER, '').trim()
}

const NO_USABLE_OUTPUT = 'The clarify model returned no usable output'

// transcript → single text block, since TextGenerationService.generate is one-shot (no native
// multi-turn message array). Style mirrors cli-agentic-streamer.ts's renderTranscript.
export function renderTranscript(transcript: ClarifyTurn[]): string {
  return transcript
    .map((t) => {
      if (t.role === 'draft') return `DRAFT:\n${t.text}`
      if (t.role === 'question') return `QUESTION ASKED: ${t.text}`
      return `USER ANSWER: ${t.text}`
    })
    .join('\n\n')
}

// Shared, stateless "clarify" engine — no dependency on Handoff or any other feature module. Given a
// domain context and a question-and-answer transcript, returns either the next question or a
// clarified version with a consistency check. No persistence; every call is independent.
@Injectable()
export class ClarifyService {
  private static readonly MAX_ROUNDS = 10 // hidden safety backstop, never shown to the user as a limit

  constructor(private readonly textgen: TextGenerationService) {}

  async round(input: {
    domainContext: string
    transcript: ClarifyTurn[]
    forceFinish?: boolean
  }): Promise<ClarifyRoundResult> {
    const questionCount = input.transcript.filter((t) => t.role === 'question').length
    const forceFinish = input.forceFinish === true || questionCount >= ClarifyService.MAX_ROUNDS

    const raw = await this.textgen.generate(
      buildSystemPrompt(input.domainContext) +
        (forceFinish ? ' The user wants the final version NOW — output DONE, not QUESTION.' : ''),
      renderTranscript(input.transcript),
      { purpose: 'textgen:text-clarify' },
    )
    const parsed = parseClarifyProtocol(raw)

    // Fail-open: an unparseable response is treated as the clarified text itself, but the consistency
    // check is skipped rather than faked — consistencyCheck is null (not an empty-differences object)
    // so "not verified" can never be displayed as "verified, no issues found".
    //
    // Failing open is not failing blind: the raw text must never be the internal protocol tag, nor
    // nothing at all (`clarifiedText: ''` would silently replace the user's draft with an empty
    // string). Both callers already convert a 503 into the "AI clarify unavailable" fallback.
    if (!parsed) {
      const stripped = withoutLeadingMarker(raw)
      if (stripped === '') {
        throw new ServiceUnavailableException(NO_USABLE_OUTPUT)
      }
      return {
        phase: 'done',
        clarifiedText: stripped,
        consistencyCheck: null,
      }
    }
    if (parsed.phase === 'question' && !forceFinish) {
      return parsed
    }

    let clarifiedText: string
    if (parsed.phase === 'done') {
      clarifiedText = parsed.clarifiedText
    } else {
      const finalized = await this.finalize(input)
      // The model disobeyed forceFinish on both attempts — fail open exactly like the top-level
      // unparseable case (consistencyCheck null, not run on it) rather than let raw QUESTION-tagged
      // text masquerade as a verified-clean clarified result.
      if (!finalized.parsed) {
        if (finalized.text === '') {
          throw new ServiceUnavailableException(NO_USABLE_OUTPUT)
        }
        return { phase: 'done', clarifiedText: finalized.text, consistencyCheck: null }
      }
      clarifiedText = finalized.text
    }
    const consistencyCheck = await this.verify(input.transcript, clarifiedText)
    return { phase: 'done', clarifiedText, consistencyCheck }
  }

  // forceFinish hit but the model still returned QUESTION: one more forced-DONE attempt.
  private async finalize(input: {
    domainContext: string
    transcript: ClarifyTurn[]
  }): Promise<{ text: string; parsed: boolean }> {
    const raw = await this.textgen.generate(
      buildSystemPrompt(input.domainContext) + ' Output DONE now, not QUESTION.',
      renderTranscript(input.transcript),
      { purpose: 'textgen:text-clarify' },
    )
    const parsed = parseClarifyProtocol(raw)
    if (parsed?.phase === 'done') return { text: parsed.clarifiedText, parsed: true }
    // Still disobeying: prefer the parsed question payload (no literal "QUESTION\n" tag) over the
    // raw two-line text, falling back to raw only if it didn't even parse as a question —
    // with the same tag strip as `round`, since this string is shown to the user.
    return { text: parsed?.question ?? withoutLeadingMarker(raw), parsed: false }
  }

  // Three independent calls: extract intent from the full exchange, blindly reconstruct intent from
  // ONLY the clarified text (no transcript — this is what makes it a real back-translation check, not
  // self-review), then diff the two. Letting one call both produce and grade its own output would prove
  // nothing.
  private async verify(
    transcript: ClarifyTurn[],
    clarifiedText: string,
  ): Promise<{ reconstructedIntent: string; differences: string[] }> {
    const sourceIntent = await this.textgen.generate(
      'Given this exchange, state in one or two sentences what the person actually intends to convey.',
      renderTranscript(transcript),
      { purpose: 'textgen:text-clarify' },
    )
    const reconstructedIntent = await this.textgen.generate(
      'You are given ONLY the following text, with no other context. State in one or two sentences ' +
        'what you understand it to mean.',
      clarifiedText,
      { purpose: 'textgen:text-clarify' },
    )
    const diffRaw = await this.textgen.generate(
      'Compare these two statements of intent. A difference is meaningful only if it changes a fact, ' +
        'a deadline, a commitment level, or an owner — wording or tone differences alone are not ' +
        'meaningful and must not be reported. List any meaningful differences as short bullet points ' +
        '(one per line). If there are none, output nothing.',
      `Intent A (original): ${sourceIntent}\n\nIntent B (reconstructed from the clarified text): ${reconstructedIntent}`,
      { purpose: 'textgen:text-clarify' },
    )
    // The model doesn't reliably follow "output nothing" when there's no difference — it often
    // explains in prose instead. Only count lines that actually follow the requested bullet format;
    // a "no differences" sentence has no bullet marker and is dropped rather than reported as one.
    const BULLET = /^(-|\*|•|\d+[.)])\s*/
    const differences = diffRaw
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => BULLET.test(l))
    return { reconstructedIntent: reconstructedIntent.trim(), differences }
  }
}
