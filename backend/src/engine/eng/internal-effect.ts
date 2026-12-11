import type { ArtifactStore } from '../../edges/sto/artifact.store'
import type { LedgerStore } from '../../edges/sto/ledger.store'
import type { PluginHost } from '../../visit/ph'
import type { EffectRequest, JsonValue, LedgerWritePort, PluginId } from '../../visit/ph/sdk'
import type { ResolvedEffect, ResolvedWorkflow } from '../wfr/resolved'
import { SCHEMA_VERSION, type RunRow } from './eng.types'
import { idemKeyOf, InTxEffectFailed, InTxVersionMismatch } from './move-plan'
import { syncPlanRepos, writePlan } from './plan-store'
import type { Queryable } from '../shell'

// An internal Effect (target internal: it writes only STO/ENG-owned records) run through PH with the
// `ledger.write` port (PH sdk LedgerWritePort) bound to the caller's transaction (STO in-tx writer, D-01).
// ENG runs it at move step 5 (onFail retry, EI-8) and from its own outbox consumer (onFail escalate, §5.4).

export type { LedgerWritePort }

const PLAN_LEDGER = 'plan'
const REPO_SET_LEDGER = 'repo-set'
const DEFAULT_KEY = ['repo', 'ticket']

export function ledgerWritePort(a: {
  ledger: LedgerStore
  tx: Queryable
  v: ResolvedWorkflow
  run: Pick<RunRow, 'id' | 'ticket_ref' | 'repo'>
  effectName: string
  idemKey: string
  writerStation: string
  multiRepo: boolean
}): LedgerWritePort {
  return {
    async write(w) {
      if (w.ledger === PLAN_LEDGER) {
        if (a.effectName !== a.v.multiRepo?.createdBy)
          throw new Error(
            `Effect ${a.effectName} is not multiRepo.createdBy; the Plan is written only by it (EI-14)`,
          )
        return writePlan(a.tx, {
          run: a.run,
          v: a.v,
          multiRepo: a.multiRepo,
          payload: w.payload as never,
          expect: w.expect,
        })
      }
      const reserved = w.ledger === REPO_SET_LEDGER
      if (reserved && a.effectName !== a.v.multiRepo?.repoSetBy) {
        throw new Error(
          `Effect ${a.effectName} is not multiRepo.repoSetBy; the repository set is written only by it (K-281)`,
        )
      }
      const decl = a.v.stations.flatMap((s) => s.ledgers ?? []).find((l) => l.name === w.ledger)
      if (!decl && !reserved)
        throw new Error(`ledger ${w.ledger} is not declared in ${a.v.ref.name}@${a.v.ref.version}`)
      const cols = decl?.key ?? DEFAULT_KEY
      const key = cols
        .map((c) => {
          const v = c === 'repo' ? a.run.repo : c === 'ticket' ? a.run.ticket_ref : w.keyParts[c]
          if (v === undefined || v === '')
            throw new Error(`ledger ${w.ledger}: key column ${c} has no value`)
          return v
        })
        .join('/')
      let expect: number | 'absent'
      if (w.expect === null) {
        const { rows } = await a.tx.query<{ version: number }>(
          `select version from ledger_entry where ledger = $1 and key = $2`,
          [w.ledger, key],
        )
        expect = rows[0]?.version ?? 'absent'
      } else expect = w.expect === 'absent' ? 'absent' : Number(w.expect)
      const r = await a.ledger.writeLedger(a.tx, {
        ledger: w.ledger,
        key,
        payload: w.payload,
        schemaVersion: w.schemaVersion ?? SCHEMA_VERSION,
        expect,
        writerStation: a.writerStation,
        writers: reserved ? [a.writerStation] : (decl?.writers ?? []),
        effectIdemKey: a.idemKey,
        runId: a.run.id,
        ticketRef: a.run.ticket_ref,
      })
      if (r.outcome === 'version-mismatch')
        return {
          outcome: 'version-mismatch',
          current: r.current ? { version: r.current.version } : null,
        }
      if (reserved) {
        const repos = (w.payload as { repos?: unknown })?.repos
        if (Array.isArray(repos)) await syncPlanRepos(a.tx, a.run.id, repos.map(String))
      }
      return { outcome: 'written', key, version: r.version }
    },
  }
}

