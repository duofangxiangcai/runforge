import { BadRequestException, Inject, Injectable, NotFoundException } from '@nestjs/common'
import { Pool, PoolClient } from 'pg'
import { PG_POOL } from '../../core/db/database.module'
import { runIdempotentDdl } from '../../core/db/ddl'
import { assignmentAction } from '../assignment-action'
import { validateAttachments } from '../attachment-rules'
import type { AttachmentUpload } from '../relay-contract'

export interface InternalAttachmentMeta {
  id: string
  fileName: string
  size: number
  contentType: string | null
  commentId: string | null
  at: string
}

export interface InternalTicketRow {
  seq: string
  subject: string
  description: string
  direction: string
  ticketType: string
  status: string
  // The workflow's projected stage (EXT TicketPort.projectStatus), '' until one was projected.
  flowStatus?: string
  creator: string
  requirementRef: string
  repo: string
  // The workbench project and its line (design record 2026-11-04, §5.1), '' when none.
  project: string
  line: string
  createdAt: string
  modified: string
  assignees: string[]
}

export interface InternalCommentRow {
  id: string
  author: string
  text: string
  at: string
  attachments: InternalAttachmentMeta[]
}

export interface InternalActivityRow {
  id: string
  actor: string
  action: string
  at: string
}

export interface InternalTicketInput {
  subject: string
  description: string
  direction: string
  ticketType: string
  requirementRef: string
  repo: string
  project: string
  line: string
}

// The editable fields: wire name, column, and the words the activity sentence uses.
const FIELDS: { key: keyof InternalTicketInput; column: string; label: string }[] = [
  { key: 'subject', column: 'subject', label: 'subject' },
  { key: 'description', column: 'description', label: 'description' },
  { key: 'direction', column: 'direction', label: 'direction' },
  { key: 'ticketType', column: 'ticket_type', label: 'ticket type' },
  { key: 'requirementRef', column: 'requirement_ref', label: 'requirement reference' },
  { key: 'repo', column: 'repo', label: 'repo' },
  { key: 'project', column: 'project', label: 'workbench project' },
  { key: 'line', column: 'line', label: 'line' },
]

const DONE_STATUSES = ['Done', 'Cancelled']

// The routing fields stored trimmed (§5.1): the routing checks bound and compare the trimmed value
// (`assertRoutingShape`, the lifecycle lock), so the column's length constraint and those checks
// agree, and a value resent with blanks is no change. `repo` is stored as given, as before.
const TRIMMED: ReadonlySet<keyof InternalTicketInput> = new Set(['project', 'line'])
const stored = (key: keyof InternalTicketInput, value: unknown): unknown =>
  TRIMMED.has(key) && typeof value === 'string' ? value.trim() : value
const MAX_ACTIVITY_VALUE = 140

// `modified` on the wire is UTC with milliseconds, the shape the Jira source uses, so a merged list
// sorts across sources.
const TS = (col: string): string => `to_char(${col} at time zone 'UTC', 'YYYY-MM-DD HH24:MI:SS.MS')`

const TICKET_SELECT = `select t.seq::text as seq, t.subject, t.description, t.direction,
  t.ticket_type as "ticketType", t.status, t.flow_status as "flowStatus", t.creator, t.requirement_ref as "requirementRef", t.repo,
  t.project, t.line,
  ${TS('t.created_at')} as "createdAt", ${TS('t.modified_at')} as modified,
  array(select a.username from internal_ticket_assignee a where a.ticket_seq = t.seq
        order by a.username) as assignees
  from internal_ticket t`

const ATTACHMENT_META = `a.id::text as id, a.file_name as "fileName", a.size,
  a.content_type as "contentType", a.comment_id::text as "commentId", ${TS('a.created_at')} as at`

// A positive id within the bigint columns' range; anything past it names no row, so it is "not
// found" here rather than a Postgres range error (a 500) at the query.
const MAX_BIGINT = 9223372036854775807n
const isNumeric = (s: string): boolean => /^[1-9]\d{0,18}$/.test(s) && BigInt(s) <= MAX_BIGINT

