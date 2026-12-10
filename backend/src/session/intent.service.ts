import { Inject, Injectable } from '@nestjs/common'
import { KB_STORE } from '../core/kb/kb.module'
import type { KbStore } from '../core/kb/kb-store'
import type { KbVisibilityService } from '../core/kb/kb-visibility.service'
import { DEFAULT_LAYER_RULES, type LayerRule } from '../core/kb/write/layer'
import { DEFAULT_GUIDELINE_ROUTES, routeGuidelines, type GuidelineRoute } from './guideline-routing'
import { VOCABULARY, parseIntent } from './intent-vocabulary'
import type { ToolClass } from './session-rules'
import { readWikiPage, type WikiPage } from './wiki-page'

// The intent call. A session says what kind of work it is doing and gets the guidelines that govern
// that kind of work, in that project (`UC-KNOW-32`).

export interface IntentAnswer {
  toolClass: ToolClass
  guidelines: readonly WikiPage[]
  /**
   * True when this session already holds exactly these guidelines at exactly these revisions.
   *
   * `UC-KNOW-18`: "Given a repeated intent call with the same intent, project and guideline
   * revision / Then the answer states that nothing changed since the last call / And the guidelines
   * do not enter the context a second time." So the answer is the STATEMENT, and `guidelines` is
   * then empty — an answer that repeated them would spend the context the flag exists to save.
   */
  unchanged: boolean
  /**
   * True when a routed page could not be READ, as against not being there.
   *
   * `resolve` refuses to serve one memory layer without the other; this call has no such rule,
   * because a project owes no guideline override and a general guideline nobody has written is the
   * ordinary state of every wiki today. So a partial failure would otherwise hand the session a
   * subset as "the guidelines that govern this kind of work" with nothing saying a page is missing
   * for a reason other than not existing.
   */
  degraded: boolean
}

/** An intent outside the vocabulary. Carries the vocabulary, because the refusal has to hand it back. */
export class UnknownIntentError extends Error {
  readonly vocabulary = VOCABULARY

  constructor(readonly attempted: unknown) {
    super('unknown-intent')
  }
}

interface Served {
  /** Kept beside the key, because `invalidate` answers in session ids and the key is not one. */
  sessionId: string
  intent: string
  project: string
  /** `wiki/page@revision` for each page served, in order. */
  revisions: readonly string[]
}

// Bounded for the same reason the resolution cache is: a server that never forgot a session would
// grow for as long as it ran. A session evicted early is told its guidelines changed when they did
// not, which costs one repeat of the pages and never a wrong answer.
const REMEMBERED_SESSIONS = 500

/**
 * What a remembered answer is an answer TO: the caller as well as the session id.
 *
 * The same scheme as the resolution cache's `rememberKey` (`session-resolution.service.ts`), and for
 * the same reason. A session id is not a secret: it is recorded in telemetry and survives a
 * compaction and a resume. Keyed on it alone, a second caller naming the same id was told "nothing
 * changed since the last call" and handed an empty guideline list for pages it was never served. The
 * username comes first and comes from authentication, never from the tool input; it holds no
 * `\u0000`, so no session id can make one caller's key spell another caller's.
 *
 * The project is deliberately NOT part of the key, unlike the origin URL in `rememberKey`: it is
 * compared against the remembered entry instead, so a session that moves to another project and
 * back is served again, as `UC-KNOW-18`'s "since the last call" requires, and a session still takes
 * one slot of the bound however many projects it visits.
 */
function servedKey(sessionId: string, username: string): string {
  return `${username}\u0000${sessionId}`
}

@Injectable()
export class IntentService {
  private readonly served = new Map<string, Served>()

  // **Built by a `useFactory` in `session.module.ts`, never listed in `providers` directly.**
  // The defaulted parameters below are ordinary values rather than injectable tokens, so Nest
  // asked to construct this class itself would try to resolve `Array` and fail at boot.
  constructor(
    @Inject(KB_STORE) private readonly store: KbStore,
    private readonly visibility: KbVisibilityService,
    private readonly routes: readonly GuidelineRoute[] = DEFAULT_GUIDELINE_ROUTES,
    private readonly rules: readonly LayerRule[] = DEFAULT_LAYER_RULES,
  ) {}

  /**
   * Declare an intent. Throws `UnknownIntentError` for anything the vocabulary does not contain.
   *
   * A page a route names and the index does not hold is simply absent: a project owes no override,
   * and a general guideline nobody has written yet is the state of every wiki today. The answer
   * carries what exists rather than failing over what does not.
   */
  async declare(
    sessionId: string,
    rawIntent: unknown,
    project: string,
    username: string,
  ): Promise<IntentAnswer> {
    const parsed = parseIntent(rawIntent)
    if (parsed === null) throw new UnknownIntentError(rawIntent)

    const wanted = routeGuidelines(parsed.intent, project, this.routes)
    const reads = await Promise.all(
      wanted.map((ref) =>
        readWikiPage(this.store, this.visibility, username, this.rules, ref.wiki, ref.page),
      ),
    )
    const guidelines = reads.flatMap((read) => (read.outcome === 'found' ? [read.page] : []))
    const degraded = reads.some((read) => read.outcome === 'unreadable')
    const revisions = guidelines.map((page) => `${page.wiki}/${page.page}@${page.revision}`)

    const key = servedKey(sessionId, username)
    const before = this.served.get(key)
    const unchanged =
      // An empty set is never "unchanged". `[]` equals `[]`, so without this the SECOND call of
      // every session answers "nothing changed since the last call" while the session has never
      // been served a guideline — which is today's state on every deployment, since nothing
      // ingests a wiki yet, and the telemetry would inherit the same ambiguity.
      revisions.length > 0 &&
      !degraded &&
      before?.intent === parsed.intent &&
      before.project === project &&
      before.revisions.length === revisions.length &&
      before.revisions.every((revision, index) => revision === revisions[index])

    // A degraded answer is not remembered: what it served is a subset of what the routes name, and
    // remembering it would make the next call — once the store answers again — compare against the
    // subset and report the missing pages as a change the session caused.
    if (!degraded) this.remember(key, { sessionId, intent: parsed.intent, project, revisions })

    return {
      toolClass: parsed.toolClass,
      guidelines: unchanged ? [] : guidelines,
      unchanged,
      degraded,
    }
  }

  /**
   * Forget what was served from `wiki/page`, and say which sessions had it.
   *
   * Forgotten so the next call serves the page again in full: "unchanged since the last call" is a
   * statement about text the session holds, and a page that was just corrected is no longer that
   * text. The caller turns the returned ids into the served-then-corrected record (`UC-KNOW-25`).
   * Each id is named once, even when more than one caller held an entry under it.
   */
  invalidate(wiki: string, page: string): string[] {
    const prefix = `${wiki}/${page}@`
    const hit = new Set<string>()
    for (const [key, served] of [...this.served]) {
      if (served.revisions.some((revision) => revision.startsWith(prefix))) {
        this.served.delete(key)
        hit.add(served.sessionId)
      }
    }
    return [...hit]
  }

  private remember(key: string, served: Served): void {
    this.served.delete(key) // re-insert, so the eviction order is least-recently-served
    this.served.set(key, served)
    if (this.served.size > REMEMBERED_SESSIONS) {
      const oldest = this.served.keys().next()
      if (!oldest.done) this.served.delete(oldest.value)
    }
  }
}
