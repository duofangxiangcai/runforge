import { registerPlugin } from '../../../visit/ph/catalogue'
import type {
  ConfirmResult,
  EffectorManifest,
  EffectorPlugin,
  EffectRequest,
  EffectResult,
  JsonValue,
  PluginId,
  WritePortName,
} from '../../../visit/ph/sdk'
import type { GitHostPort, MrRef } from '../ports/gitlab/git-host.port'
import type { NotifyPort } from '../ports/notify/notify.port'
import type { TicketPort } from '../ports/ticket/ticket.port'
import {
  EXT_REASON_CLASS,
  HOLD_AT_ONCE_REASONS,
  type PortRead,
  type WriteContext,
  type WriteOutcome,
} from '../ports/types'

// EXT's business-neutral Effectors (EXT §4.5, §4.7 `external` / `notification`): ticket status projection,
// ticket and MR comments, MR publish / merge / close / update, notify. Hosted by PH like any pack
// plugin, invoked only by EXT.drain; every write goes through an EXT port (bot identity, marker,
// local scope check) and every write op has a confirm read, so the drainer settles an unknown result
// by read-back (K-222). Idempotent per key: a repeat with the same idempotency key finds its own marker
// (comments: read before write) or a port that answers "already so" (close / update / undraft / merge),
// and never repeats the side effect.
//
// Run context: `params.run` ({ ticket, repo, repos, targetBranch }) and `params.hold` are merged in by
// EXT.drain (effect-context.ts), the same contract the PKD Effectors read.

type TicketWrite = Pick<TicketPort, 'projectStatus' | 'comment' | 'confirm'>
type GitWrite = Pick<
  GitHostPort,
  'publishMr' | 'merge' | 'closeMr' | 'updateMr' | 'comment' | 'confirm'
>
type NotifySend = Pick<NotifyPort, 'deliver'>

const OWNER = 'ext'
const PERMANENT = 'external-permanent'

function manifest(
  name: string,
  describe: string,
  ports: WritePortName[],
  opts: { confirm?: boolean; expect?: boolean } = {},
): EffectorManifest {
  return {
    id: `core/effector/${name}` as PluginId,
    slot: 'Effector',
    contractMajor: 1,
    owner: OWNER,
    describe,
    failureReasons: [
      {
        name: PERMANENT,
        persistence: 'permanent',
        failureClass: 'config',
        counter: null,
        describe:
          'The external system refused the write for a lasting reason (unconfigured, malformed, not found)',
      },
    ],
    ports,
    confirm: opts.confirm ?? true,
    expect: opts.expect ?? false,
  }
}

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {}
const text = (v: unknown): string | undefined =>
  typeof v === 'string' && v.length > 0 ? v : undefined
const params = (req: EffectRequest) => obj(req.params)

export interface RunCtx {
  ticket: string
  repo: string
  repos: string[]
  targetBranch?: string
  sourceBranch?: string
  title?: string
}

export function runOf(req: EffectRequest): RunCtx | null {
  const r = obj(params(req).run)
  const ticket = text(r.ticket) ?? text(obj(r.ticket).key)
  const repo = text(r.repo)
  if (!ticket || !repo) return null
  const repos = Array.isArray(r.repos)
    ? r.repos.filter((x): x is string => typeof x === 'string')
    : []
  return {
    ticket,
    repo,
    repos: repos.length ? repos : [repo],
    targetBranch: text(r.targetBranch),
    sourceBranch: text(r.sourceBranch),
    title: text(r.title),
  }
}

const noRun = (): EffectResult => ({
  kind: 'failed',
  reason: 'scope-refused',
  detail: { message: 'params.run (ticket, repo) missing: the Effect cannot name its target' },
})

