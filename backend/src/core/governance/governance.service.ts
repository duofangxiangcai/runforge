import { ForbiddenException, Injectable, Logger } from '@nestjs/common'
import { AuditStore } from '../audit/audit.store'
import type { Attribution, AuditAxis, AuditInput } from '../audit/audit.store'
import { sanitizeAuditMessage, sanitizeErrorDetail } from '../audit/audit-detail'
import type { Identity } from './identity'
import { errorMessage } from '../util/error-message'

export interface GovernOptions {
  identity: Identity
  action: string
  target?: string
  write?: boolean // when true, the action is checked against the bounded-write allow-list
  runId?: string // correlationId threading one trace across an agent run and the writes it causes
  axis?: AuditAxis // connector relay-write (default) vs agent run
  attribution?: Attribution // agent-axis: the run that caused this call (REQ-0015 §5 / REQ-0021)
  // Describes a successful call on its ok row, from the call's result. Optional, and best effort:
  // a description that throws costs the row its detail, never the caller its result.
  okDetail?: (result: unknown) => Record<string, unknown> | undefined
}

// The destructive-verb family. An action name is refused when any WORD in it is one of these —
// case-insensitively, and across both the separators an action is written with (`.`, `-`, `_`) and
// the camelCase humps inside a segment. So `relay.deleteAll`, `Relay.Delete`, `relay.delete-all`,
// `kb.hardDelete` and `relay.DeStRoY` are all refused, while `file.undelete` is not — restoring is
// not destroying. That last one holds for every spelling of it, `unDelete` and `un-delete` and
// `un_delete` alike; see `VERB_NEGATION` below, which is what makes them agree.
//
// **This matches whole words, not substrings.** Say it out loud, because the previous round of this
// guard matched substrings and the difference decides whether an action name boots. `board.card.drop`
// is refused — `drop` is a word here, however innocent the card board makes it sound. A new write
// action whose name contains one of these words as a word will throw at `onApplicationBootstrap`,
// which is loud and deliberate, but only helpful if whoever picks the name knows the rule first.
//
// The word list is the whole family, not just the three verbs the first version named: `purge`,
// `drop`, `truncate`, `wipe`, `erase` and `prune` all mean "the record is gone" exactly as much as
// `delete` does, and an action named after one of them would have walked straight past a pattern
// that only knew the first three.
//
// What is deliberately NOT here is the soft-cancel vocabulary, and the reason is not taste: the
// allow-list registered at bootstrap already contains `project.member.revoke`,
// `harness.claim.revoke`, `auth.group-role.clear`, `docs.agent.cancel`, `harness.claim.release`,
// `kb.write.dispose`, `users.archive`, `requirement.session.retract` and
// `requirement.session.repo.detach`. Those are the retirement-by-soft-cancel writes this invariant
// exists to steer people towards, so putting their verbs in here would not tighten anything — it
// would throw out of `registerWrite` at `onApplicationBootstrap` and the application would not
// start. `governance.service.spec.ts` enumerates every action registered today and asserts each one
// still registers; extend that list when a module adds a write.
//
// Word-matching rather than substring-matching is not a softening. It keeps every spelling the
// substring form caught (the spec's attack list is the proof) and stops refusing the ten-odd
// innocent names that merely contain one of these letters runs — `airdrop.send`, `dropdown.open`,
// `removeable.list`. A guard that throws at boot has to be precise about what it refuses.
//
// And the input is NOT closed by this team's naming habits: `core/registry/federated-connector.ts`
// builds `action` as `` `${namespace}.${t.name}` `` from an upstream MCP server's own tool listing,
// carrying that server's `kind` with it. No wiring reaches `registerWrite` from there today
// (`connectorToolset()` has no caller but its spec), but the day one does, the names being checked
// are somebody else's.
const DESTRUCTIVE_VERBS = new Set([
  'delete',
  'remove',
  'destroy',
  'purge',
  'drop',
  'truncate',
  'wipe',
  'erase',
  'prune',
])

