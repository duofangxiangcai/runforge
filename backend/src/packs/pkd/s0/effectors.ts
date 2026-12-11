// Effectors registered with S0 (PKD §6.7): the generic Ledger writer every station uses, the repo
// set, and the two flow-level Effects (level-4 ticket comment, notify).
import type {
  EffectorManifest,
  EffectorPlugin,
  EffectRequest,
  EffectResult,
  JsonValue,
} from '../../../visit/ph/sdk'
import {
  actionRecord,
  fromConfirm,
  fromWrite,
  noRunContext,
  runContext,
  writeCtx,
} from '../../lib/effect'
import { isObj, manifestOf, str, strList } from '../../lib/plugin'
import type { LedgerWritePort, NotifyPortView, TicketWritePort } from '../shared/ports'
import type { SpecBundle } from './compiler'
import { releaseLedgerWrites } from '../s5/ledger'
import { docsLedgerWrites } from '../s6/ledger'

const m = (id: string) => manifestOf<EffectorManifest>(id)

export interface LedgerWrite {
  keyParts: Record<string, string>
  payload: JsonValue
}

/** What one Effect writes into `ledger`, from its Artifact, Conclusion, action record or params. */
export function ledgerWrites(ledger: string, req: EffectRequest): LedgerWrite[] {
  const body = req.artifact?.body
  const entry = isObj(req.params) ? req.params.entry : undefined
  const keyParts = (
    isObj(req.params) && isObj(req.params.keyParts) ? req.params.keyParts : {}
  ) as Record<string, string>
  switch (ledger) {
    case 'accepted-specs': {
      const set = body as unknown as SpecBundle | undefined
      if (!set?.specs) return []
      return [
        {
          keyParts: {},
          payload: {
            specs: set.specs.map((s) => ({
              id: s.id,
              version: s.version,
              bodyHash: s.bodyHash,
              body: s.body,
            })),
          },
        },
      ]
    }
    case 'completed-units': {
      const units = (isObj(body) && Array.isArray(body.units) ? body.units : []) as Array<
        Record<string, JsonValue>
      >
      return units
        .filter((u) => typeof u.key === 'string')
        .map((u) => ({
          keyParts: { unit: u.key as string },
          payload: {
            unit: u.key,
            paths: u.paths ?? [],
            dependsOn: u.dependsOn ?? [],
            entryKey: req.entryKey,
          },
        }))
    }
    case 'open-facts': {
      // K-324: every open question the plan raised is registered; none passes silently.
      const qs = req.conclusion?.questions ?? []
      const fromPlan = isObj(body) && isObj(body.plan) ? strList(body.plan.openFacts) : []
      return [
        ...qs.map((q) => ({
          keyParts: { fact: q.ref },
          payload: { question: q.title, detail: q.detail, source: q.source, status: 'open' },
        })),
        ...fromPlan.map((text, i) => ({
          keyParts: { fact: `plan-${i + 1}` },
          payload: { question: text, source: 'plan', status: 'open' },
        })),
      ]
    }
    // S5 / S6 Ledgers (P4-PKD-C): keyed by mergeSha + level, and by page.
    case 'release':
      return releaseLedgerWrites(req)
    case 'docs':
      return docsLedgerWrites(req)
    default: {
      const payload = entry ?? body ?? (actionRecord(req) as JsonValue | null)
      return payload === undefined || payload === null ? [] : [{ keyParts, payload }]
    }
  }
}

export const LEDGER_WRITE: EffectorPlugin = {
  manifest: m('pkd/effector/ledger-write'),
  async apply(req, ports) {
    const ledger = str(req.params, 'ledger')
    if (!ledger)
      return {
        kind: 'failed',
        reason: 'scope-refused',
        detail: { message: 'params.ledger missing' },
      }
    const port = ports['ledger.write'] as LedgerWritePort
    const writes = ledgerWrites(ledger, req)
    if (writes.length === 0) return { kind: 'done', externalRef: `${ledger}:nothing-to-write` }
    const station = str(req.params, 'station') ?? undefined
    const keys: string[] = []
    let version: number | undefined
    for (const w of writes) {
      const r = await port.write({
        ledger,
        ...(station ? { station } : {}),
        keyParts: w.keyParts,
        payload: w.payload,
        schemaVersion: 1,
        expect: writes.length === 1 ? req.expectVersion : null,
      })
      if (r.outcome === 'version-mismatch')
        return { kind: 'expectMismatch', observed: String(r.current?.version ?? 'absent') }
      keys.push(r.key)
      version = r.version
    }
    return {
      kind: 'done',
      externalRef: `${ledger}:${keys.join(',')}`,
      ...(writes.length === 1 && version !== undefined ? { version: String(version) } : {}),
    }
  },
}