function wctx(req: EffectRequest, run: RunCtx | null, refPatterns: string[] = []): WriteContext {
  return {
    idempotencyKey: req.idempotencyKey,
    ...(req.expectVersion ? { expect: req.expectVersion } : {}),
    scope: {
      repositories: run?.repos ?? [],
      refPatterns,
      ...(req.subject.planId ? { planId: req.subject.planId } : {}),
    },
    correlation: {
      ...(req.subject.runId ? { runId: req.subject.runId } : {}),
      entryKey: req.entryKey,
    },
    deadline: req.deadline as WriteContext['deadline'],
    signal: req.signal,
  }
}

// EXT §4.4 order: credential / scope / hook → the standard scope-refused (holdAtOnce, the drainer
// reads detail.data.reason); transient → the standard transient (effect-retry); the rest permanent.
export function fromWrite<T>(o: WriteOutcome<T>, ref: (v: T) => string): EffectResult {
  switch (o.kind) {
    case 'applied':
      return {
        kind: 'done',
        externalRef: ref(o.value),
        ...(o.externalVersion ? { version: o.externalVersion } : {}),
      }
    case 'version-mismatch':
      return { kind: 'expectMismatch', observed: o.current }
    case 'refused':
      return {
        kind: 'refused',
        message: o.verbatim,
        needsRebase: o.needsRebase,
        ...(o.reason ? { reason: o.reason } : {}),
      }
    case 'unknown':
      return { kind: 'unknown', detail: { message: o.evidence.error } }
  }
  const detail = { message: o.evidence.error, raw: o.reason, data: { reason: o.reason } }
  if (HOLD_AT_ONCE_REASONS.has(o.reason)) return { kind: 'failed', reason: 'scope-refused', detail }
  if (EXT_REASON_CLASS[o.reason]?.durability === 'transient')
    return { kind: 'failed', reason: 'transient', detail }
  return { kind: 'failed', reason: PERMANENT, detail }
}

export function fromConfirm(
  r: PortRead<{ applied: boolean; value?: unknown }>,
  ref: string,
): ConfirmResult {
  if (r.kind === 'content')
    return r.value.applied ? { kind: 'applied', externalRef: ref } : { kind: 'notApplied' }
  if (r.kind === 'absent') return { kind: 'notApplied' }
  return { kind: 'unreadable', detail: { message: r.evidence.error, raw: r.reason } }
}

// The MR an Effect acts on: its `from` Artifact ({ project?, iid, headSha? }), else `params.mr`;
// project defaults to the Run's repo.
export function mrOf(
  req: EffectRequest,
  run: RunCtx | null,
): (MrRef & { headSha: string | null }) | null {
  const b = obj(req.artifact?.body ?? params(req).mr)
  if (typeof b.iid !== 'number') return null
  const project = text(b.project) ?? run?.repo
  return project ? { project, iid: b.iid, headSha: text(b.headSha) ?? null } : null
}
const noMr = (): EffectResult => ({
  kind: 'failed',
  reason: 'scope-refused',
  detail: { message: 'the Effect names no MR (from Artifact or params.mr)' },
})
const mrRefString = (m: MrRef) => `${m.project}!${m.iid}`

// ---------------------------------------------------------------- ticket

// ENG's projection row ({ projection: { ticketRef, state, round } }, ENG §5.2); monotone per ticket in
// the port (older round / same state → applied, skipped). Read-back: ticket status == projected state.
export const TICKET_PROJECTION: EffectorPlugin = registerPlugin({
  manifest: manifest(
    'ticket-projection',
    'Project the Run state onto the ticket status (monotone per ticket)',
    ['ticket.write'],
  ),
  async apply(req, ports) {
    const p = projectionOf(req)
    if (!p)
      return {
        kind: 'failed',
        reason: 'scope-refused',
        detail: { message: 'params.projection (ticketRef, state, round) missing' },
      }
    const o = await (ports['ticket.write'] as TicketWrite).projectStatus(
      p.ticketRef,
      { state: p.state, round: p.round },
      wctx(req, runOf(req)),
    )
    return fromWrite(
      o,
      (v) => `ticket:${p.ticketRef}:${p.state}${v?.skipped ? `:${v.skipped}` : ''}`,
    )
  },
  async confirm(req, ports) {
    const p = projectionOf(req)
    if (!p) return { kind: 'unreadable', detail: { message: 'params.projection missing' } }
    const r = await (ports['ticket.write'] as TicketWrite).confirm(
      { kind: 'projectStatus', ref: p.ticketRef, state: p.state },
      wctx(req, runOf(req)),
    )
    return fromConfirm(r, `ticket:${p.ticketRef}:${p.state}`)
  },
})