// Postgres store of the built-in ticket source. Stateless: the ticket number is the bigserial, so
// concurrent creates cannot collide. Every mutation runs in one transaction together with its
// activity row and the modified_at bump. The tables are created on first use, not at boot: the
// source can be switched on from the settings page while the process runs.
@Injectable()
export class InternalTicketStore {
  private ready: Promise<void> | undefined

  constructor(@Inject(PG_POOL) private readonly pool: Pool) {}

  // The pool once the tables exist. A failed creation is retried by the next call.
  private async db(): Promise<Pool> {
    this.ready ??= this.ensureTables().catch((e: unknown) => {
      this.ready = undefined
      throw e
    })
    await this.ready
    return this.pool
  }

  async ensureTables(): Promise<void> {
    await runIdempotentDdl(
      this.pool,
      `create table if not exists internal_ticket (
         seq bigserial primary key,
         subject text not null,
         description text not null default '',
         direction text not null check (direction in ('DE→CN', 'CN→DE')),
         ticket_type text not null,
         status text not null default 'Open'
           check (status in ('Open', 'Accepted', 'In Dev', 'In Review', 'Done', 'Cancelled')),
         creator text not null,
         requirement_ref text not null default '' check (length(requirement_ref) <= 140),
         repo text not null default '',
         created_at timestamptz not null default now(),
         modified_at timestamptz not null default now()
       )`,
    )
    await runIdempotentDdl(
      this.pool,
      `create index if not exists internal_ticket_modified_idx on internal_ticket (modified_at)`,
    )
    // The workbench project and its line (design record 2026-11-04, §5.1). Added rather than folded
    // into the table above: a running deployment already has tickets, and those name no project.
    await runIdempotentDdl(
      this.pool,
      `alter table internal_ticket add column if not exists project text not null default ''
         check (length(project) <= 140)`,
    )
    await runIdempotentDdl(
      this.pool,
      `alter table internal_ticket add column if not exists line text not null default ''
         check (length(line) <= 64)`,
    )
    // The workflow's stage, projected by EXT (ticketProjection). Apart from `status`: the six human
    // statuses stay the people's, the stage names are the workflow's.
    await runIdempotentDdl(
      this.pool,
      `alter table internal_ticket add column if not exists flow_status text not null default ''
         check (length(flow_status) <= 64)`,
    )
    await runIdempotentDdl(
      this.pool,
      `create table if not exists internal_ticket_assignee (
         ticket_seq bigint not null references internal_ticket (seq) on delete cascade,
         username text not null,
         primary key (ticket_seq, username)
       )`,
    )
    await runIdempotentDdl(
      this.pool,
      `create table if not exists internal_ticket_comment (
         id bigserial primary key,
         ticket_seq bigint not null references internal_ticket (seq) on delete cascade,
         author text not null,
         text text not null,
         created_at timestamptz not null default now()
       )`,
    )
    await runIdempotentDdl(
      this.pool,
      `create index if not exists internal_ticket_comment_seq_idx
         on internal_ticket_comment (ticket_seq)`,
    )
    await runIdempotentDdl(
      this.pool,
      `create table if not exists internal_ticket_activity (
         id bigserial primary key,
         ticket_seq bigint not null references internal_ticket (seq) on delete cascade,
         actor text not null,
         action text not null,
         created_at timestamptz not null default now()
       )`,
    )
    await runIdempotentDdl(
      this.pool,
      `create index if not exists internal_ticket_activity_seq_idx
         on internal_ticket_activity (ticket_seq)`,
    )
    await runIdempotentDdl(
      this.pool,
      `create table if not exists internal_ticket_attachment (
         id bigserial primary key,
         ticket_seq bigint not null references internal_ticket (seq) on delete cascade,
         comment_id bigint references internal_ticket_comment (id) on delete cascade,
         file_name text not null,
         content_type text,
         size integer not null,
         content bytea not null,
         created_at timestamptz not null default now()
       )`,
    )
    await runIdempotentDdl(
      this.pool,
      `create index if not exists internal_ticket_attachment_seq_idx
         on internal_ticket_attachment (ticket_seq)`,
    )
  }