// K-281 (fix-1 P-11): the repositories chosen at repo-set-gate, from the accept's action record.
export const REPO_SET: EffectorPlugin = {
  manifest: m('pkd/effector/repo-set'),
  async apply(req, ports) {
    const record = actionRecord(req)
    const chosen = strList(record?.chosenArtifacts)
    if (chosen.length === 0)
      return {
        kind: 'failed',
        reason: 'scope-refused',
        detail: { message: 'the action record names no chosen repository' },
      }
    const r = await (ports['ledger.write'] as LedgerWritePort).write({
      ledger: 'repo-set',
      keyParts: {},
      payload: { repos: chosen, decidedBy: (record?.actor ?? null) as JsonValue },
      schemaVersion: 1,
      expect: req.expectVersion,
    })
    return r.outcome === 'written'
      ? { kind: 'done', externalRef: `repo-set:${r.key}`, version: String(r.version) }
      : { kind: 'expectMismatch', observed: String(r.current?.version ?? 'absent') }
  },
}

const clarificationBody = (req: EffectRequest): string => {
  const hold = isObj(req.params) && isObj(req.params.hold) ? req.params.hold : {}
  const q =
    typeof hold.question === 'string' ? hold.question : 'The workbench needs an answer to continue.'
  return `The workbench is waiting for a clarification on this ticket.\n\n${q}\n\nPlease answer in a comment on this ticket.`
}

// K-317: the level-4 question as a ticket comment; one per Hold (idempotency key = Hold id).
export const TICKET_COMMENT: EffectorPlugin = {
  manifest: m('pkd/effector/ticket-comment'),
  async apply(req, ports) {
    const run = runContext(req)
    if (!run) return noRunContext()
    const port = ports['ticket.write'] as TicketWritePort
    const o = await port.comment(run.ticket, clarificationBody(req), writeCtx(req, [run.repo]))
    return fromWrite(o, (v) => `ticket:${run.ticket}:comment:${v?.commentId ?? req.idempotencyKey}`)
  },
  async confirm(req, ports) {
    const run = runContext(req)
    if (!run) return { kind: 'unreadable', detail: { message: 'params.run missing' } }
    const r = await (ports['ticket.write'] as TicketWritePort).confirm(
      { kind: 'comment', ref: run.ticket },
      writeCtx(req, [run.repo]),
    )
    return fromConfirm(r, `ticket:${run.ticket}:comment`)
  },
}

const AUDIENCE: Record<string, string> = {
  ops: 'role:Operator',
  stationOwner: 'role:Developer',
  admin: 'role:Admin',
}

/** Who is told: `audienceByCause[cause]` (or `audience`), names mapped to principals. */
export function audienceOf(params: JsonValue): string[] {
  const p = isObj(params) ? params : {}
  const payload = isObj(p.payload) ? p.payload : {}
  const cause = typeof payload.cause === 'string' ? payload.cause : null
  const byCause = isObj(p.audienceByCause) && cause ? strList(p.audienceByCause[cause]) : []
  const names = byCause.length > 0 ? byCause : strList(p.audience)
  return [...new Set(names.map((n) => AUDIENCE[n] ?? n))]
}

// E7, E8: notifications; `onFail: ignore` in every declaration.
export const NOTIFY: EffectorPlugin = {
  manifest: m('pkd/effector/notify'),
  async apply(req, ports): Promise<EffectResult> {
    const audience = audienceOf(req.params)
    if (audience.length === 0) return { kind: 'done', externalRef: 'notify:no-audience' }
    const template = str(req.params, 'template') ?? 'notice'
    const payload = isObj(req.params) && isObj(req.params.payload) ? req.params.payload : {}
    const run = runContext(req)
    const r = await (ports['notify.send'] as NotifyPortView).deliver(
      {
        audience,
        subject: `[workbench] ${template}${run ? ` ${run.ticket}` : ''}`,
        body:
          Object.entries(payload)
            .map(([k, v]) => `${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
            .join('\n') || template,
        dedupeKey: req.idempotencyKey,
      },
      {
        correlation: { runId: req.subject.runId ?? undefined, entryKey: req.entryKey },
        deadline: req.deadline,
        signal: req.signal,
      },
    )
    if (r.kind === 'delivered') return { kind: 'done', externalRef: `notify:${req.idempotencyKey}` }
    if (r.kind === 'transient')
      return {
        kind: 'failed',
        reason: 'transient',
        detail: { message: r.evidence.error ?? 'notify transient' },
      }
    return { kind: 'refused', message: r.evidence.error ?? r.reason, needsRebase: false }
  },
}

export const S0_EFFECTORS: EffectorPlugin[] = [LEDGER_WRITE, REPO_SET, TICKET_COMMENT, NOTIFY]
