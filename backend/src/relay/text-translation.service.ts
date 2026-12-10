import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common'
import { TextGenerationService } from '../core/textgen/textgen.service'
import { RelayTextTranslationStore } from './relay-text-translation.store'
import { hasChinese } from './write-language'
import { errorMessage } from '../core/util/error-message'
import { sha256Hex } from '../core/util/sha256'

const LANG_NAMES: Record<string, string> = {
  de: 'German',
  en: 'English',
  zh: 'Chinese',
}

// The target language is named in the user turn, not only here. It used to live in this system line
// alone, alongside a clause telling the model to leave anything already in the target language
// unchanged — and the pair of them invited it to reason about the source language and then answer in
// English regardless of what was asked. A cache keyed by (text, language) then kept that answer for
// good: the observed failure was an English sentence stored as the Chinese rendering.
const SYSTEM =
  'You are a translation engine for a collaboration ticket. The user gives you a target language ' +
  'and a JSON array of strings. Reply with ONLY a JSON array of the same length, each entry the ' +
  'string at the same index rendered in the target language. Preserve line breaks. Never answer in ' +
  'any other language, never explain, never add commentary.'

const userTurn = (langName: string, texts: string[]): string =>
  `Target language: ${langName}\nRender all ${texts.length} strings in ${langName}.\n` +
  JSON.stringify(texts)

// Whether a string carries a letter at all — a bare "231231" is the same in every language, and a
// model returning it unchanged is right rather than lazy.
const HAS_LETTER = /\p{L}/u

// One piece of prose to translate, tagged by the caller so it can find its answer again. The key is
// the caller's to choose (`title`, `description`, a comment id) — this service neither knows nor
// cares what a ticket is made of.
export interface TranslationItem {
  key: string
  text: string
}

// Translates the prose of a ticket into one language, for display only.
//
// Batched on purpose: a ticket with ten comments is one model call, not ten. Cached on the text
// rather than on the ticket, so a comment translated once stays translated, and two tickets that say
// the same thing pay once between them.
@Injectable()
export class TextTranslationService {
  private readonly logger = new Logger(TextTranslationService.name)

  constructor(
    private readonly store: RelayTextTranslationStore,
    private readonly textgen: TextGenerationService,
  ) {}

  async translate(items: TranslationItem[], lang: string): Promise<Record<string, string>> {
    // `Object.hasOwn` before the read: `lang` is caller-supplied, and a plain object literal
    // answers `LANG_NAMES['toString']` (etc.) with the inherited `Object.prototype` member instead
    // of "not found".
    const langName = Object.hasOwn(LANG_NAMES, lang) ? LANG_NAMES[lang] : undefined
    if (!langName) {
      throw new ServiceUnavailableException(`Cannot translate into '${lang}'`)
    }

    // Blank pieces answer themselves. A ticket with no explanation must not cost a model call, and
    // asking a model to translate an empty string invites it to fill the silence.
    const substantive = items.filter((i) => i.text.trim() !== '')
    // A `Map`, not a plain object literal: `item.key` is the CALLER's to choose (see
    // `TranslationItem`'s doc comment above), and `translateDraft` passes it straight through from
    // request-body field names. `out[item.key] = ...` on a plain object does not always create an
    // own property — a key literally named `__proto__` goes through the setter instead and silently
    // reassigns `out`'s prototype rather than being stored.
    const out = new Map<string, string>()
    for (const item of items) {
      if (item.text.trim() === '') out.set(item.key, item.text)
    }
    if (substantive.length === 0) return Object.fromEntries(out)

    const hashes = new Map(substantive.map((i) => [i.key, hash(i.text)]))
    const cached = await this.store.getMany(
      [...new Set(hashes.values())].map((h) => ({ hash: h, lang })),
    )

    const missing = substantive.filter((i) => !cached.has(`${hashes.get(i.key)!}:${lang}`))
    // Two items with identical text ask the model once. Comments quoting each other, or a title that
    // repeats the explanation's first line, are ordinary enough to be worth the dedupe.
    const uniqueMissing = [...new Map(missing.map((i) => [hashes.get(i.key)!, i.text])).entries()]

    if (uniqueMissing.length > 0) {
      if (!this.textgen.available('textgen:relay')) {
        throw new ServiceUnavailableException('Translation is not available (no model configured)')
      }
      const translated = await this.callModel(
        uniqueMissing.map(([, text]) => text),
        lang,
        langName,
      )
      // The model call already succeeded and every answer is in `cached`; a cache write is a
      // best-effort side effect from here on. `Promise.all` would fail the whole response over one
      // transient DB error and still leave the cache partially populated, so the writes are
      // isolated with `allSettled` and a rejection only costs a future model call, not this one —
      // reported, not swallowed, via the warning below.
      const writes = await Promise.allSettled(
        uniqueMissing.map(async ([h], i) => {
          const text = translated[i]
          cached.set(`${h}:${lang}`, text)
          await this.store.put({ hash: h, lang }, text, 'textgen')
        }),
      )
      const failed = writes.filter((w): w is PromiseRejectedResult => w.status === 'rejected')
      if (failed.length > 0) {
        this.logger.warn(
          `${failed.length} of ${uniqueMissing.length} translation cache write(s) failed and were ` +
            `skipped (answer still returned): ` +
            failed.map((w) => errorMessage(w.reason)).join('; '),
        )
      }
    }

    for (const item of substantive) {
      out.set(item.key, cached.get(`${hashes.get(item.key)!}:${lang}`) ?? item.text)
    }
    return Object.fromEntries(out)
  }

  // The model's answer has to line up index for index with what was sent, or the pieces get shuffled
  // between fields — a comment's text landing under the title is worse than no translation at all.
  // Anything that does not line up is refused rather than partially trusted.
  private async callModel(texts: string[], lang: string, langName: string): Promise<string[]> {
    const raw = await this.textgen.generate(SYSTEM, userTurn(langName, texts), {
      purpose: 'textgen:relay',
    })
    // From the first `[` to the last `]`, as `/\[[\s\S]*\]/` matched, found by index rather than by that
    // regex, which is quadratic on an answer with many `[` and no `]`.
    const start = raw.indexOf('[')
    const end = raw.lastIndexOf(']')
    if (start === -1 || end < start) {
      throw new ServiceUnavailableException('Translation failed (the model answered no JSON array)')
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw.slice(start, end + 1))
    } catch {
      throw new ServiceUnavailableException('Translation failed (the model answered invalid JSON)')
    }
    if (
      !Array.isArray(parsed) ||
      parsed.length !== texts.length ||
      !parsed.every((t) => typeof t === 'string')
    ) {
      throw new ServiceUnavailableException(
        'Translation failed (the model answered a different set of pieces)',
      )
    }
    const answers = parsed as string[]

    // A cheap sanity check on the one language where the script gives the answer away: asked for
    // Chinese, a rendering of something that has letters in it must contain Chinese characters. This
    // is not style-checking the model — it is refusing to cache an answer that is provably in the
    // wrong language, which is what happened before and then stayed wrong for good, since a cached
    // entry is never asked about again.
    //
    // German and English cannot be told apart this cheaply, so they are not checked. A guard that
    // only catches some wrong answers is still worth having when the alternative is caching them.
    if (lang === 'zh') {
      const wrong = answers.findIndex((a, i) => HAS_LETTER.test(texts[i]) && !hasChinese(a))
      if (wrong >= 0) {
        throw new ServiceUnavailableException(
          'Translation failed (the model answered in the wrong language)',
        )
      }
    }
    return answers
  }
}

const hash = (text: string): string => sha256Hex(text)