  async list(opts: {
    open?: boolean
    limit?: number
    offset?: number
  }): Promise<InternalTicketRow[]> {
    const { rows } = await (
      await this.db()
    ).query<InternalTicketRow>(
      `${TICKET_SELECT}
       ${opts.open ? `where t.status <> all($3)` : ''}
       order by t.modified_at desc, t.seq desc limit $1 offset $2`,
      opts.open
        ? [opts.limit ?? null, opts.offset ?? 0, DONE_STATUSES]
        : [opts.limit ?? null, opts.offset ?? 0],
    )
    return rows
  }

  // The sweep's cheap full read: only what intake needs.
  async statusRows(): Promise<
    {
      seq: string
      status: string
      ticketType: string
      repo: string
      project: string
      line: string
      modified: string
    }[]
  > {
    const { rows } = await (
      await this.db()
    ).query(
      `select seq::text as seq, status, ticket_type as "ticketType", repo, project, line,
              ${TS('modified_at')} as modified
       from internal_ticket order by seq`,
    )
    return rows
  }

  async get(seq: string): Promise<InternalTicketRow | null> {
    if (!isNumeric(seq)) return null
    const { rows } = await (
      await this.db()
    ).query<InternalTicketRow>(`${TICKET_SELECT} where t.seq = $1`, [seq])
    return rows[0] ?? null
  }

  async create(actor: string, input: InternalTicketInput): Promise<InternalTicketRow> {
    const seq = await this.tx(async (c) => {
      const { rows } = await c.query<{ seq: string }>(
        `insert into internal_ticket
           (subject, description, direction, ticket_type, creator, requirement_ref, repo,
            project, line)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning seq::text as seq`,
        [
          input.subject,
          input.description,
          input.direction,
          input.ticketType,
          actor,
          input.requirementRef,
          input.repo,
          stored('project', input.project),
          stored('line', input.line),
        ],
      )
      await this.log(c, rows[0].seq, actor, 'created the ticket')
      return rows[0].seq
    })
    return (await this.get(seq)) as InternalTicketRow
  }

  async update(
    actor: string,
    seq: string,
    patch: Partial<InternalTicketInput>,
  ): Promise<InternalTicketRow> {
    await this.tx(async (c) => {
      const cur = await this.lock(c, seq)
      const changed = FIELDS.filter(
        (f) => patch[f.key] !== undefined && stored(f.key, patch[f.key]) !== cur[f.column],
      )
      for (const f of changed) {
        const value = stored(f.key, patch[f.key]) as string
        await c.query(`update internal_ticket set ${f.column} = $2 where seq = $1`, [seq, value])
        await this.log(
          c,
          seq,
          actor,
          value === '' ? `cleared ${f.label}` : `set ${f.label} to ${clip(value)}`,
        )
      }
      if (changed.length > 0) await this.touch(c, seq)
    })
    return (await this.get(seq)) as InternalTicketRow
  }

  async setStatus(actor: string, seq: string, status: string): Promise<InternalTicketRow> {
    await this.tx(async (c) => {
      const cur = await this.lock(c, seq)
      if (cur.status === status) return
      await c.query(`update internal_ticket set status = $2, modified_at = now() where seq = $1`, [
        seq,
        status,
      ])
      await this.log(c, seq, actor, `set status to ${status}`)
    })
    return (await this.get(seq)) as InternalTicketRow
  }

  async setFlowStatus(actor: string, seq: string, flowStatus: string): Promise<InternalTicketRow> {
    await this.tx(async (c) => {
      const cur = await this.lock(c, seq)
      if (cur.flow_status === flowStatus) return
      await c.query(
        `update internal_ticket set flow_status = $2, modified_at = now() where seq = $1`,
        [seq, flowStatus],
      )
      await this.log(c, seq, actor, `workflow stage ${flowStatus}`)
    })
    return (await this.get(seq)) as InternalTicketRow
  }

