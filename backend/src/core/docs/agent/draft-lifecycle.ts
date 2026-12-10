import type { AbandonNotice, AbandonNoticePort, AbandonReason } from './abandon-notice'
import type { RunRecord, RunStorePort } from './run-store'
import { errorMessage } from '../../util/error-message'

// One expiry answers two questions. A request waiting on an unanswered question (`UC-DOCAG-3`) and a
// draft nobody authorizes (`UC-KNOW-10`) are one lifecycle wearing two hats: in both a person stopped
// answering, and in both something is being held open for them. Nothing resumes either one; the next
// request is a new request.

// The corpus names no number. Its own open question says of `UC-KNOW-10` that "what starts the expiry
// and what deadline applies stays open", so this is a default this package chose rather than a rule
// the corpus wrote, and it is named rather than inlined so that the one place to argue with it is
// this line.
//
// A day: long enough that a person who asked in the afternoon can answer the next morning, short
// enough that the fetch-only clone of every abandoned run does not accumulate across a week. The
// deployment may set another value through `DOC_AGENT_RUN_TTL_MS`; reading it out of the environment
// is the app module's, never this file's, for the reason `draft-store.ts` gives about its cap, that a
// value read in two places answers differently in a test and in a deployment.
export const DEFAULT_RUN_TTL_MS = 24 * 60 * 60 * 1000

// A run that has gone quiet, carrying the wait that ended with it. The reason travels ON the run
// rather than being asked for a second time by every caller: the sweep, the notice and any later
// reader would otherwise each classify the same record, and two classifications of one fact are two
// answers waiting to disagree.
export type AbandonedRun = RunRecord & { reason: AbandonReason }

/**
 * The runs that have been quiet for at least `ttlMs`, each with what it was waiting on.
 *
 * Pure, with the clock handed in. There is no `Date.now()` here and no store handle: which runs have
 * expired is a rule, and a rule that reads a clock cannot be asserted at a chosen instant. The order
 * of the input is kept, so a sweep over it reports in a fixed order.
 *
 * A TTL of zero or less expires NOTHING, and that direction is deliberate. Zero read literally would
 * end every run the instant it opened, so a mis-set configuration value would silently destroy every
 * request instead of failing loudly. The other direction holds records that nothing ages out, which
 * shows up as memory and is recoverable; an ended run is not.
 */
export function expiredRuns(
  runs: readonly RunRecord[],
  nowMs: number,
  ttlMs: number,
): AbandonedRun[] {
  if (ttlMs <= 0) {
    return []
  }
  return runs
    .filter((run) => nowMs - run.touchedAtMs >= ttlMs)
    .map((run) => ({ ...run, reason: abandonReasonOf(run) }))
}

/**
 * What the notice tells the person they were waiting on.
 *
 * The question wins over the draft when a run holds both, because the question is what the run is
 * waiting on: a draft with an open question beside it is waiting on the words of the person, not on
 * their authorization, and a notice that told them their draft expired would send them to the wrong
 * next step.
 */
export function abandonReasonOf(run: RunRecord): AbandonReason {
  if (run.question !== undefined) {
    return 'question-unanswered'
  }
  if (run.draft) {
    return 'draft-unauthorized'
  }
  return 'request-abandoned'
}

// The half of `WriteGateService` the sweep needs, named structurally rather than imported as a
// class. `WriteGateService` satisfies it as it stands, and the narrow shape is what keeps this file
// out of `backend/src/kb-api/**` while the claim below still drives the real service through it.
export interface ChainDisposalPort {
  dispose(input: { chain: string; actor: string }): Promise<void>
}

export interface SweepOutcome {
  reported: AbandonNotice[]
  // One entry per run whose chain would not end. Returned rather than thrown, because one workspace
  // that cannot be torn down must not stop the sweep from ending the other runs: a single stuck run
  // would otherwise starve every run behind it for as long as it stays stuck.
  failed: { run: string; detail: string }[]
}

/**
 * Ends every run that has gone quiet: the chain first, then the report, then the run.
 *
 * **The chain is disposed as the run's recorded opener.** `WriteGateService.dispose` is opener-only,
 * so the name matters: a sweep running under its own name would be refused on every page-lane chain,
 * where the opener is the service actor and the requester is the person. `dispose` is also
 * idempotent and answers for a chain nobody opened, which is what makes the order below safe to
 * repeat.
 *
 * **It ends the one chain the run is holding, and that is enough because a run holds one.**
 * `RunRecord.draft` is a single pointer, so a run that had recorded two chains would leak the first
 * one past every sweep there will ever be: nothing here could name it, and nothing else reads the
 * field either. The invariant is kept where the pointer is written rather than repaired here, by
 * `DocAgentService.recordDraft`, which disposes the chain it is about to replace. A loop over a
 * history this store does not keep would be this file inventing state to compensate for a write
 * that lost some.
 *
 * The ORDER is the recoverable one. Disposal first, because it is the half that frees the clone and
 * closes the authorization, and `UC-KNOW-10` asks for exactly that ("the knowledge base holds no
 * record of the change"). The notice second, and the run closed last: a run closed before its end
 * was reported is a run nothing will ever report, while a run still open after a failed notice is
 * one the next sweep reports again, at the cost of a disposal that does nothing the second time and
 * a notice that replaces its own.
 *
 * No timer here. What calls this on a schedule is the app module's, which is also where the TTL is
 * read from the environment; a plain function over ports is what lets a test run one sweep at a
 * chosen instant and read the inbox afterwards.
 */
export async function sweepRuns(input: {
  runs: RunStorePort
  chains: ChainDisposalPort
  notices: AbandonNoticePort
  now: () => number
  ttlMs?: number
}): Promise<SweepOutcome> {
  const ttlMs = input.ttlMs ?? DEFAULT_RUN_TTL_MS
  const expired = expiredRuns(await input.runs.live(), input.now(), ttlMs)

  const outcome: SweepOutcome = { reported: [], failed: [] }
  for (const run of expired) {
    try {
      if (run.draft) {
        await input.chains.dispose({ chain: run.draft.chain, actor: run.openedBy })
      }
      outcome.reported.push(
        await input.notices.notify({
          run: run.run,
          username: run.requestedBy,
          wiki: run.wiki,
          reason: run.reason,
          userPrompt: run.userPrompt,
          ...(run.draft ? { chain: run.draft.chain, draft: run.draft.id } : {}),
        }),
      )
      await input.runs.close(run.run)
    } catch (error) {
      outcome.failed.push({
        run: run.run,
        detail: errorMessage(error),
      })
    }
  }
  return outcome
}
