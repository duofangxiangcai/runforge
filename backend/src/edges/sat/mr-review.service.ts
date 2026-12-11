import { Logger } from '@nestjs/common'
import type { Pool } from 'pg'
import { errorMessage } from '../../core/util/error-message'
import type { ModelGateway } from '../../runtime/mgw/mgw.types'
import type { GitHostPort } from '../ext/ports/gitlab/git-host.port'
import { satModel } from './model'
import { composeReview, renderReviewBody } from './mr-review/compose'
import { guardDiff } from './mr-review/diff-ceiling'
import { composeReviewWithModel } from './mr-review/model-review'
import type { MrSnapshot, ReviewNote } from './mr-review/review-shape'
import type { SatConfig } from './sat.types'
import type { SatSwitches, SourceHealth } from './switches.service'

// AI MR review (SAT §1 `mr-review`, inv 4): keyed by (project, mrIid, headSha), a new head is a new
// review, no Run id anywhere. Copied from the old mr-review worker (mr-review.service.ts): same
// diff ceiling, same deterministic sensitivity escalation, model review with deterministic
// fallback. Changes: the model call goes through MGW (purpose `mr-review`), GitLab through EXT
// GitHostPort, the claim is the mr_review primary key (not an in-memory claim), the one write is
// GitHostPort.comment (no inline discussions, no label: the port has neither).

export type MrReviewOutcome =
  | { status: 'posted' | 'escalated'; noteId: number | null }
  | { status: 'skipped'; reason: string }
  | { status: 'refused'; why: 'switch-off' | 'shed' | 'rate-limited' | 'duplicate' }
  | { status: 'failed'; reason: string }

const RETAKE_AFTER_MIN = 15
const CTX = { correlation: {} }

export class MrReviewService {
  private readonly log = new Logger('sat.mr-review')

  constructor(
    private readonly pool: Pool,
    private readonly switches: SatSwitches,
    private readonly sources: SourceHealth,
    private readonly gw: Pick<ModelGateway, 'call'> | null,
    private readonly git: Pick<GitHostPort, 'readMr' | 'listMrs' | 'compare' | 'comment'> | null,
    private readonly cfg: SatConfig['mrReview'],
  ) {}

  /** Idempotent per head: a second call for the same head is `duplicate` and writes nothing. */
  async onHead(project: string, mrIid: number, headSha: string): Promise<MrReviewOutcome> {
    const g = await this.switches.gate('mr-review')
    if (!g.open) return { status: 'refused', why: g.why }
    if (!this.git) return { status: 'failed', reason: 'gitHost port unconfigured' }
    const recent = await this.pool.query<{ n: number }>(
      `select count(*)::int as n from mr_review where project = $1 and state in ('posted','escalated','reviewing')
          and created_at > now() - interval '1 hour'`,
      [project],
    )
    if ((recent.rows[0]?.n ?? 0) >= this.cfg.maxPerHourPerProject)
      return { status: 'refused', why: 'rate-limited' }
    const claim = await this.pool.query(
      `insert into mr_review (project, mr_iid, head_sha, state) values ($1, $2, $3, 'reviewing')
       on conflict (project, mr_iid, head_sha) do update set state = 'reviewing', created_at = now(), reason = null
         where mr_review.state = 'failed'
            or (mr_review.state = 'reviewing' and mr_review.created_at < now() - make_interval(mins => $4))
       returning head_sha`,
      [project, mrIid, headSha, RETAKE_AFTER_MIN],
    )
    if (claim.rowCount === 0) return { status: 'refused', why: 'duplicate' }
    try {
      const out = await this.review(project, mrIid, headSha)
      await this.record(project, mrIid, headSha, out)
      return out
    } catch (err) {
      const out: MrReviewOutcome = { status: 'failed', reason: errorMessage(err) }
      await this.record(project, mrIid, headSha, out)
      return out
    }
  }