  async setAssignees(actor: string, seq: string, usernames: string[]): Promise<InternalTicketRow> {
    await this.tx(async (c) => {
      await this.lock(c, seq)
      const { rows } = await c.query<{ username: string }>(
        `select username from internal_ticket_assignee where ticket_seq = $1 order by username`,
        [seq],
      )
      const before = rows.map((r) => r.username)
      const want = [...new Set(usernames)]
      const added = want.filter((u) => !before.includes(u))
      const dropped = before.filter((u) => !want.includes(u))
      const action = assignmentAction(added, dropped)
      if (action === '') return
      if (dropped.length > 0) {
        await c.query(
          `delete from internal_ticket_assignee where ticket_seq = $1 and username = any($2)`,
          [seq, dropped],
        )
      }
      for (const u of added) {
        await c.query(
          `insert into internal_ticket_assignee (ticket_seq, username) values ($1, $2)`,
          [seq, u],
        )
      }
      await this.log(c, seq, actor, action)
      await this.touch(c, seq)
    })
    return (await this.get(seq)) as InternalTicketRow
  }

  async addComment(actor: string, seq: string, text: string): Promise<InternalCommentRow> {
    const id = await this.tx(async (c) => {
      await this.lock(c, seq)
      const { rows } = await c.query<{ id: string }>(
        `insert into internal_ticket_comment (ticket_seq, author, text) values ($1, $2, $3)
         returning id::text as id`,
        [seq, actor, text],
      )
      await this.touch(c, seq)
      return rows[0].id
    })
    const all = await this.comments(seq)
    return all.find((r) => r.id === id) as InternalCommentRow
  }

  async comments(seq: string): Promise<InternalCommentRow[]> {
    if (!isNumeric(seq)) return []
    const { rows } = await (
      await this.db()
    ).query<Omit<InternalCommentRow, 'attachments'>>(
      `select id::text as id, author, text, ${TS('created_at')} as at
       from internal_ticket_comment where ticket_seq = $1 order by internal_ticket_comment.id`,
      [seq],
    )
    const files = await (
      await this.db()
    ).query<InternalAttachmentMeta>(
      `select ${ATTACHMENT_META} from internal_ticket_attachment a
       where a.ticket_seq = $1 and a.comment_id is not null order by a.id`,
      [seq],
    )
    return rows.map((r) => ({
      ...r,
      attachments: files.rows.filter((f) => f.commentId === r.id),
    }))
  }

