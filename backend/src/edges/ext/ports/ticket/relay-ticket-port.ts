import type { Pool } from 'pg'
import type { Identity } from '../../../../core/governance/identity'
import type { RelayService } from '../../../../relay/relay.service'
import type { RelayTicket } from '../../../../relay/relay-contract'
import { clean } from './clean-text'
import { htmlToText } from '../../../../relay/hd-ticket-mapping'
import {
  ABSENT,
  failedRead,
  visibleMarker,
  marker,
  read,
  spec,
  statusOf,
  writeOutcome,
} from '../port-support'
import {
  ExtPortError,
  type CallContext,
  type DbTime,
  type OutboundWrapper,
  type PortRead,
  type RawResponse,
  type Subject,
  type WriteContext,
  type WriteOutcome,
} from '../types'
import type {
  ClarificationAnswer,
  TicketAmendment,
  TicketCreate,
  TicketFacts,
  TicketPort,
  TicketRef,
  TicketSourceName,
  TicketWriteOp,
} from './ticket.port'

// TicketPort over the relay (ERPNext / Jira / internal routing, credentials, governance and audit
// stay where they are). Every call runs under the ticket bot identity, never a user's (EXT §4.1
// inv 1); the bot needs a credential provisioned in each source (ERPNext key in the connector
// credential store or the deployment's shared key, Jira bot token).
export const TICKET_BOT_IDENTITY: Identity = { username: 'wb-ticket-bot', role: 'system' }

const INTAKE_LIMIT = 500
const CONFIRM_SCAN = 50

export class RelayTicketPort implements TicketPort {
  constructor(
    private readonly relay: RelayService,
    private readonly w: OutboundWrapper,
    private readonly pool: Pick<Pool, 'query' | 'connect'> | null,
    private readonly dbNow: () => Promise<DbTime>,
    private readonly identity: Identity = TICKET_BOT_IDENTITY,
  ) {}

  private subjectOf(ref: TicketRef): Subject {
    return `ticket:${this.relay.sourceOf(ref)}` as Subject
  }

  listIntake(
    source: TicketSourceName,
    since: DbTime,
    ctx: CallContext,
  ): Promise<PortRead<TicketFacts[]>> {
    const subject = `ticket:${source}` as Subject
    return read(
      this.w,
      spec(
        subject,
        'listIntake',
        'read',
        (_signal) =>
          relayCall(async () => {
            const rows = await this.relay.list(this.identity, {
              source,
              open: true,
              limit: INTAKE_LIMIT,
            })
            return rows.filter((t) => !t.modifiedUtc || t.modifiedUtc >= since).map(toFacts)
          }),
        `listIntake:${source}:${since}`,
      ),
      ctx,
    )
  }

  intakeSources(): TicketSourceName[] {
    return this.relay.sources()
  }

  readTicket(ref: TicketRef, ctx: CallContext): Promise<PortRead<TicketFacts>> {
    return read(
      this.w,
      spec(
        this.subjectOf(ref),
        'readTicket',
        'read',
        (_signal) => relayCall(async () => toFacts(await this.relay.get(this.identity, ref)), true),
        `readTicket:${ref}`,
      ),
      ctx,
      'deleted',
    )
  }

  // Marks / unmarks ticket_mark (published as v_ticket_mark). A probe that errors says nothing about
  // the ticket: the whole read fails after recording what the other probes learned.
  async probeDeleted(
    refs: TicketRef[],
    ctx: CallContext,
  ): Promise<PortRead<{ deleted: TicketRef[]; readable: TicketRef[] }>> {
    const deleted: TicketRef[] = []
    const readable: TicketRef[] = []
    let failure: PortRead<never> | null = null
    for (const ref of refs) {
      const r = await read(
        this.w,
        spec(this.subjectOf(ref), 'probeDeleted', 'read', (_signal) =>
          relayCall(() => this.relay.probeTicket(this.identity, ref)),
        ),
        { ...ctx, fresh: true },
      )
      if (r.kind !== 'content') {
        failure = r.kind === 'failed' ? r : failure
        continue
      }
      ;(r.value === 'gone' ? deleted : readable).push(ref)
    }
    if (this.pool) {
      for (const ref of deleted) {
        await this.pool.query(
          `insert into ticket_mark (ticket_ref, deleted, since, last_probe_at) values ($1, true, now(), now())
           on conflict (ticket_ref) do update set deleted = true, last_probe_at = now(),
             since = case when ticket_mark.deleted then ticket_mark.since else now() end`,
          [ref],
        )
      }
      for (const ref of readable) {
        await this.pool.query(
          `insert into ticket_mark (ticket_ref, deleted, since, last_probe_at) values ($1, false, null, now())
           on conflict (ticket_ref) do update set deleted = false, since = null, last_probe_at = now()`,
          [ref],
        )
      }
    }
    if (failure) return failure
    return {
      kind: 'content',
      value: { deleted, readable },
      observedAt: await this.dbNow(),
      fromCache: false,
    }
  }