function projectionOf(
  req: EffectRequest,
): { ticketRef: string; state: string; round: number } | null {
  const p = obj(params(req).projection)
  const ticketRef = text(p.ticketRef) ?? runOf(req)?.ticket
  const state = text(p.state)
  return ticketRef && state && typeof p.round === 'number'
    ? { ticketRef, state, round: p.round }
    : null
}

// `params.body`, else the Hold's question (onHold), else nothing to say.
function commentBody(req: EffectRequest): string | null {
  const p = params(req)
  return text(p.body) ?? text(obj(p.hold).question) ?? null
}

export const TICKET_COMMENT: EffectorPlugin = registerPlugin({
  manifest: manifest(
    'ticket-comment',
    'Comment on the Run ticket (params.body or the Hold question)',
    ['ticket.write'],
  ),
  async apply(req, ports) {
    const run = runOf(req)
    if (!run) return noRun()
    const body = commentBody(req)
    if (!body)
      return {
        kind: 'refused',
        message: 'nothing to comment (no params.body, no Hold question)',
        needsRebase: false,
      }
    const port = ports['ticket.write'] as TicketWrite
    // Read before write: a repeat finds its own marker and comments nothing (POST is not idempotent).
    const seen = fromConfirm(
      await port.confirm({ kind: 'comment', ref: run.ticket }, wctx(req, run)),
      `ticket:${run.ticket}:comment`,
    )
    if (seen.kind === 'applied') return { kind: 'done', externalRef: seen.externalRef }
    if (seen.kind === 'unreadable')
      return { kind: 'failed', reason: 'transient', detail: seen.detail }
    const o = await port.comment(run.ticket, body, wctx(req, run))
    return fromWrite(
      o,
      (v) => `ticket:${run.ticket}:comment:${v.commentId || req.idempotencyKey.slice(0, 20)}`,
    )
  },
  async confirm(req, ports) {
    const run = runOf(req)
    if (!run) return { kind: 'unreadable', detail: { message: 'params.run missing' } }
    return fromConfirm(
      await (ports['ticket.write'] as TicketWrite).confirm(
        { kind: 'comment', ref: run.ticket },
        wctx(req, run),
      ),
      `ticket:${run.ticket}:comment`,
    )
  },
})

// ---------------------------------------------------------------- merge requests

export const MR_COMMENT: EffectorPlugin = registerPlugin({
  manifest: manifest('mr-comment', 'Comment on the Run MR (params.body)', ['gitHost.write']),
  async apply(req, ports) {
    const run = runOf(req)
    const mr = mrOf(req, run)
    if (!mr) return noMr()
    const body = commentBody(req)
    if (!body)
      return { kind: 'refused', message: 'nothing to comment (no params.body)', needsRebase: false }
    const port = ports['gitHost.write'] as GitWrite
    const seen = fromConfirm(
      await port.confirm({ kind: 'comment', ref: mr }, wctx(req, run)),
      mrRefString(mr),
    )
    if (seen.kind === 'applied') return { kind: 'done', externalRef: seen.externalRef }
    if (seen.kind === 'unreadable')
      return { kind: 'failed', reason: 'transient', detail: seen.detail }
    return fromWrite(
      await port.comment(mr, body, wctx(req, run)),
      (v) => `${mrRefString(mr)}#note_${v.noteId}`,
    )
  },
  async confirm(req, ports) {
    const run = runOf(req)
    const mr = mrOf(req, run)
    if (!mr) return { kind: 'unreadable', detail: { message: 'no MR' } }
    return fromConfirm(
      await (ports['gitHost.write'] as GitWrite).confirm(
        { kind: 'comment', ref: mr },
        wctx(req, run),
      ),
      mrRefString(mr),
    )
  },
})