  private async review(
    project: string,
    iid: number,
    headSha: string,
  ): Promise<MrReviewOutcome & { usageLogId?: string }> {
    const git = this.git!
    const mr = await git.readMr({ project, iid }, CTX)
    if (mr.kind === 'failed') {
      await this.sources.failed('mr-review', mr.reason)
      return { status: 'failed', reason: mr.reason }
    }
    await this.sources.ok('mr-review')
    if (mr.kind === 'absent')
      return { status: 'skipped', reason: `MR not found: ${project}!${iid}` }
    const m = mr.value
    if (m.state !== 'opened') return { status: 'skipped', reason: `not open (${m.state})` }
    if (m.draft) return { status: 'skipped', reason: 'draft' }
    if (m.headSha !== headSha) return { status: 'skipped', reason: `head moved to ${m.headSha}` }
    const cmp = await git.compare(project, m.targetBranch, headSha, CTX)
    if (cmp.kind !== 'content')
      return { status: 'failed', reason: cmp.kind === 'failed' ? cmp.reason : 'diff absent' }
    const snapshot: MrSnapshot = {
      project,
      iid: String(iid),
      title: m.title,
      author: m.author ?? 'unknown',
      state: 'opened',
      draft: false,
      headSha,
      changedFiles: cmp.value.files.map((f) => ({
        path: f.path,
        diff: f.patch ?? `(diff collapsed: +${f.added} / -${f.removed})`,
      })),
    }
    const guard = guardDiff(snapshot.changedFiles)
    if (guard.kind === 'skipped') return { status: 'skipped', reason: guard.reason }
    let usageLogId: string | undefined
    let note: ReviewNote
    try {
      note = await composeReviewWithModel(
        snapshot,
        guard.files,
        guard.reason,
        async (system, user) => {
          const r = await satModel(this.gw, 'mr-review', { system, user, maxOutputTokens: 2000 })
          if (!r.ok) throw new Error(`gateway refused: ${r.refusal}`)
          usageLogId = r.usageLogId
          return r.text
        },
      )
    } catch (err) {
      this.log.warn(
        `model review of ${project}!${iid} failed, deterministic review: ${errorMessage(err)}`,
      )
      note = composeReview(snapshot, guard.files, guard.reason)
    }
    // A truncated diff fails closed: the dropped files were never classified.
    if (guard.kind === 'truncated') note = { ...note, escalate: true }
    const key = `sat-mr-review:${project}!${iid}@${headSha}`
    const w = await git.comment({ project, iid }, renderReviewBody(note), {
      idempotencyKey: key,
      scope: { repositories: [project], refPatterns: ['**'] },
      correlation: {},
    })
    if (w.kind !== 'applied')
      return {
        status: 'failed',
        reason: `comment ${w.kind}${'reason' in w && w.reason ? `: ${w.reason}` : ''}`,
      }
    return {
      status: note.escalate ? 'escalated' : 'posted',
      noteId: w.value.noteId,
      ...(usageLogId ? { usageLogId } : {}),
    }
  }

  private async record(
    project: string,
    iid: number,
    sha: string,
    out: MrReviewOutcome & { usageLogId?: string },
  ): Promise<void> {
    const state = out.status === 'refused' ? 'skipped' : out.status
    await this.pool.query(
      `update mr_review set state = $4, reason = $5, comment_note_id = $6, usage_log_id = $7
        where project = $1 and mr_iid = $2 and head_sha = $3`,
      [
        project,
        iid,
        sha,
        state,
        'reason' in out ? out.reason : null,
        'noteId' in out ? out.noteId : null,
        out.usageLogId ?? null,
      ],
    )
  }

  /** Fallback sweep over the configured projects: every open non-draft MR head without a review. */
  async sweep(): Promise<number> {
    if (!this.git || !(await this.switches.gate('mr-review')).open) return 0
    let n = 0
    for (const project of this.cfg.projects) {
      const r = await this.git.listMrs(project, { state: 'opened' }, CTX)
      if (r.kind !== 'content') {
        if (r.kind === 'failed') await this.sources.failed('mr-review', r.reason)
        continue
      }
      for (const mr of r.value) {
        if (mr.draft) continue
        const seen = await this.pool.query(
          `select 1 from mr_review where project = $1 and mr_iid = $2 and head_sha = $3`,
          [project, mr.iid, mr.headSha],
        )
        if (seen.rowCount) continue
        const out = await this.onHead(project, mr.iid, mr.headSha)
        if (out.status === 'refused' && out.why !== 'duplicate') return n
        n++
      }
    }
    return n
  }

  /** A verified MR webhook (SWP inbox ref `mr:<project>/<iid>`): review the current head. */
  async onMrEvent(project: string, iid: number): Promise<MrReviewOutcome> {
    if (!this.git) return { status: 'failed', reason: 'gitHost port unconfigured' }
    const mr = await this.git.readMr({ project, iid }, { correlation: {}, fresh: true })
    if (mr.kind !== 'content')
      return { status: 'skipped', reason: mr.kind === 'failed' ? mr.reason : 'MR not found' }
    if (mr.value.state !== 'opened' || mr.value.draft)
      return {
        status: 'skipped',
        reason: mr.value.draft ? 'draft' : `not open (${mr.value.state})`,
      }
    return this.onHead(project, iid, mr.value.headSha)
  }
}