// `un` immediately before a verb negates it, so `file.unDelete` is a restore and not a delete.
//
// This is not a courtesy. Without it the guard disagreed with itself across four spellings of one
// word: `file.undelete` and `file.undeleteAll` registered fine, while `file.unDelete`,
// `file.un-delete` and `file.un_delete` threw at `onApplicationBootstrap` — the camel hump and the
// separators split `un` off, and the verb then matched on its own. Whether the service started
// depended on which spelling the author happened to reach for, and the comment above was asserting
// the opposite principle while it happened.
//
// Only the exact word `un`, and only in the position immediately before the verb. A word that
// merely begins with those letters negates nothing: `file.underDelete`, `relay.unrelated.delete`
// and `relay.uniform.purge` are all still refused, and so is `un.relay.delete`, where `un` is two
// words away. A guard that could be talked out of its job by a prefix would not be one.
const VERB_NEGATION = 'un'

// Everything that is not a letter separates words: `.`, `-`, `_`, `/`, digits. Each segment is then
// read twice — as a whole, which is what catches an all-caps or randomly-cased `DeStRoY`, and split
// at its camelCase humps, which is what catches `hardDelete`. Neither reading alone is enough:
// `DeStRoY` splits into four fragments that are not words, and `hardDelete` lowercases whole into
// `harddelete`, which is not one either. Both readings get the same negation rule, which is what
// makes the four spellings of `undelete` agree — the whole-segment reading answers `un-delete`, the
// camel reading answers `unDelete`, and each needs to see the word that came before it.
const camelWordsOf = (segment: string): string[] => segment.split(/(?=[A-Z])/)
const isVerb = (word: string | undefined): boolean =>
  word !== undefined && DESTRUCTIVE_VERBS.has(word.toLowerCase())
const negates = (word: string | undefined): boolean => word?.toLowerCase() === VERB_NEGATION

function isDestructiveAction(action: string): boolean {
  const segments = action.split(/[^A-Za-z]+/).filter((segment) => segment !== '')
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]
    // The word immediately before this segment is the previous segment's LAST camel word, so that
    // `unDelete.all` and `un.delete` are read the same way round.
    const beforeSegment = i === 0 ? undefined : camelWordsOf(segments[i - 1]).at(-1)
    if (isVerb(segment) && !negates(beforeSegment)) return true
    if (hasUnnegatedVerb(camelWordsOf(segment), beforeSegment)) return true
  }
  return false
}

// Whether one segment's camel words hold a destructive verb not negated by the word before it; the
// first word's predecessor is `beforeSegment`.
function hasUnnegatedVerb(words: string[], beforeSegment: string | undefined): boolean {
  for (let j = 0; j < words.length; j++) {
    if (!isVerb(words[j])) continue
    if (!negates(j === 0 ? beforeSegment : words[j - 1])) return true
  }
  return false
}

// The actor on a `denied` row for a caller who never identified themselves. Declared in identity.ts
// (one string for this and the service-identity table there) and re-exported for the callers that
// already import it from the envelope.
export { ANONYMOUS_ACTOR } from './identity'

// The governance envelope — the single "governed front door" expressed as a library (architecture
// §8). Identity is carried, writes are bounded by an allow-list (deletes are never permitted —
// retirement is a soft-cancel write), and every call produces one audit entry.
@Injectable()
export class GovernanceService {
  // Bounded-write allow-list. Feature modules extend it via registerWrite(); deletes can't be added.
  private readonly allowedWrites = new Set<string>([
    'relay.create',
    'relay.update',
    'relay.advance',
    'mr.comment',
  ])

  constructor(private readonly audit: AuditStore) {}

  registerWrite(...actions: string[]): void {
    for (const action of actions) {
      if (isDestructiveAction(action)) {
        throw new Error(`Refusing to allow a destructive write action: ${action}`)
      }
      this.allowedWrites.add(action)
    }
  }

  isWriteAllowed(action: string): boolean {
    return this.allowedWrites.has(action)
  }

  assertWriteAllowed(action: string): void {
    if (!this.isWriteAllowed(action)) {
      throw new ForbiddenException(`Write action not permitted: ${action}`)
    }
  }