  // Monotone per ticket (K-229): older round skipped, same state not resent, under a row lock on
  // ticket_projection held across the one write.
  async projectStatus(
    ref: TicketRef,
    p: { state: string; round: number },
    w: WriteContext,
  ): Promise<WriteOutcome<{ skipped?: 'same-state' | 'older-round' }>> {
    if (!this.pool) {
      return {
        kind: 'failed',
        reason: 'core/plugin-host:port-unconfigured',
        evidence: {
          subject: this.subjectOf(ref),
          op: 'projectStatus',
          error: 'no database',
          tries: 0,
          at: await this.dbNow(),
        },
      }
    }
    // A ticket of a source this deployment has not configured (e.g. no Jira or ERPNext configured) is
    // port-unconfigured before any call, never a source's refusal that onFail: ignore would hide.
    const source = this.relay.sourceOf(ref)
    if (!this.relay.sources().includes(source)) {
      return {
        kind: 'failed',
        reason: 'core/plugin-host:port-unconfigured',
        evidence: {
          subject: this.subjectOf(ref),
          op: 'projectStatus',
          error: `ticket source ${source} is not configured`,
          tries: 0,
          at: await this.dbNow(),
        },
      }
    }
    const client = await this.pool.connect()
    try {
      await client.query('begin')
      await client.query(
        `insert into ticket_projection (ticket_ref, round, state, projected_at) values ($1, -1, '', now())
         on conflict (ticket_ref) do nothing`,
        [ref],
      )
      const last = (
        await client.query<{ round: number; state: string }>(
          `select round, state from ticket_projection where ticket_ref = $1 for update`,
          [ref],
        )
      ).rows[0]
      if (last && p.round < last.round) {
        await client.query('commit')
        return { kind: 'applied', value: { skipped: 'older-round' }, confirmedByReadBack: false }
      }
      if (last && p.state === last.state) {
        await client.query('commit')
        return { kind: 'applied', value: { skipped: 'same-state' }, confirmedByReadBack: false }
      }
      const out: WriteOutcome<{ skipped?: 'same-state' | 'older-round' }> = writeOutcome(
        await this.w.call(
          spec(this.subjectOf(ref), 'projectStatus', 'write', (_signal) =>
            relayCall(
              async () => {
                await this.relay.projectFlowStatus(this.identity, ref, p.state) // the stage, each source its own way
                return { kind: 'applied', value: {}, confirmedByReadBack: false } as WriteOutcome<{
                  skipped?: 'same-state' | 'older-round'
                }>
              },
              false,
              true,
            ),
          ),
          wctx(w),
        ),
      )
      if (out.kind === 'applied') {
        await client.query(
          `update ticket_projection set round = $2, state = $3, projected_at = now() where ticket_ref = $1`,
          [ref, p.round, p.state],
        )
      }
      await client.query('commit')
      return out
    } catch (err) {
      await client.query('rollback').catch(() => undefined)
      throw err
    } finally {
      client.release()
    }
  }

  async comment(
    ref: TicketRef,
    body: string,
    w: WriteContext,
  ): Promise<WriteOutcome<{ commentId: string }>> {
    const mark = marker(w.idempotencyKey)
    const text = cleaned<{ commentId: string }>(
      'comment',
      `${body}\n\n${visibleMarker(w.idempotencyKey)}`,
    )
    if (typeof text !== 'string') return text
    return writeOutcome(
      await this.w.call(
        spec(this.subjectOf(ref), 'comment', 'write', (_signal) =>
          relayCall(
            async () => {
              await this.relay.postPlainComment(this.identity, ref, text)
              // The id is read back by marker: postPlainComment answers nothing.
              const rows = await this.relay.readCommentTexts(this.identity, ref).catch(() => [])
              const found = rows.find((c) => c.text.includes(mark))
              return {
                kind: 'applied',
                value: { commentId: found?.id ?? '' },
                confirmedByReadBack: !!found,
              } as WriteOutcome<{ commentId: string }>
            },
            false,
            true,
          ),
        ),
        wctx(w),
      ),
    )
  }