export async function runInternalEffect(a: {
  ph: PluginHost
  ledger: LedgerStore
  tx: Queryable
  v: ResolvedWorkflow
  run: Pick<RunRow, 'id' | 'ticket_ref' | 'plan_id' | 'repo'>
  effect: ResolvedEffect
  entryKey: string
  artifactHash: string
  writerStation: string
  multiRepo: boolean
  artifact?: { hash: string; type: string; body: JsonValue } | null
  params?: Record<string, unknown>
  conclusion?: EffectRequest['conclusion']
}): Promise<void> {
  const idem = idemKeyOf({
    subjectKind: 'run',
    subjectId: a.run.id,
    entryKey: a.entryKey,
    effectName: a.effect.name,
    artifactHash: a.artifactHash,
  })
  const port = ledgerWritePort({
    ledger: a.ledger,
    tx: a.tx,
    v: a.v,
    run: a.run,
    effectName: a.effect.name,
    idemKey: idem,
    writerStation: a.writerStation,
    multiRepo: a.multiRepo,
  })
  const { rows } = await a.tx.query<{ t: string }>(
    `select to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as t`,
  )
  const call = (expectVersion: string | null) => {
    const req: EffectRequest = {
      meta: {
        runId: a.run.id,
        entryKey: a.entryKey,
        attemptId: null,
        correlationId: `${a.run.id}/${a.entryKey}`,
        now: rows[0].t,
      },
      idempotencyKey: idem,
      subject: { runId: a.run.id, planId: a.run.plan_id },
      entryKey: a.entryKey,
      conclusion: a.conclusion ?? null,
      artifact: (a.artifact ?? null) as EffectRequest['artifact'],
      params: { ...(a.effect.effector.params ?? {}), ...(a.params ?? {}) } as JsonValue,
      expectVersion,
      deadline: new Date(Date.parse(rows[0].t) + 5000).toISOString(),
      signal: AbortSignal.timeout(5000),
    }
    return a.ph.invokeEffector(a.effect.effector.plugin as PluginId, req, {
      ledgerWrite: port,
      ledgerRead: a.ledger.ledgerReadView(),
    })
  }
  let out = await call(null)
  // fix-2 I-20 / K-374: recompute against the returned version once in the same tx; a second mismatch aborts uncounted.
  if (out.kind === 'expectMismatch') {
    out = await call(out.observed)
    if (out.kind === 'expectMismatch') throw new InTxVersionMismatch(a.effect.name)
  }
  if (out.kind === 'done') return
  const msg =
    out.kind === 'refused'
      ? out.message
      : out.kind === 'unknown'
        ? out.detail.message
        : `${out.reason}: ${out.detail.message}`
  throw new InTxEffectFailed(a.effect.name, msg)
}

/** The `from` Artifact body an internal Effect writes from (EffectRequest.artifact), by Run and hash. */
export async function loadArtifact(
  tx: Queryable,
  store: ArtifactStore,
  runId: string,
  type: string,
  hash: string,
): Promise<{ hash: string; type: string; body: JsonValue } | null> {
  const { rows } = await tx.query<{ id: string }>(
    `select a.id from artifact a
      where a.sha256 = $2 and a.state = 'stored'
        and (a.run_id = $1 or a.run_id = (select p.lead_run_id from plan p join run r on r.plan_id = p.id where r.id = $1))
      order by (a.type = $3) desc, a.created_at desc limit 1`,
    [runId, hash, type],
  )
  if (!rows[0]) return null
  const got = await store.get(rows[0].id)
  if (got.kind !== 'content') return null
  const chunks: Buffer[] = []
  for await (const c of got.stream) chunks.push(Buffer.from(c as Buffer))
  const text = Buffer.concat(chunks).toString('utf8')
  let body: JsonValue
  try {
    body = JSON.parse(text) as JsonValue
  } catch {
    body = text
  }
  return { hash, type, body }
}
