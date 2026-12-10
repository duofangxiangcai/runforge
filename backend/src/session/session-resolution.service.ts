import { Inject, Injectable } from '@nestjs/common'
import { KB_STORE } from '../core/kb/kb.module'
import type { KbStore } from '../core/kb/kb-store'
import type { KbVisibilityService } from '../core/kb/kb-visibility.service'
import { DEFAULT_LAYER_RULES, GENERAL_WIKI, type LayerRule } from '../core/kb/write/layer'
import { wikiDocumentPrefix } from '../core/kb/write/write-corpus'
import { wikiOfOriginUrl } from './origin-url'
import { readWikiPage } from './wiki-page'

// One project resolution per session, shared by both session-start hooks (`UC-KNOW-13`).
//
// The corpus is strict about a shape that is easy to get wrong: the hooks run in parallel and in no
// guaranteed order, neither may depend on the other's output, and "a project memory layer never
// arrives without the global one". Two hooks fetching their own page satisfy none of that, because
// one fetch failing while the other succeeds leaves a session holding the project layer alone and
// no client-side check closes that without one hook reading what the other wrote.
//
// So this answers with the CONTENT of both pages in one response, and the answer is computed once
// per session id and caller: "one resolution" is a property of this service rather than a race the
// client has to win.

export type MemoryLayer = 'L1' | 'L2'

export interface ResolvedPage {
  layer: MemoryLayer
  wiki: string
  page: string
  /**
   * The document's existing `contentHash`, not a revision of the source page and not a second hash
   * computed here. `KbDocument` already carries one as its skip-unchanged key for ingestion, so a
   * second hash over the same bytes would be a second statement of one fact. The neighbouring
   * candidates do not work: `CorpusPage` carries nothing, and `ingestedAt` moves whenever the index
   * is rewritten whether or not the page changed, which would report a change that did not happen.
   */
  revision: string
  content: string
}

export interface SessionResolution {
  project: string | null
  documented: boolean
  pages: ResolvedPage[]
  /**
   * True when a page could not be READ, as against not being there.
   *
   * The two are different facts and the hook needs both: a project with no memory page is the
   * ordinary state of every wiki today, and a knowledge base that cannot be asked is an outage. A
   * session told the first when the second is true goes on believing its project is undocumented
   * for as long as the outage lasts.
   */
  degraded: boolean
}

export interface RevisionAnswer {
  project: string | null
  /** False when the origin URL names no project: there is nothing to compare, and nothing is guessed. */
  resolved: boolean
  /** True when a page could not be READ, as against not being there (same meaning as `SessionResolution`). */
  degraded: boolean
  /** `wiki/page` to the document's `contentHash`, for the memory pages that exist. No text. */
  revisions: Record<string, string>
}

const UNDOCUMENTED: SessionResolution = {
  project: null,
  documented: false,
  pages: [],
  degraded: false,
}

// How many resolutions to remember. A resolution is a page pair and is therefore not small, and a
// server that never forgot one would grow for as long as it ran. The oldest entry goes first: a
// session evicted early pays one extra lookup on its next hook, which is the cheap direction.
const REMEMBERED_SESSIONS = 500

/**
 * Which page name a layer's rule names, rather than a second spelling of `memory.md`.
 *
 * The rule table is the one place that says where a memory page lives, and it is configurable
 * (`KB_WRITE_LAYER_RULES`). Writing the name again here would mean a deployment that renamed the
 * page kept resolving the old one, and nothing would say so — the lookup would simply miss and the
 * session would report an undocumented project.
 */
