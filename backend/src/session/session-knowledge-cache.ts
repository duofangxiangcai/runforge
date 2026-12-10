import { Injectable } from '@nestjs/common'
import type { KnowledgeCachePort } from '../core/kb/write/write-shapes'
import { IntentService } from './intent.service'
import { SessionResolutionService } from './session-resolution.service'
import { SessionTelemetry } from './session-telemetry'

// The principal a wiki event acts as: no human is present, and the audit row must not name one.
// The same identity the event receiver uses (`WIKI_EVENT_ACTOR`).
export const CACHE_ACTOR = 'kb-wiki-event-bot'

// The two caches `UC-KNOW-22` has a wiki event invalidate, bound to the places that actually hold
// them: the per-session resolution (the injected L1 and L2 text) and the per-session record of which
// guidelines were served. It replaces `NoKnowledgeCacheYet`, which pretended no cache existed.
@Injectable()
export class SessionKnowledgeCache implements KnowledgeCachePort {
  constructor(
    private readonly resolution: SessionResolutionService,
    private readonly intent: IntentService,
    private readonly telemetry: SessionTelemetry,
  ) {}

  // The page is unused on purpose: the injection cache is dropped per wiki, because a newly created
  // memory page changes what a session that resolved "absent" should hold.
  async invalidateInjection(wiki: string, _page: string): Promise<void> {
    this.resolution.invalidate(wiki)
  }

  async invalidateGuidelines(wiki: string, page: string): Promise<void> {
    // A guideline served to a session and then changed is `UC-KNOW-25`'s "served and then
    // corrected": the record is written where both facts are in hand, one per session that held it.
    for (const sessionId of this.intent.invalidate(wiki, page)) {
      this.telemetry.record('session.guideline.corrected', CACHE_ACTOR, sessionId, {
        page: `${wiki}/${page}`,
      })
    }
  }
}