  async create(req: TicketCreate, w: WriteContext): Promise<WriteOutcome<TicketRef>> {
    const subject = `ticket:${req.source}` as Subject
    const description = cleaned<TicketRef>(
      'description',
      `${req.description}\n\n${visibleMarker(w.idempotencyKey)}`,
    )
    if (typeof description !== 'string') return description
    return writeOutcome(
      await this.w.call(
        spec(subject, 'create', 'write', (_signal) =>
          relayCall(
            async () => {
              const t = await this.relay.create(this.identity, {
                source: req.source,
                title: {
                  en: req.title.en,
                  de: req.title.de ?? req.title.en,
                  zh: req.title.zh ?? req.title.en,
                },
                description,
                ticketType: req.ticketType,
                ...(req.repo ? { repo: req.repo } : {}),
                ...(req.project ? { project: req.project } : {}),
                ...(req.line ? { line: req.line } : {}),
              })
              return {
                kind: 'applied',
                value: t.id,
                confirmedByReadBack: false,
              } as WriteOutcome<TicketRef>
            },
            false,
            true,
          ),
        ),
        wctx(w),
      ),
    )
  }

  async readAmendments(ref: TicketRef, ctx: CallContext): Promise<PortRead<TicketAmendment[]>> {
    void ctx
    if (!this.pool)
      return failedRead(
        this.subjectOf(ref),
        'readAmendments',
        'core/plugin-host:port-unconfigured',
        'no database',
      )
    try {
      const r = await this.pool.query<{
        text: string
        accepted_by: string
        accepted_at: Date | string
      }>(
        `select text, accepted_by, accepted_at from advisor_amendment where ticket_ref = $1 order by accepted_at`,
        [ref],
      )
      return {
        kind: 'content',
        value: r.rows.map((x) => ({
          text: x.text,
          sourceMarker: 'advisor' as const,
          acceptedBy: x.accepted_by,
          acceptedAt: new Date(x.accepted_at).toISOString(),
        })),
        observedAt: await this.dbNow(),
        fromCache: false,
      }
    } catch (err) {
      if ((err as { code?: string }).code === '42P01') {
        return failedRead(
          this.subjectOf(ref),
          'readAmendments',
          'core/plugin-host:port-unconfigured',
          'advisor_amendment is not present (the advisors are not installed)',
        )
      }
      return failedRead(
        this.subjectOf(ref),
        'readAmendments',
        'core/external:transient',
        (err as Error).message,
      )
    }
  }

  readClarificationAnswers(
    ref: TicketRef,
    ctx: CallContext,
  ): Promise<PortRead<ClarificationAnswer[]>> {
    return read(
      this.w,
      spec(
        this.subjectOf(ref),
        'readClarificationAnswers',
        'read',
        (_signal) =>
          relayCall(
            async () => answersFrom((await this.relay.get(this.identity, ref)).comments),
            true,
          ),
        `answers:${ref}`,
      ),
      ctx,
      'deleted',
    )
  }

  assist(
    kind: 'summary' | 'form-suggest' | 'clarify',
    ref: TicketRef,
    ctx: CallContext,
  ): Promise<PortRead<string>> {
    return read(
      this.w,
      spec(this.subjectOf(ref), `assist.${kind}`, 'read', (_signal) =>
        relayCall(async () => {
          if (kind === 'summary') {
            const d = await this.relay.digestTicket(this.identity, ref, 'en')
            return typeof d === 'string' ? d : JSON.stringify(d)
          }
          const body = await this.relay.readBody(this.identity, ref)
          if (kind === 'form-suggest')
            return JSON.stringify(await this.relay.suggest(this.identity, body))
          return JSON.stringify(
            await this.relay.clarifyRound(this.identity, [{ role: 'draft', text: body }]),
          )
        }),
      ),
      ctx,
    )
  }

