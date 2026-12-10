import { Injectable, Logger } from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import {
  DECLARED_ACTION,
  OBSERVATION_ACTION,
  REFUSED_ACTION,
  intentDistribution,
  toolMix,
  type IntentDistribution,
  type ToolMixReport,
} from './intent-distribution'
import type { ToolClass } from './session-rules'

// What no gate prevents (`UC-KNOW-25`). Some failures survive every gate, and the answer to those
// is a record rather than a refusal: an intent call that served a guideline later corrected, a
// vocabulary being gamed instead of used, a layer that never arrived.
//
// **Written twice, and the two are not redundant.** The audit entry can be READ BACK — `UC-KNOW-25`
// requires the record to feed the eval flow and to report the distribution of declared intents, and
// a log line that has left the process feeds nothing. The structured line is what
// `observability.md` asks of a service: one JSON object per event, carrying a correlation id. Two
// readers, two writes.
//
// **It is JSON inside a line, not a line of JSON.** Nest's default `ConsoleLogger` wraps every
// message in `[Nest] <pid> - <date> LOG [Context] …`, so a collector parsing whole lines gets text
// with an object in it. The event is still machine-readable once that prefix is stripped, and
// stripping it is a collector's job rather than a reason to bypass the application's logger — but
// `observability.md`'s "structured JSON to stdout" is only half true here until this deployment
// configures a JSON logger, and saying so is cheaper than a reader discovering it.
//
// **What a hook sees reaches this module as an observation.** Most of what `UC-KNOW-25` asks for is
// observed by a HOOK and not by this server: an injection the hook skipped or found truncated, a
// layer that never arrived, and the tool mix of a declared intent (`UC-KNOW-19`). The hooks post them
// to `POST /api/harness/session/observations` (`session.controller.ts`), and they are recorded here
// as `session.observation` rows.

export type SessionEvent =
  | 'session.resolve'
  | 'session.intent.declared'
  | 'session.intent.unchanged'
  | 'session.intent.refused'
  | 'session.observation'
  | 'session.guideline.corrected'

// What a hook reports about its own session start. `truncated` stays apart from `skipped` because it
// is a self-check, not a statistic: this design never truncates, so a truncated event means the
// platform's offload threshold moved below the budget (2026-09-14 record, `UC-KNOW-14`). The hook
// can observe the first three; `truncated` is accepted for a hook that measures it.
//
// `tool.mix` is the prompt hook's report of the period that ends when it clears the intent: how many
// completed tool calls of each class the session made under that intent (`UC-KNOW-19`, "the
// telemetry records the tool mix for the declared intent"). A change inside one class trips no gate,
// so this count is the only record of it.
export const OBSERVATION_EVENTS = [
  'injection.skipped',
  'injection.truncated',
  'layer.absent',
  'wiki.outage',
  'tool.mix',
] as const
export type ObservationEvent = (typeof OBSERVATION_EVENTS)[number]

export interface SessionEventDetail {
  intent?: string
  project?: string
  toolClass?: string
  /** How many guideline pages the call served. Zero is the interesting value. */
  guidelines?: number
  /** Why a refusal refused, for the one event that has a reason. */
  reason?: string
  /**
   * `resolve`: whether the project was documented (L1 alone, or L1 and L2, served), and whether a
   * page could not be read.
   */
  documented?: boolean
  degraded?: boolean
  pages?: number
  /** `session.observation`: which of `OBSERVATION_EVENTS` the hook reported. */
  observation?: ObservationEvent
  layer?: string
  /** `session.guideline.corrected`: `wiki/page` of the guideline that was served, then changed. */
  page?: string
  /** Free text from the hook, cut to 200 characters by the route. */
  note?: string
  /** `tool.mix`: completed tool calls per class under `intent`. */
  mix?: Partial<Record<ToolClass, number>>
}

// What one read of the audit store can answer. `queryDurable` clamps its own limit to 500, so
// asking for more would silently get 500 and the report would call a cut-off window complete.
const READ_LIMIT = 500

@Injectable()
export class SessionTelemetry {
  private readonly logger = new Logger(SessionTelemetry.name)

  constructor(private readonly audit: AuditStore) {}

  /**
   * Record one event, to both readers.
   *
   * Never throws. Telemetry that can break the call it measures is worse than telemetry that is
   * missing: an intent call failing because its audit row could not be written would deny the
   * session the guidelines AND lose the record of why.
   */
  record(
    event: SessionEvent,
    actor: string,
    sessionId: string,
    detail: SessionEventDetail = {},
  ): void {
    try {
      this.audit.append({
        actor,
        action: event,
        target: sessionId,
        outcome: event === 'session.intent.refused' ? 'denied' : 'ok',
        runId: sessionId,
        detail: { ...detail },
      })
    } catch (error) {
      this.logger.warn(`audit append failed for ${event}: ${String(error)}`)
    }

    try {
      // One line, JSON, carrying the correlation id, per `observability.md`. The session id is that
      // id: it is what ties an intent call to the tool calls that followed it.
      this.logger.log(
        JSON.stringify({ event, actor, sessionId, correlationId: sessionId, ...detail }),
      )
    } catch (error) {
      this.logger.warn(`telemetry log failed for ${event}: ${String(error)}`)
    }
  }

  /**
   * The share of each declared intent since `since`, with the refused words beside it
   * (`UC-KNOW-25`).
   *
   * The read lives here because the write does: one module owns the event, so a change to what is
   * recorded and a change to what is counted cannot drift apart. The counting itself is
   * `intent-distribution.ts`, which is pure and testable without a store.
   */
  async distribution(since: string): Promise<IntentDistribution> {
    const entries = await this.audit.queryDurable({
      actions: [DECLARED_ACTION, REFUSED_ACTION],
      since,
      limit: READ_LIMIT,
    })
    // `queryDurable` offers no cursor, so a full page is the only signal that the period did not
    // fit. It over-reports by one page exactly — a period of precisely READ_LIMIT rows is complete
    // and still says it may not be — and that is the direction to be wrong in: a reader who checks
    // a complete report is out one query, a reader who trusts a cut-off one draws a conclusion
    // about a vocabulary from rows nobody chose.
    return intentDistribution(entries, since, { truncated: entries.length >= READ_LIMIT })
  }

  /**
   * The tool mix of each declared intent since `since` (`UC-KNOW-19`), read back from the
   * `tool.mix` observations the prompt hook reports. Truncated on a full page, as `distribution` is.
   */
  async toolMix(since: string): Promise<ToolMixReport> {
    const entries = await this.audit.queryDurable({
      actions: [OBSERVATION_ACTION],
      since,
      limit: READ_LIMIT,
    })
    return { since, mixes: toolMix(entries), truncated: entries.length >= READ_LIMIT }
  }
}
