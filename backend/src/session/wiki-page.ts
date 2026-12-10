import { Logger } from '@nestjs/common'
import type { KbVisibilityService } from '../core/kb/kb-visibility.service'
import type { KbStore } from '../core/kb/kb-store'
import { corpusPageOfDocument } from '../core/kb/write/event-checks'
import { layerOf, type LayerRule } from '../core/kb/write/layer'
import { wikiDocumentId } from '../core/kb/write/write-corpus'

import { errorMessage } from '../core/util/error-message'
// Reading one wiki page out of the index, shared by the two things in this package that need one:
// the resolution reads the memory pages, the intent call reads the guideline pages. One function,
// because a page read two ways is two answers to "what does this page say" and the revisions would
// disagree first.

export interface WikiPage {
  wiki: string
  page: string
  /**
   * The document's existing `contentHash`, read and not recomputed. A second hash over the same
   * bytes would be a second statement of one fact, and `ingestedAt` — the nearest alternative —
   * moves whenever the index is rewritten whether or not the page changed.
   */
  revision: string
  content: string
}

const LOG = new Logger('WikiPage')

/**
 * What a read of one page answers.
 *
 * **`absent` and `unreadable` are different facts and the caller needs both.** A page nobody has
 * written is the ordinary state of every wiki today; a store that could not be asked is an outage.
 * Collapsing them tells a developer their project has no memory page when the truth is that the
 * knowledge base is down — and the design record's failure table draws exactly that line, between
 * "the status line states the degradation" and "the status line says the project is undocumented".
 */
export type WikiPageRead =
  | { outcome: 'found'; page: WikiPage }
  | { outcome: 'absent' }
  | { outcome: 'unreadable' }

/**
 * One page, the news that it is not there, or the news that the store could not answer.
 *
 * It never throws: an exception here would turn a degraded session into a failed request. The
 * rebuild is inside the guard along with the lookup, because a malformed document throws there
 * rather than at the store — and a throw that escaped would be cached by the caller as a permanent
 * answer for that session.
 */
export async function readWikiPage(
  store: KbStore,
  visibility: KbVisibilityService,
  username: string,
  rules: readonly LayerRule[],
  wiki: string,
  page: string,
): Promise<WikiPageRead> {
  try {
    const document = await store.get(wikiDocumentId(wiki, page))
    if (!document || document.tombstoned) return { outcome: 'absent' }

    // Every other read path in this backend narrows by visibility (`kb-read.service.ts`), and this
    // one reads the store directly because it needs the document's `contentHash`. Applying the same
    // check here is what stops it becoming the single place that silently does not, on the day
    // governed sources are switched on. A page the caller may not see reads as ABSENT rather than as
    // refused: a refusal would tell them it exists.
    if (!visibility.isVisible(username, document)) return { outcome: 'absent' }

    const rebuilt = corpusPageOfDocument(document, {
      wiki,
      page,
      layer: layerOf(wiki, page, rules),
    })
    return {
      outcome: 'found',
      page: { wiki, page, revision: document.contentHash, content: rebuilt.content },
    }
  } catch (error) {
    // Never rethrown (a throw would turn a degraded session into a failed request), never discarded
    // either: `unreadable` has unrelated causes (store outage, unparseable document, a defect here)
    // and the log is the only place they stay distinguishable.
    LOG.warn(`wiki page ${wiki}/${page} is unreadable: ` + errorMessage(error))
    return { outcome: 'unreadable' }
  }
}