  // Every comment created on `dayKey` ('YYYY-MM-DD', a UTC day), newest first, with its subject.
  async commentsOnDay(
    dayKey: string,
  ): Promise<{ seq: string; subject: string; author: string; text: string; at: string }[]> {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dayKey)) return []
    const { rows } = await (
      await this.db()
    ).query(
      `select c.ticket_seq::text as seq, t.subject, c.author, c.text, ${TS('c.created_at')} as at
       from internal_ticket_comment c join internal_ticket t on t.seq = c.ticket_seq
       where to_char(c.created_at at time zone 'UTC', 'YYYY-MM-DD') = $1
       order by c.created_at desc, c.id desc`,
      [dayKey],
    )
    return rows
  }

  async activity(seq: string): Promise<InternalActivityRow[]> {
    if (!isNumeric(seq)) return []
    const { rows } = await (
      await this.db()
    ).query<InternalActivityRow>(
      `select id::text as id, actor, action, ${TS('created_at')} as at
       from internal_ticket_activity where ticket_seq = $1
       order by internal_ticket_activity.id`,
      [seq],
    )
    return rows
  }

  async addAttachment(
    actor: string,
    seq: string,
    file: AttachmentUpload,
    commentId?: string,
  ): Promise<InternalAttachmentMeta> {
    const size = file.content.byteLength
    const problems = validateAttachments([{ fileName: file.fileName, size }])
    if (problems.length > 0) {
      throw new BadRequestException(`Attachment ${file.fileName} refused: ${problems[0].kind}`)
    }
    void actor // attachments have no activity row; the caller's comment or upload is the record
    const id = await this.tx(async (c) => {
      await this.lock(c, seq)
      if (commentId !== undefined) {
        const own = await c.query(
          `select 1 from internal_ticket_comment where id = $1 and ticket_seq = $2`,
          [isNumeric(commentId) ? commentId : null, seq],
        )
        if (own.rowCount === 0) throw new NotFoundException('Comment not found')
      }
      const { rows } = await c.query<{ id: string }>(
        `insert into internal_ticket_attachment
           (ticket_seq, comment_id, file_name, content_type, size, content)
         values ($1, $2, $3, $4, $5, $6) returning id::text as id`,
        [
          seq,
          commentId ?? null,
          file.fileName,
          file.contentType ?? null,
          size,
          Buffer.from(file.content),
        ],
      )
      await this.touch(c, seq)
      return rows[0].id
    })
    const { rows } = await (
      await this.db()
    ).query<InternalAttachmentMeta>(
      `select ${ATTACHMENT_META} from internal_ticket_attachment a where a.id = $1`,
      [id],
    )
    return rows[0]
  }

  async attachments(seq: string): Promise<InternalAttachmentMeta[]> {
    if (!isNumeric(seq)) return []
    const { rows } = await (
      await this.db()
    ).query<InternalAttachmentMeta>(
      `select ${ATTACHMENT_META} from internal_ticket_attachment a
       where a.ticket_seq = $1 and a.comment_id is null order by a.id`,
      [seq],
    )
    return rows
  }

  // Scoped by ticket: an attachment id that belongs to another ticket answers null, never its bytes.
  async readAttachment(
    seq: string,
    id: string,
  ): Promise<{ fileName: string; content: Uint8Array; contentType?: string } | null> {
    if (!isNumeric(seq) || !isNumeric(id)) return null
    const { rows } = await (
      await this.db()
    ).query<{
      fileName: string
      content: Buffer
      contentType: string | null
    }>(
      `select file_name as "fileName", content, content_type as "contentType"
       from internal_ticket_attachment where id = $1 and ticket_seq = $2`,
      [id, seq],
    )
    const r = rows[0]
    if (!r) return null
    return {
      fileName: r.fileName,
      content: new Uint8Array(r.content),
      ...(r.contentType ? { contentType: r.contentType } : {}),
    }
  }

  private async tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await (await this.db()).connect()
    try {
      await c.query('begin')
      const out = await fn(c)
      await c.query('commit')
      return out
    } catch (err) {
      await c.query('rollback').catch(() => undefined)
      throw err
    } finally {
      c.release()
    }
  }

  // Row lock for the read-compare-write; also the one place an unknown seq becomes a 404.
  private async lock(c: PoolClient, seq: string): Promise<Record<string, string>> {
    const { rows } = isNumeric(seq)
      ? await c.query<Record<string, string>>(
          `select * from internal_ticket where seq = $1 for update`,
          [seq],
        )
      : { rows: [] }
    if (!rows[0]) throw new NotFoundException(`Ticket ${seq} not found`)
    return rows[0]
  }

  private async touch(c: PoolClient, seq: string): Promise<void> {
    await c.query(`update internal_ticket set modified_at = now() where seq = $1`, [seq])
  }

  private async log(c: PoolClient, seq: string, actor: string, action: string): Promise<void> {
    await c.query(
      `insert into internal_ticket_activity (ticket_seq, actor, action) values ($1, $2, $3)`,
      [seq, actor, action],
    )
  }
}

const clip = (v: string): string =>
  v.length > MAX_ACTIVITY_VALUE ? `${v.slice(0, MAX_ACTIVITY_VALUE)}…` : v
