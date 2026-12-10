import type { TextStreamFn } from './answer/anthropic-answer-generator'
import { SingleFlight } from '../util/single-flight'
import { chunkByHeading } from './chunking'
import { documentBody } from './kb-read'
import type { KbStore } from './kb-store'
import type { PostgresTranslationStore, TargetLang } from './translation-store'

// On-demand AI translation with the Postgres cache in front (spec
// 2026-06-10-kb-ai-translation-cache §3): hash-checked cache hit → return without touching a model;
// miss/stale → single-flight per (doc, lang) with a global concurrency cap, translate heading-chunk
// groups, overwrite the row. Lazy only — nothing here runs at ingest time, and the only thing that
// ever reaches the model is document content (no caller identity, the kb.ask rule).

export class TranslationUnavailableError extends Error {}

export type TranslateFn = (markdown: string, target: TargetLang) => Promise<string>

export interface TranslationResult {
  lang: TargetLang
  body: string
  model: string
  translatedAt: string
  cached: boolean
}

export class TranslationService {
  private readonly flight = new SingleFlight<TranslationResult>()
  private active = 0
  private readonly waiters: (() => void)[] = []

  constructor(
    private readonly kbStore: KbStore,
    private readonly store: PostgresTranslationStore,
    private readonly translate: TranslateFn | null,
    private readonly model: string,
    private readonly maxConcurrent = 2,
  ) {}

  // null = unknown/tombstoned document (the BFF maps that to 404).
  async forDocument(docId: string, lang: TargetLang): Promise<TranslationResult | null> {
    const doc = await this.kbStore.get(docId)
    if (!doc || doc.tombstoned) {
      return null
    }
    const cached = await this.store.get(docId, lang)
    if (cached?.contentHash === doc.contentHash) {
      return {
        lang,
        body: cached.body,
        model: cached.model,
        translatedAt: cached.createdAt,
        cached: true,
      }
    }
    if (!this.translate) {
      throw new TranslationUnavailableError(
        'No translation model configured (ANTHROPIC_API_KEY or claude CLI)',
      )
    }
    const key = `${docId}:${lang}`
    return this.flight.run(key, () => this.run(docId, doc.contentHash, documentBody(doc), lang))
  }

  private async run(
    docId: string,
    contentHash: string,
    markdown: string,
    lang: TargetLang,
  ): Promise<TranslationResult> {
    await this.acquire()
    try {
      const body = await this.translate!(markdown, lang)
      await this.store.upsert({ docId, lang, contentHash, body, model: this.model })
      return {
        lang,
        body,
        model: this.model,
        translatedAt: new Date().toISOString(),
        cached: false,
      }
    } finally {
      this.release()
    }
  }

  // `while`, not `if`. release() decrements `active` and resolves a waiter synchronously, but the
  // woken waiter only increments in a LATER microtask — so any acquire() landing in that gap saw the
  // decremented count, passed the check and incremented too, and both then ran: more than
  // maxConcurrent model calls in flight under a cap that reported itself held. Re-checking after the
  // wake-up re-enqueues the loser instead, and it cannot be stranded there: the request that took
  // the slot releases it, and release() always wakes the head of the queue.
  private async acquire(): Promise<void> {
    while (this.active >= this.maxConcurrent) {
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    }
    this.active++
  }

  private release(): void {
    this.active--
    this.waiters.shift()?.()
  }
}

// Group heading-chunks into ≤ maxChars parts so a long document never exceeds one model call's
// comfortable input. A single oversized section travels alone (max_tokens still bounds the output).
export function splitForTranslation(markdown: string, maxChars: number): string[] {
  const sections = chunkByHeading(markdown).map((c) => c.content)
  if (!sections.length) {
    return [markdown]
  }
  const parts: string[] = []
  let current = ''
  for (const section of sections) {
    if (current && current.length + section.length + 2 > maxChars) {
      parts.push(current)
      current = section
    } else {
      current = current ? `${current}\n\n${section}` : section
    }
  }
  if (current) {
    parts.push(current)
  }
  return parts
}

const MAX_PART_CHARS = 12_000

function systemPrompt(target: TargetLang): string {
  const language = target === 'de' ? 'German' : 'Simplified Chinese'
  return [
    `You translate technical Markdown documentation into ${language}.`,
    'Preserve the Markdown structure exactly: headings, lists, tables, links.',
    'Do NOT translate code blocks, inline code, identifiers, file paths or URLs.',
    'Output ONLY the translated Markdown — no preamble, no commentary.',
  ].join(' ')
}

// Production TranslateFn over the `kb-translation` route of the gateway. Collects the token
// stream into a string per part and rejoins parts in document order.
export function createModelTranslator(stream: TextStreamFn): TranslateFn {
  return async (markdown, target) => {
    const parts = splitForTranslation(markdown, MAX_PART_CHARS)
    const out: string[] = []
    for (const part of parts) {
      let text = ''
      for await (const token of stream({ system: systemPrompt(target), userText: part })) {
        text += token
      }
      out.push(text.trim())
    }
    return out.join('\n\n')
  }
}
