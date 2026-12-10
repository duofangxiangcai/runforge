import type { Queryable } from '../../engine/shell'

// v_agent_scorecard: a read view over VEX's attempt view, HAC's send-back view and MGW's usage view.
// A sendback is attributed to the version of the last Attempt before it, so rows never mix versions
// (Q-014). Nothing in ENG, VEX or JDG reads it (K-134). Created only when the three views exist, so
// AGT can boot before VEX/HAC/MGW have landed; called again at every boot.
const SCORECARD_SQL = `
create or replace view v_agent_scorecard as
with att as (
  select a.agent_id, a.agent_version as version,
         count(*) filter (where a.judged) as judged,
         count(*) filter (where a.judged and a.accepted) as passed,
         avg(a.duration_s) as avg_duration_s,
         coalesce(sum(u.tokens_in + u.tokens_out), 0) as tokens_metered,
         coalesce(sum(u.cost), 0) as cost
    from vex_attempt_view a
    left join v_usage_by_attempt u on u.attempt_id = a.attempt_id::text
   group by a.agent_id, a.agent_version
), sb as (
  select a.agent_id, a.agent_version as version, count(*) as human_sendbacks
    from human_sendback_view s
    join lateral (
      select x.agent_id, x.agent_version from vex_attempt_view x
       where x.run_id = s.run_id and x.agent_id is not null and x.created_at <= s.at
       order by x.created_at desc limit 1
    ) a on true
   group by a.agent_id, a.agent_version
)
select att.agent_id, att.version, att.judged, att.passed,
       coalesce(sb.human_sendbacks, 0) as human_sendbacks,
       att.avg_duration_s, att.tokens_metered, att.cost
  from att left join sb using (agent_id, version)`

const NEEDS = ['vex_attempt_view', 'human_sendback_view', 'v_usage_by_attempt']

/** Returns true when the view was (re)created, false when a source view is not there yet. */
export async function ensureScorecardView(pool: Queryable): Promise<boolean> {
  const { rows } = await pool.query<{ n: string }>(
    `select count(*)::text as n from unnest($1::text[]) t where to_regclass(t) is not null`,
    [NEEDS],
  )
  if (Number(rows[0].n) !== NEEDS.length) return false
  await pool.query(SCORECARD_SQL)
  return true
}