  async confirm(
    op: TicketWriteOp,
    w: WriteContext,
  ): Promise<PortRead<{ applied: boolean; value?: unknown }>> {
    const ctx: CallContext = { ...wctx(w), fresh: true }
    const mark = marker(w.idempotencyKey)
    switch (op.kind) {
      case 'projectStatus':
        return read(
          this.w,
          spec(this.subjectOf(op.ref), 'confirm.projectStatus', 'read', (_signal) =>
            relayCall(async () => {
              return {
                applied: await this.relay.flowStatusReflects(this.identity, op.ref, op.state),
              }
            }),
          ),
          ctx,
        )
      case 'comment':
        return read(
          this.w,
          spec(this.subjectOf(op.ref), 'confirm.comment', 'read', (_signal) =>
            relayCall(async () => {
              const c = (await this.relay.readCommentTexts(this.identity, op.ref)).find((x) =>
                x.text.includes(mark),
              )
              return c ? { applied: true, value: { commentId: c.id } } : { applied: false }
            }),
          ),
          ctx,
        )
      case 'create':
        // Read back before any retry (K-394): the newest tickets of the source, matched by marker.
        return read(
          this.w,
          spec(`ticket:${op.source}` as Subject, 'confirm.create', 'read', (_signal) =>
            relayCall(async () => {
              const rows = await this.relay.list(this.identity, {
                source: op.source,
                limit: CONFIRM_SCAN,
              })
              const t = rows.find(
                (r) => r.description.includes(mark) || htmlToText(r.description).includes(mark),
              )
              return t ? { applied: true, value: t.id } : { applied: false }
            }),
          ),
          ctx,
        )
      default:
        return failedRead(
          'ticket:erpnext',
          'confirm',
          'core/external:malformed',
          'unknown ticket write op',
        )
    }
  }
}

// NUL-byte guard (clean-text.ts) as a business refusal, before any network call.
function cleaned<T>(field: string, value: string): string | WriteOutcome<T> {
  try {
    return clean(field, value)
  } catch (err) {
    return { kind: 'refused', verbatim: (err as Error).message, needsRebase: false }
  }
}

function wctx(w: WriteContext): CallContext {
  return {
    correlation: w.correlation,
    ...(w.deadline ? { deadline: w.deadline } : {}),
    ...(w.signal ? { signal: w.signal } : {}),
  }
}

// A relay call as the wrapper understands it. `absent404`: 404 = the ticket is gone. `write`: 409 =
// stale `modified` (E3), 417 = a field ERPNext refuses, other 4xx = business refusal.
async function relayCall<T>(
  fn: () => Promise<T>,
  absent404 = false,
  write = false,
): Promise<RawResponse<T>> {
  try {
    return { ok: true, value: await fn() }
  } catch (err) {
    const status = statusOf(err)
    if (status === undefined) throw err
    const error = err instanceof Error ? err.message : String(err)
    if (status === 404 && absent404) return { ok: true, value: ABSENT as unknown as T }
    if (status === 417) throw new ExtPortError('core/external:field-rejected', error)
    if (write && status === 409)
      return { ok: true, value: { kind: 'version-mismatch', current: '' } as unknown as T }
    if (write && status >= 400 && status < 500 && ![401, 403, 404, 429].includes(status)) {
      return {
        ok: true,
        value: {
          kind: 'refused',
          verbatim: error.slice(0, 300),
          needsRebase: false,
        } as unknown as T,
      }
    }
    return { ok: false, status, error }
  }
}

// Oldest first: a comment carrying a workbench marker is a question; every later comment without
// one answers the newest question before it. Comments before the first question are not answers.
export function answersFrom(
  comments: Array<{ author: string; text: string; at: string }>,
): ClarificationAnswer[] {
  const out: ClarificationAnswer[] = []
  let question: string | null = null
  for (const c of [...comments].sort((a, b) => a.at.localeCompare(b.at))) {
    const m = /\[(wb-effect:[^\]\s]{1,20})\]/.exec(c.text)
    if (m) {
      question = m[1]
      continue
    }
    if (question && c.text.trim())
      out.push({ questionId: question, answer: c.text.trim(), by: c.author, at: c.at })
  }
  return out
}

function toFacts(t: RelayTicket): TicketFacts {
  return {
    ref: t.id,
    source: t.source,
    title: t.title.en,
    description: t.description,
    status: t.status,
    ticketType: t.ticketType,
    repo: t.repo,
    project: t.project,
    line: t.line,
    creator: t.creator,
    assignees: t.assignees,
    modifiedUtc: t.modifiedUtc,
  }
}