// One MR per source branch (PI-8): GitLab refuses a second open one, and the port answers applied when
// that existing MR carries this key's marker.
function publishTarget(
  req: EffectRequest,
  run: RunCtx,
): { sourceBranch: string; targetBranch: string } | null {
  const p = params(req)
  const body = obj(req.artifact?.body)
  const sourceBranch =
    text(p.sourceBranch) ?? run.sourceBranch ?? text(body.ref) ?? text(body.sourceBranch)
  const targetBranch = text(p.targetBranch) ?? run.targetBranch
  return sourceBranch && targetBranch ? { sourceBranch, targetBranch } : null
}

export const MR_PUBLISH: EffectorPlugin = registerPlugin({
  manifest: manifest('mr-publish', 'Open the Run MR (draft by default) from its source branch', [
    'gitHost.write',
  ]),
  async apply(req, ports) {
    const run = runOf(req)
    if (!run) return noRun()
    const t = publishTarget(req, run)
    if (!t)
      return {
        kind: 'failed',
        reason: 'scope-refused',
        detail: { message: 'no source or target branch for the MR' },
      }
    const p = params(req)
    const o = await (ports['gitHost.write'] as GitWrite).publishMr(
      {
        project: run.repo,
        sourceBranch: t.sourceBranch,
        targetBranch: t.targetBranch,
        title: text(p.title) ?? run.title ?? run.ticket,
        description: text(p.description) ?? `Ticket: ${run.ticket}`,
        draft: p.draft !== false,
        runId: req.subject.runId ?? '',
        ...(req.subject.planId ? { planId: req.subject.planId } : {}),
      },
      wctx(req, run, [t.sourceBranch]),
    )
    return fromWrite(o, mrRefString)
  },
  async confirm(req, ports) {
    const run = runOf(req)
    const t = run && publishTarget(req, run)
    if (!run || !t)
      return { kind: 'unreadable', detail: { message: 'params.run or source branch missing' } }
    const r = await (ports['gitHost.write'] as GitWrite).confirm(
      { kind: 'publishMr', project: run.repo, sourceBranch: t.sourceBranch },
      wctx(req, run, [t.sourceBranch]),
    )
    const found = r.kind === 'content' ? (r.value.value as MrRef | undefined) : undefined
    return fromConfirm(r, found ? mrRefString(found) : `${run.repo}:${t.sourceBranch}`)
  },
})

// Merge guarded by the bound head (`expect`, E3): never merges a head nobody judged.
export const MR_MERGE: EffectorPlugin = registerPlugin({
  manifest: manifest('mr-merge', 'Merge the Run MR at its bound head', ['gitHost.write'], {
    expect: true,
  }),
  async apply(req, ports) {
    const run = runOf(req)
    const mr = mrOf(req, run)
    if (!mr) return noMr()
    const expect = req.expectVersion ?? mr.headSha
    if (!expect)
      return { kind: 'refused', message: 'no bound head to merge at', needsRebase: false }
    const message = text(params(req).message)
    const o = await (ports['gitHost.write'] as GitWrite).merge(mr, {
      ...wctx(req, run),
      expect,
      ...(message ? { message } : {}),
    })
    return fromWrite(o, (v) => `${mrRefString(mr)}@${v.mergeSha}`)
  },
  async confirm(req, ports) {
    const run = runOf(req)
    const mr = mrOf(req, run)
    if (!mr) return { kind: 'unreadable', detail: { message: 'no MR' } }
    return fromConfirm(
      await (ports['gitHost.write'] as GitWrite).confirm(
        { kind: 'merge', ref: mr },
        wctx(req, run),
      ),
      mrRefString(mr),
    )
  },
})