  /**
   * Record a write this deployment refused before it ever reached `govern()` — an unauthenticated
   * caller, or an authenticated one without the role. REQ-0040 requires exactly this: a rejected
   * core-entity write "**shall** still produce a `denied` audit record". `govern()` cannot do it,
   * because authorisation is decided before there is anything to run, and a refused request must
   * not execute `fn` even once.
   *
   * It lives HERE and not in the controller because the same requirement says no entity module may
   * append an audit record through any other path. This keeps the append inside the envelope; what
   * the caller supplies is who and what, never the row.
   *
   * `actor` is a string rather than an Identity: the case this exists for is the one where there is
   * no identity to name. Callers pass ANONYMOUS_ACTOR for it — a probe against an admin endpoint is
   * a thing compliance wants to see, and "someone unidentified" is the honest name for it.
   *
   * A refusal met while an agent run drives the call passes that run's `runId`, `axis` and
   * `attribution`, the same three fields `govern()` carries, so the denial stays traceable to the run
   * (REQ-0015 §5 / REQ-0021). Absent, the row is connector traffic, as before.
   */
  denyWrite(opts: {
    actor: string
    action: string
    target?: string
    runId?: string
    axis?: AuditAxis
    attribution?: Attribution
  }): void {
    this.record({
      actor: opts.actor,
      action: opts.action,
      target: opts.target,
      runId: opts.runId,
      outcome: 'denied',
      axis: opts.axis ?? 'connector',
      attribution: opts.attribution,
    })
  }

  // Run `fn` through the envelope: bounded-write check (writes only), execute, audit the outcome.
  async govern<T>(opts: GovernOptions, fn: () => T | Promise<T>): Promise<T> {
    const base = {
      actor: opts.identity.username,
      action: opts.action,
      target: opts.target,
      runId: opts.runId,
      axis: opts.axis ?? 'connector',
      attribution: opts.attribution,
    }

    if (opts.write && !this.isWriteAllowed(opts.action)) {
      this.record({ ...base, outcome: 'denied' })
      throw new ForbiddenException(`Write action not permitted: ${opts.action}`)
    }

    let result: T
    try {
      result = await fn()
    } catch (err) {
      // The envelope is the ONE place an arbitrary thrown message becomes a durable, HTTP-readable
      // audit row (`audit.store` jsonb → `activity.ts` `reason`), so it is the one place that
      // sanitises it — never re-derived at the ~80 govern call sites. `err` itself is re-thrown
      // untouched: the caller that made the call still gets the full message synchronously.
      this.record(() => ({ ...base, outcome: 'error', detail: sanitizeErrorDetail(err) }))
      throw err
    }
    // Outside the try on purpose: `fn` has already run (and may have written), so a failure to record
    // that must not turn a done write into a reported failure that invites a duplicate retry.
    const detail = describe(opts.okDetail, result, opts.action)
    this.record({ ...base, outcome: 'ok', ...(detail ? { detail } : {}) })
    return result
  }

  // Every append of this envelope. An audit failure is logged and never replaces the outcome of the
  // call it describes: not the caller's own error (which `throw err` must still raise), not a
  // refusal, and not a write that already happened. The entry may be built lazily so a throw while
  // building it (`sanitizeErrorDetail` on an exotic throwable) is covered too.
  private record(entry: AuditInput | (() => AuditInput)): void {
    try {
      this.audit.append(typeof entry === 'function' ? entry() : entry)
    } catch (err) {
      logger.error(
        `An audit row could not be written; the call's own outcome stands: ${sanitizeAuditMessage(errorMessage(err)).message}`,
      )
    }
  }
}

const logger = new Logger('GovernanceService')

// A description that throws costs the row its detail and never the caller its result, and the loss
// is said in the log: the detail is evidence (an agent's search keeps its query and its citations
// there), and a row that silently lacks it reads as a call that had nothing to record. The message
// passes the audit's own controls, because it may echo the result it failed to describe.
function describe(
  okDetail: GovernOptions['okDetail'],
  result: unknown,
  action: string,
): Record<string, unknown> | undefined {
  if (okDetail === undefined) return undefined
  try {
    return okDetail(result)
  } catch (err) {
    const errorClass = err instanceof Error ? (err.constructor?.name ?? 'Error') : typeof err
    const { message } = sanitizeAuditMessage(errorMessage(err))
    logger.warn(
      `The ok row of ${action} is written without its detail: describing the result failed (${errorClass}: ${message})`,
    )
    return undefined
  }
}
