import type { ExternalEvidencePort } from '../../engine/hac/hac.ports'
import type { GitHostPort, MrRef } from '../ext/ports/gitlab/git-host.port'
import type { Queryable } from '../../engine/shell'

// HAC's ExternalEvidencePort (HAC §5.2 check 8, K-187), provided by CIO: a HumanGate declared
// `evidence: externalFact` is decided on the GitLab approval of the Run's MR, read fresh.
// Run → MR: the newest applied effect of the Run whose external ref is `<repo>!<iid>` (the
// publish-mr Effector's ref, in EXT.drain's effect_execution), else the newest open MR of the Run's
// repository whose source branch or title names the ticket. Then GitLab: MR head, last push
// (readMrActivity), approvals, and the head pipeline with CIO's own CiCause for that sha.
// A DB read and EXT port reads only: no call into HAC (the token is bound by name, FF-10).
//
// approvedAt: GitLab's approvals API carries no timestamp. An approval given after the last push
// (`approvedSinceLastPush`, from the MR's system notes) with the MR approved is reported as approved
// at the read time (`observedAt`), which is after the push by construction; none → null (stale).

export type ExternalEvidence =
  | {
      ok: true
      approvedAt: string | null
      approvers: string[]
      headPushedAt: string
      headPipeline?: { id: number; status: string }
      mr: MrRef & { headSha: string }
      ciCause?: string
    }
  | { ok: false; error: string }

export class CioExternalEvidence implements ExternalEvidencePort {
  constructor(
    private readonly pool: Queryable,
    private readonly git: Pick<
      GitHostPort,
      'readMr' | 'listMrs' | 'readApprovals' | 'readMrActivity' | 'readPipelines'
    >,
  ) {}

  async mrOf(runId: string): Promise<MrRef | { error: string }> {
    const run = await this.pool.query<{ repo: string; ticket_ref: string }>(
      `select repo, ticket_ref from run where id = $1`,
      [runId],
    )
    const r = run.rows[0]
    if (!r) return { error: `run ${runId} not found` }
    const eff = await this.pool
      .query<{ external_ref: string }>(
        `select external_ref from effect_execution
        where subject_id = $1 and state = 'done' and external_ref like $2
        order by finished_at desc nulls last, id desc limit 1`,
        [runId, `${r.repo}!%`],
      )
      .catch(() => ({ rows: [] as Array<{ external_ref: string }> }))
    const iid = Number(eff.rows[0]?.external_ref.slice(r.repo.length + 1))
    if (Number.isInteger(iid) && iid > 0) return { project: r.repo, iid }
    const list = await this.git.listMrs(
      r.repo,
      { state: 'opened' },
      { correlation: { runId }, fresh: true },
    )
    if (list.kind === 'failed') return { error: `listMrs ${list.reason}` }
    const t = r.ticket_ref.toLowerCase()
    const hit =
      list.kind === 'content'
        ? list.value
            .filter(
              (m) => m.sourceBranch.toLowerCase().includes(t) || m.title.toLowerCase().includes(t),
            )
            .sort((a, b) => b.iid - a.iid)[0]
        : undefined
    return hit
      ? { project: r.repo, iid: hit.iid }
      : { error: `no MR found for run ${runId} (${r.repo}, ${r.ticket_ref})` }
  }

  async read(req: { runId: string; entryKey: string; station: string }): Promise<ExternalEvidence> {
    const ref = await this.mrOf(req.runId)
    if ('error' in ref) return { ok: false, error: ref.error }
    const ctx = { correlation: { runId: req.runId, entryKey: req.entryKey }, fresh: true }
    const mr = await this.git.readMr(ref, ctx)
    if (mr.kind !== 'content')
      return { ok: false, error: `readMr ${mr.kind === 'failed' ? mr.reason : mr.why}` }
    const appr = await this.git.readApprovals(ref, ctx)
    if (appr.kind !== 'content')
      return {
        ok: false,
        error: `readApprovals ${appr.kind === 'failed' ? appr.reason : appr.why}`,
      }
    const act = await this.git.readMrActivity(ref, ctx)
    const headPushedAt =
      act.kind === 'content' && act.value.lastPushAt ? act.value.lastPushAt : mr.value.updatedAt
    const headSha = mr.value.headSha
    const approvedAt =
      appr.value.approved && appr.value.approvedSinceLastPush.length > 0 ? appr.observedAt : null
    const out: ExternalEvidence = {
      ok: true,
      approvedAt,
      approvers: appr.value.approvedSinceLastPush.length
        ? appr.value.approvedSinceLastPush
        : appr.value.approvedBy,
      headPushedAt,
      mr: { ...ref, headSha },
    }
    const cause = await this.pool.query<{ pipeline_id: string; cause: string }>(
      `select pipeline_id, cause from ci_cause_current where project = $1 and sha = $2 order by pipeline_id desc limit 1`,
      [ref.project, headSha],
    )
    const ps = await this.git.readPipelines(ref.project, { sha: headSha }, ctx)
    const head = ps.kind === 'content' ? [...ps.value].sort((a, b) => b.id - a.id)[0] : undefined
    if (head) out.headPipeline = { id: head.id, status: head.status }
    else if (cause.rows[0])
      out.headPipeline = { id: Number(cause.rows[0].pipeline_id), status: cause.rows[0].cause }
    if (cause.rows[0]) out.ciCause = cause.rows[0].cause
    return out
  }
}