function memoryPageOf(
  rules: readonly LayerRule[],
  layer: MemoryLayer,
  wiki: string,
): string | null {
  // Scoped to the wiki being read, not merely to the layer. The table is configurable
  // (`KB_WRITE_LAYER_RULES`), and a deployment carrying a rule for one wiki and a different one for
  // the rest would otherwise have the first rule of that layer answer for every wiki — which fails
  // as a lookup that misses and is reported as "this project is undocumented", the exact silent
  // failure reading the table is meant to prevent. A rule for this wiki wins; a wildcard rule
  // answers when none names it.
  const named = rules.find((rule) => rule.layer === layer && rule.wiki === wiki)
  const wildcard = rules.find((rule) => rule.layer === layer && rule.wiki === '*')
  const rule = named ?? wildcard
  // `pathPrefix` is a PREFIX in the layer table's own vocabulary, and a memory layer is one page
  // (`docs/knowledge-layers.md`). A value carrying a trailing slash or a leading `./` describes a
  // directory rather than the page, and would build an id no document has.
  const page = rule?.pathPrefix?.replace(/^\.?\//, '').replace(/\/$/, '')
  return page || null
}

/**
 * What a remembered resolution is an answer TO: the whole input, not the session id alone.
 *
 * The content of a resolution depends on all three: `originUrl` decides which project's pages are
 * read, and `username` decides which of them `visibility.isVisible` lets through. Keyed on the
 * session id alone, an entry computed for one caller was handed to the next caller that named the
 * same id, with the visibility check never asked a second time, and a session id is not a secret:
 * it is recorded in telemetry and survives a compaction and a resume. The two hooks of one real
 * session carry the same origin URL and the same caller, so they still share one entry.
 *
 * The username comes first and comes from authentication, never from the request body. A username
 * holds no `\u0000`, so the first separator ends it and no choice of origin URL or session id can
 * make one caller's key spell another caller's. The body fields may contain `\u0000`; at worst that
 * makes two of ONE caller's own questions share an entry.
 */
function rememberKey(sessionId: string, originUrl: string, username: string): string {
  return `${username}\u0000${originUrl}\u0000${sessionId}`
}

@Injectable()
export class SessionResolutionService {
  // `settled` is the answer once it is in, so an invalidation or a revision check can read it without
  // awaiting a computation that may be stuck on a store call.
  private readonly remembered = new Map<
    string,
    { computing: Promise<SessionResolution>; settled?: SessionResolution }
  >()

  // **Built by a `useFactory` in `session.module.ts`, never listed in `providers` directly.**
  // The defaulted parameters below are ordinary values rather than injectable tokens, so Nest
  // asked to construct this class itself would try to resolve `Array` and fail at boot.
  constructor(
    @Inject(KB_STORE) private readonly store: KbStore,
    private readonly visibility: KbVisibilityService,
    private readonly rules: readonly LayerRule[] = DEFAULT_LAYER_RULES,
    private readonly generalWiki: string = GENERAL_WIKI,
  ) {}

  /**
   * The resolution for one session. Both hooks call this; the second gets the first one's answer.
   *
   * The PROMISE is remembered rather than its value, so two hooks arriving at the same time share
   * one computation instead of racing to make two. That is what makes "one resolution per session"
   * true even under the parallel start the corpus describes. Entries are per `rememberKey`, so a
   * remembered answer is only ever handed to the caller it was visibility-filtered for.
   */
  resolve(sessionId: string, originUrl: string, username: string): Promise<SessionResolution> {
    const key = rememberKey(sessionId, originUrl, username)
    const remembered = this.remembered.get(key)
    if (remembered) return remembered.computing

    // A resolution is remembered only when it is one worth reusing. A DEGRADED answer is not: the
    // store was unreachable when it was computed, and `session_id` survives a compaction and a
    // resume, so caching the outage would answer every later firing of session start with it long
    // after the knowledge base came back. A REJECTED promise is not either, and it is the sharper
    // case — cached, it makes one malformed document a permanent failure for that session.
    //
    // Each drop checks that the map still holds THIS entry: an invalidation may already have
    // replaced it, and deleting by key alone would then delete the newer one.
    const entry: { computing: Promise<SessionResolution>; settled?: SessionResolution } = {
      computing: Promise.resolve(UNDOCUMENTED),
    }
    const forget = () => {
      if (this.remembered.get(key) === entry) this.remembered.delete(key)
    }
    entry.computing = this.compute(originUrl, username)
      .then((resolution) => {
        if (resolution.degraded) forget()
        else entry.settled = resolution
        return resolution
      })
      .catch((error) => {
        forget()
        throw error
      })
    this.remembered.set(key, entry)
    if (this.remembered.size > REMEMBERED_SESSIONS) {
      const oldest = this.remembered.keys().next()
      if (!oldest.done) this.remembered.delete(oldest.value)
    }
    return entry.computing
  }

  /**
   * The current revision of each memory page, read from the store NOW.
   *
   * Never from the remembered resolution: the whole point is to learn what that copy has missed, so
   * answering from it would answer "unchanged" for exactly the case this exists for. The page is
   * read and its text discarded here, on the server, so the hook's per-prompt request carries a hash
   * rather than the page (`UC-KNOW-16`).
   */
  async revisions(sessionId: string, originUrl: string, username: string): Promise<RevisionAnswer> {
    const project = wikiOfOriginUrl(originUrl)
    if (project === null) return { project: null, resolved: false, degraded: false, revisions: {} }

    const [global, own] = await Promise.all([
      this.page(this.generalWiki, 'L1', username),
      this.page(project, 'L2', username),
    ])
    const revisions: Record<string, string> = {}
    for (const read of [global, own]) {
      if (read.outcome === 'found') {
        revisions[`${read.page.wiki}/${read.page.page}`] = read.page.revision
      }
    }
    const degraded = global.outcome === 'unreadable' || own.outcome === 'unreadable'
    // A drop-and-miss cache has one window: a session that resolves between a wiki event and the end
    // of the re-index remembers the old text, and nothing invalidates it again. This request is the
    // first thing to see it, so it forgets what the session holds when that no longer matches the
    // store. Only on a clean read: an outage must not wipe a good copy. Only the CALLER's entry: the
    // revisions above were read under the caller's visibility, so they say nothing about an entry
    // filtered for somebody else.
    if (!degraded) this.forgetIfMoved(rememberKey(sessionId, originUrl, username), revisions)
    return { project, resolved: true, degraded, revisions }
  }

  private forgetIfMoved(key: string, current: Record<string, string>): void {
    const held = this.remembered.get(key)?.settled
    if (!held) return
    const moved =
      held.pages.length !== Object.keys(current).length ||
      held.pages.some((page) => current[`${page.wiki}/${page.page}`] !== page.revision)
    if (moved) this.remembered.delete(key)
  }

  /**
   * Drop every remembered resolution that could hold a page of `wiki`: the sessions of that project,
   * and every session when it is the general wiki (all of them carry L1). Returns how many went.
   *
   * Dropped rather than refreshed: a wiki event fires when the re-index is TRIGGERED, not when it
   * finishes (`knowledge-cache.port.ts`), so a refresh here would read the pre-write index and
   * re-store the old text. The next `resolve` misses and reads the store.
   *
   * Synchronous on purpose. The event handler waits for this before it writes its own findings, so
   * a computation stuck on a store call must not hold it up: an entry still being computed has no
   * known project and is dropped, and its callers keep the promise they already hold.
   */
  invalidate(wiki: string): number {
    let dropped = 0
    // Every caller's entry for a session is its own key, so each is judged and dropped on its own.
    for (const [key, entry] of [...this.remembered]) {
      const known = entry.settled
      if (known === undefined || known.project === wiki || wiki === this.generalWiki) {
        this.remembered.delete(key)
        dropped += 1
      }
    }
    return dropped
  }

  private async compute(originUrl: string, username: string): Promise<SessionResolution> {
    const project = wikiOfOriginUrl(originUrl)
    if (project === null) return UNDOCUMENTED

    const [global, own] = await Promise.all([
      this.page(this.generalWiki, 'L1', username),
      this.page(project, 'L2', username),
    ])

    // Both found. A session holding the project layer without the global one is the state
    // `UC-KNOW-13` names as one that must not happen, and the only place it can be prevented is
    // here, where both lookups are in hand at once.
    if (global.outcome === 'found' && own.outcome === 'found') {
      return { project, documented: true, pages: [global.page, own.page], degraded: false }
    }

    // L2 is OPTIONAL (the plan's layer table), and "documented" is a property of the project, not
    // of its memory page. A project whose wiki the knowledge base holds is documented without one,
    // and it gets the global layer alone. Answering "undocumented" here withheld L1 from every
    // documented project that had not written a memory page yet. The rule above is untouched: the
    // project layer still never arrives without the global one.
    if (global.outcome === 'found' && own.outcome === 'absent') {
      const held = await this.wikiHeld(project, username)
      if (held === 'held') {
        return { project, documented: true, pages: [global.page], degraded: false }
      }
      if (held === 'unreadable') {
        return { project, documented: false, pages: [], degraded: true }
      }
    }

    // One unreadable page degrades the whole answer, even when the other was merely absent: the
    // honest thing to report is the worse of the two, because a session told "undocumented" stops
    // asking and a session told "degraded" does not.
    const degraded = global.outcome === 'unreadable' || own.outcome === 'unreadable'
    return { project, documented: false, pages: [], degraded }
  }

  /**
   * Whether the knowledge base holds any live page of the project's wiki that the caller may see,
   * which is what makes the project documented when it has no memory page. The ingested wiki IS
   * the registration: there is no second list of documented projects to keep in step with it.
   *
   * Asked only on the path that needs it, as the store's bounded existence lookup under the
   * caller's visibility filter. A store that cannot answer is `unreadable` and degrades the session,
   * for the reason `readWikiPage` gives: a session told "undocumented" during an outage stops asking.
   */
  private async wikiHeld(
    wiki: string,
    username: string,
  ): Promise<'held' | 'absent' | 'unreadable'> {
    try {
      const held = await this.store.hasLiveDocumentWithIdPrefix(wikiDocumentPrefix(wiki), {
        governedSources: this.visibility.governedSources(),
        visibleDocIds: this.visibility.visibleDocIdsFor(username),
      })
      return held ? 'held' : 'absent'
    } catch {
      return 'unreadable'
    }
  }

  private async page(
    wiki: string,
    layer: MemoryLayer,
    username: string,
  ): Promise<{ outcome: 'found'; page: ResolvedPage } | { outcome: 'absent' | 'unreadable' }> {
    const page = memoryPageOf(this.rules, layer, wiki)
    // No rule names a page for this layer, which is a configuration that describes no memory page
    // at all rather than a store that could not answer.
    if (page === null) return { outcome: 'absent' }

    const read = await readWikiPage(this.store, this.visibility, username, this.rules, wiki, page)
    return read.outcome === 'found'
      ? { outcome: 'found', page: { layer, ...read.page } }
      : { outcome: read.outcome }
  }
}
