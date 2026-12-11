import type { Pool } from 'pg'
import type { ArtifactRead } from '../../sto/artifact.store'

// The Run context an external Effector runs in (PKD shared/effect.ts): EffectRequest carries no Run,
// so EXT.drain merges `params.run` ({ ticket, repo, repos, targetBranch }) and, for an onHold Effect,
// `params.hold` ({ id, reason, question }) at execution time, and loads the `from` Artifact body.
// Server-side data only (K-130): the context is written over whatever the declared params hold.

export interface EffectRow {
  run_id: string
  subject_kind: string
  subject_id: string
  artifact_hash: string
  payload: Record<string, unknown>
}

export interface EffectContext {
  params: Record<string, unknown> // { run, hold? }
  artifact: { hash: string; type: string; body: unknown } | null
}

export type EffectContextLoader = (r: EffectRow) => Promise<EffectContext>

export const EXT_EFFECT_CONTEXT = 'EXT_EFFECT_CONTEXT'

// The integration branch per repo (old REQ-0038 WORKFLOW_TARGET_REF_MAP: {"<repo>": "<ref>", "*": "<ref>"}),
// default 'develop' as before.
export const DEFAULT_TARGET_REF = 'develop'
export function targetRefOf(raw: string | undefined, repo: string): string {
  let map: Record<string, unknown> = {}
  try {
    const parsed: unknown = raw ? JSON.parse(raw) : {}
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed))
      map = parsed as Record<string, unknown>
  } catch {
    // malformed map: the default for every repo
  }
  const pick = (k: string) =>
    Object.hasOwn(map, k) && typeof map[k] === 'string' ? (map[k] as string) : null
  return pick(repo) ?? pick('*') ?? DEFAULT_TARGET_REF
}

// The question an onHold Effect asks: the Hold's open questions, else its error text.
export function holdQuestion(evidence: Record<string, unknown>): string | null {
  const qs = Array.isArray(evidence.questions)
    ? (evidence.questions as Array<{ text?: unknown }>)
    : []
  const texts = qs.map((q) => (typeof q.text === 'string' ? q.text : '')).filter(Boolean)
  if (texts.length) return texts.join('\n\n')
  const err = evidence.error as { raw?: unknown } | undefined
  return typeof err?.raw === 'string' ? err.raw : null
}

export function effectContextLoader(
  pool: Pool,
  artifacts: { artifactReadView(runId: string): Pick<ArtifactRead, 'readBody'> } | null,
  targetRefMap: string | undefined,
): EffectContextLoader {
  return async (r) => {
    const params: Record<string, unknown> = {}
    const { rows } = await pool.query<{ ticket_ref: string; repo: string; repos: unknown }>(
      `select r.ticket_ref, r.repo, p.repos from run r left join plan p on p.id = r.plan_id where r.id = $1`,
      [r.run_id],
    )
    const run = rows[0]
    if (run) {
      const repos = Array.isArray(run.repos)
        ? (run.repos as unknown[]).filter((x): x is string => typeof x === 'string')
        : []
      params.run = {
        ticket: run.ticket_ref,
        repo: run.repo,
        repos: repos.length ? repos : [run.repo],
        targetBranch: targetRefOf(targetRefMap, run.repo),
      }
    }
    // ENG keys an onHold Effect by the new Hold (artifact_hash = hold id, ENG holdPlan G-08).
    const when = r.payload.when
    if (when && typeof when === 'object' && 'onHold' in when && r.artifact_hash) {
      const { rows: hs } = await pool.query<{
        id: string
        reason: string
        evidence: Record<string, unknown>
      }>(`select id, reason, evidence from hold where id::text = $1 and run_id = $2`, [
        r.artifact_hash,
        r.run_id,
      ])
      if (hs[0])
        params.hold = { id: hs[0].id, reason: hs[0].reason, question: holdQuestion(hs[0].evidence) }
    }
    return { params, artifact: await loadArtifact(pool, artifacts, r) }
  }
}

// The `from` Artifact (payload.from {station, type}, artifact_hash = its sha256), this Run's or its plan
// lead's, through STO's hash-checked read view. Absent → null (the Effector says what it misses).
async function loadArtifact(
  pool: Pool,
  artifacts: { artifactReadView(runId: string): Pick<ArtifactRead, 'readBody'> } | null,
  r: EffectRow,
): Promise<EffectContext['artifact']> {
  const from = r.payload.from as { type?: unknown } | null | undefined
  if (!artifacts || !from || typeof from.type !== 'string' || !r.artifact_hash) return null
  const { rows } = await pool.query<{ id: string }>(
    `select a.id from artifact a
      where a.sha256 = $2 and a.state = 'stored'
        and (a.run_id = $1 or a.run_id = (select p.lead_run_id from plan p join run x on x.plan_id = p.id where x.id = $1))
      order by (a.type = $3) desc, a.created_at desc limit 1`,
    [r.run_id, r.artifact_hash, from.type],
  )
  if (!rows[0]) return null
  const body = await artifacts
    .artifactReadView(r.run_id)
    .readBody({ id: rows[0].id, hash: r.artifact_hash })
  // An I/O failure is not "no Artifact": throw, the drainer confirms and retries (never a blind write).
  if (body.kind === 'failed') throw new Error(`artifact ${rows[0].id}: ${body.evidence.error}`)
  if (body.kind === 'absent') return null
  return { hash: r.artifact_hash, type: from.type, body: body.value }
}