export const MR_CLOSE: EffectorPlugin = registerPlugin({
  manifest: manifest('mr-close', 'Close the Run MR', ['gitHost.write']),
  async apply(req, ports) {
    const run = runOf(req)
    const mr = mrOf(req, run)
    if (!mr) return noMr()
    return fromWrite(await (ports['gitHost.write'] as GitWrite).closeMr(mr, wctx(req, run)), () =>
      mrRefString(mr),
    )
  },
  async confirm(req, ports) {
    const run = runOf(req)
    const mr = mrOf(req, run)
    if (!mr) return { kind: 'unreadable', detail: { message: 'no MR' } }
    return fromConfirm(
      await (ports['gitHost.write'] as GitWrite).confirm(
        { kind: 'closeMr', ref: mr },
        wctx(req, run),
      ),
      mrRefString(mr),
    )
  },
})

function mrPatch(req: EffectRequest): { title?: string; description?: string } {
  const p = params(req)
  return {
    ...(typeof p.title === 'string' ? { title: p.title } : {}),
    ...(typeof p.description === 'string' ? { description: p.description } : {}),
  }
}

export const MR_UPDATE: EffectorPlugin = registerPlugin({
  manifest: manifest(
    'mr-update',
    'Set the Run MR title / description (params.title, params.description)',
    ['gitHost.write'],
  ),
  async apply(req, ports) {
    const run = runOf(req)
    const mr = mrOf(req, run)
    if (!mr) return noMr()
    return fromWrite(
      await (ports['gitHost.write'] as GitWrite).updateMr(mr, mrPatch(req), wctx(req, run)),
      () => mrRefString(mr),
    )
  },
  async confirm(req, ports) {
    const run = runOf(req)
    const mr = mrOf(req, run)
    if (!mr) return { kind: 'unreadable', detail: { message: 'no MR' } }
    return fromConfirm(
      await (ports['gitHost.write'] as GitWrite).confirm(
        { kind: 'updateMr', ref: mr, ...mrPatch(req) },
        wctx(req, run),
      ),
      mrRefString(mr),
    )
  },
})

// ---------------------------------------------------------------- notify

// NotifyPort (workbench inbox today, G-EXT-2). No confirm read: at least once, deduplicated by the
// channel on dedupeKey = idempotency key (EXT §4.5 table). Empty audience → AccountRole Admin (E8).
export const NOTIFY: EffectorPlugin = registerPlugin({
  manifest: manifest(
    'notify',
    'Notify principals through NotifyPort (params.audience, subject, body)',
    ['notify.send'],
    { confirm: false },
  ),
  async apply(req, ports) {
    const p = params(req)
    const given = Array.isArray(p.audience)
      ? p.audience.filter((x): x is string => typeof x === 'string' && x.length > 0)
      : []
    const run = runOf(req)
    const r = await (ports['notify.send'] as NotifySend).deliver(
      {
        audience: given.length ? given : ['role:Admin'],
        subject: text(p.subject) ?? `[workbench]${run ? ` ${run.ticket}` : ''}`,
        body: text(p.body) ?? text(obj(p.hold).question) ?? '',
        dedupeKey: req.idempotencyKey,
        ...(text(p.link) ? { link: text(p.link) } : {}),
      },
      {
        correlation: {
          ...(req.subject.runId ? { runId: req.subject.runId } : {}),
          entryKey: req.entryKey,
        },
        deadline: req.deadline as WriteContext['deadline'],
        signal: req.signal,
      },
    )
    if (r.kind === 'delivered')
      return { kind: 'done', externalRef: `notify:${r.channelMessageId ?? req.idempotencyKey}` }
    const detail = {
      message: r.evidence.error,
      ...(r.kind === 'permanent' ? { raw: r.reason, data: { reason: r.reason } as JsonValue } : {}),
    }
    return r.kind === 'transient'
      ? { kind: 'failed', reason: 'transient', detail }
      : { kind: 'failed', reason: PERMANENT, detail }
  },
})

export const EXT_EFFECTORS: EffectorPlugin[] = [
  TICKET_PROJECTION,
  TICKET_COMMENT,
  MR_COMMENT,
  MR_PUBLISH,
  MR_MERGE,
  MR_CLOSE,
  MR_UPDATE,
  NOTIFY,
]
