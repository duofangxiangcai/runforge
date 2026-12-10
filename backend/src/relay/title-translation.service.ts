import { Injectable, Logger } from '@nestjs/common'
import { sameTitle } from '../core/kb/kb-shape'
import { errorMessage } from '../core/util/error-message'
import { SingleFlight } from '../core/util/single-flight'
import { TextGenerationService } from '../core/textgen/textgen.service'
import { RelayTitleTranslationStore, type TrilingualTitle } from './relay-title-translation.store'
import { sha256Hex } from '../core/util/sha256'

// How many background model calls the list path may have running at once. Low on purpose: these
// warm a display cache, and they share the model with requests a person is waiting on.
const WARM_CONCURRENCY = 2

// How long a subject whose background translation failed (the model threw, or answered something
// that is not the JSON asked for) stays out of the queue. Such a subject is never cached, so without
// this every list load queued it again and paid another model call for the same failure.
// In memory, per process: a restart forgetting it costs one more attempt, nothing else.
const FAILURE_COOLDOWN_MS = 30 * 60_000

const hashOf = (subject: string): string => sha256Hex(subject)

const SYSTEM =
  'You translate a single short collaboration-ticket title into German, English and Chinese. ' +
  'Reply with ONLY a compact JSON object {"de":"...","en":"...","zh":"..."} and nothing else.'

// Display-only AI trilingual titles (DESIGN 2026-06-10-2A §2.3). Cache-first; model on miss; original
// text as fallback when the model is unavailable or returns non-JSON. Single-flight per subject so a
// list of N tickets with the same title triggers one call. NEVER writes to ERPNext.
@Injectable()
export class TitleTranslationService {
  private readonly logger = new Logger(TitleTranslationService.name)
  private readonly flight = new SingleFlight<TrilingualTitle>()
  // Subjects waiting for (or in) a background translation, keyed by hash, so two list reads of the
  // same page queue each title once.
  private readonly queued = new Map<string, string>()
  private readonly waiting: string[] = []
  private workers = 0
  // Hash -> when its last translation failed. Cleared by a success.
  private readonly failedAt = new Map<string, number>()
  private warnedUnavailable = false

  constructor(
    private readonly store: RelayTitleTranslationStore,
    private readonly textgen: TextGenerationService,
  ) {}

  async translate(subject: string): Promise<TrilingualTitle> {
    const hash = hashOf(subject)
    const cached = await this.store.get(hash)
    if (cached) return cached

    return this.flight.run(hash, () => this.run(subject, hash))
  }

  // The list path: what the cache already holds for these subjects, in one query, and never a model
  // call on the caller's clock. A miss is absent from the answer (the caller shows the subject) and is
  // queued for a bounded background translation, so a later read finds it.
  //
  // This exists because the list used to await `translate` for every row. A cold cache made each
  // uncached title one model call, four at a time, and a page of new tickets took about a minute to
  // appear — for a rendering the list shows only as a secondary language.
  async cached(subjects: string[]): Promise<Map<string, TrilingualTitle>> {
    const bySubject = new Map(subjects.map((s) => [s, hashOf(s)]))
    const hits = await this.store.getMany([...new Set(bySubject.values())])
    const out = new Map<string, TrilingualTitle>()
    for (const [subject, hash] of bySubject) {
      const hit = hits.get(hash)
      if (hit) out.set(subject, hit)
      else this.enqueue(subject, hash)
    }
    return out
  }

  private enqueue(subject: string, hash: string): void {
    if (!subject || this.queued.has(hash)) return
    if (!this.available()) return
    const failed = this.failedAt.get(hash)
    if (failed !== undefined && Date.now() - failed < FAILURE_COOLDOWN_MS) return
    this.queued.set(hash, subject)
    this.waiting.push(hash)
    while (this.workers < WARM_CONCURRENCY && this.waiting.length > 0) {
      this.workers++
      void this.drain()
    }
  }

  // No route for `textgen:relay` is configuration, not a fault: titles then show the original text in
  // all three languages. Say so once per process instead of leaving it to look like a translation bug
  // (live 2026-11-16, finding m5).
  private available(): boolean {
    if (this.textgen.available('textgen:relay')) return true
    if (!this.warnedUnavailable) {
      this.warnedUnavailable = true
      this.logger.warn(
        'No model route for purpose "textgen:relay": ticket titles are shown untranslated (original text in de, en and zh)',
      )
    }
    return false
  }

  private async drain(): Promise<void> {
    try {
      for (let hash = this.waiting.shift(); hash; hash = this.waiting.shift()) {
        const subject = this.queued.get(hash) ?? ''
        try {
          await this.flight.run(hash, () => this.run(subject, hash))
        } catch (err) {
          this.logger.warn(`Background title translation failed: ${errorMessage(err)}`)
        } finally {
          this.queued.delete(hash)
        }
      }
    } finally {
      this.workers--
    }
  }

  private async run(subject: string, hash: string): Promise<TrilingualTitle> {
    const fallback: TrilingualTitle = sameTitle(subject)
    if (!this.available()) return fallback
    let raw: string
    try {
      raw = await this.textgen.generate(SYSTEM, subject, { purpose: 'textgen:relay' })
    } catch {
      this.failedAt.set(hash, Date.now())
      return fallback
    }
    const parsed = this.parse(raw, subject)
    if (!parsed) {
      this.failedAt.set(hash, Date.now())
      return fallback
    }
    this.failedAt.delete(hash)
    await this.store.put(hash, parsed, 'textgen')
    return parsed
  }

  private parse(raw: string, subject: string): TrilingualTitle | null {
    const json = outermostBraces(raw)
    if (json === null) return null
    try {
      const obj = JSON.parse(json) as Partial<TrilingualTitle>
      return {
        de: typeof obj.de === 'string' ? obj.de : subject,
        en: typeof obj.en === 'string' ? obj.en : subject,
        zh: typeof obj.zh === 'string' ? obj.zh : subject,
      }
    } catch {
      return null
    }
  }
}

/** First `{` through last `}` (what `/\{[\s\S]*\}/` matched), without regex backtracking. */
function outermostBraces(raw: string): string | null {
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  return start >= 0 && end > start ? raw.slice(start, end + 1) : null
}
