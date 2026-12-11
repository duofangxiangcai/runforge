import type { ResolvedWorkflow } from '../wfr/resolved'
import type { RunRow } from './eng.types'
import type { Queryable } from '../shell'

// ENG's own in-tx writers for the Plan (ENG §6.1, §8.4; STO InTxWriter writePlan / writeRepositorySet are
// "ENG's own repository set and Plan writes"). Reached only through the `ledger.write` port of the
// workflow's `multiRepo.createdBy` / `repoSetBy` Effect (EI-14: Plan written only by Effects and Plan actions).

export type WriteResult =
  | { outcome: 'written'; key: string; version: number }
  | { outcome: 'version-mismatch'; current: { version: number } | null }

interface Group {
  order: number
  repo?: string
  modules?: string[]
  after?: number[]
  noChange?: unknown
}

export class MultiRepoDisabled extends Error {
  constructor() {
    super('WORKFLOW_MULTI_REPO is off: a Plan cannot be created (K-280)')
  }
}

const expectOf = (expect: string | null): number | 'absent' | null =>
  expect === null ? null : expect === 'absent' ? 'absent' : Number(expect)

/** The repository set decided for the Run's ticket (ledger `repo-set`, written by `repoSetBy`). */
export async function decidedRepos(
  tx: Queryable,
  run: Pick<RunRow, 'ticket_ref'>,
): Promise<string[] | null> {
  const { rows } = await tx.query<{ payload: { repos?: string[] } }>(
    `select payload from ledger_entry where ledger = 'repo-set' and ticket_ref = $1 order by updated_at desc limit 1`,
    [run.ticket_ref],
  )
  return Array.isArray(rows[0]?.payload?.repos) ? rows[0].payload.repos : null
}

export async function writePlan(
  tx: Queryable,
  a: {
    run: Pick<RunRow, 'id' | 'repo' | 'ticket_ref'>
    v: ResolvedWorkflow
    multiRepo: boolean
    payload: { groups?: Group[]; relay?: string }
    expect: string | null
  },
): Promise<WriteResult> {
  if (!a.multiRepo) throw new MultiRepoDisabled()
  const decl = a.v.multiRepo
  if (!decl) throw new Error(`${a.v.ref.name} declares no multiRepo`)
  const { rows } = await tx.query<{ id: string; version: string }>(
    `select id, version::text as version from plan where lead_run_id = $1 for update`,
    [a.run.id],
  )
  const cur = rows[0]
  const want = expectOf(a.expect)
  if (want !== null && (cur ? want !== Number(cur.version) : want !== 'absent')) {
    return { outcome: 'version-mismatch', current: cur ? { version: Number(cur.version) } : null }
  }
  const groups = (a.payload.groups ?? [])
    .filter((g) => !g.noChange)
    .sort((x, y) => x.order - y.order)
  const repos = [
    ...new Set(
      [a.run.repo, ...((await decidedRepos(tx, a.run)) ?? groups.map((g) => g.repo ?? ''))].filter(
        Boolean,
      ),
    ),
  ]
  const relay = decl.relay
  let planId: string
  let version: number
  if (cur) {
    planId = cur.id
    version = Number(cur.version) + 1
    await tx.query(
      `update plan set status = 'active', repos = $2, groups = $3, relay = $4, on_member_hold = $5, version = $6 where id = $1`,
      [
        planId,
        JSON.stringify(repos),
        JSON.stringify(a.payload.groups ?? []),
        relay,
        decl.onMemberHold,
        version,
      ],
    )
    await tx.query(`delete from plan_member where plan_id = $1 and run_id is null`, [planId])
  } else {
    version = 1
    const ins = await tx.query<{ id: string }>(
      `insert into plan (lead_run_id, status, repos, groups, relay, on_member_hold, version, schema_version)
       values ($1, 'active', $2, $3, $4, $5, 1, 1) returning id`,
      [
        a.run.id,
        JSON.stringify(repos),
        JSON.stringify(a.payload.groups ?? []),
        relay,
        decl.onMemberHold,
      ],
    )
    planId = ins.rows[0].id
  }
  for (const [i, g] of groups.entries()) {
    const sequential = relay === 'sequential'
    const role = sequential ? 'sequential' : g.after?.length ? 'consumer' : 'provider'
    const predecessor = sequential
      ? i > 0
        ? String(groups[i - 1].order)
        : null
      : g.after?.length
        ? String(g.after[0])
        : null
    const reason =
      !g.repo || !repos.includes(g.repo)
        ? 'repoOutOfScope'
        : sequential && i > 0
          ? 'predecessorNotDone'
          : 'leadNotDelegated'
    await tx.query(
      `insert into plan_member (plan_id, group_id, index, repo, role, predecessor, no_run_reason, writable_scope)
       values ($1, $2, $3, $4, $5, $6, $7, $8) on conflict (plan_id, group_id, index) do nothing`,
      [
        planId,
        String(g.order),
        i,
        g.repo ?? '',
        role,
        predecessor,
        reason,
        JSON.stringify(g.repo ? [g.repo] : []),
      ],
    )
  }
  await tx.query(`update run set plan_id = $2 where id = $1`, [a.run.id, planId])
  return { outcome: 'written', key: planId, version }
}

/** The Plan repository set follows the Run's (STO writeRepositorySet for the Plan half). */
export async function syncPlanRepos(tx: Queryable, runId: string, repos: string[]): Promise<void> {
  await tx.query(
    `update plan set repos = $2, version = version + 1 where lead_run_id = $1 and status in ('active','stalled')`,
    [runId, JSON.stringify(repos)],
  )
}
