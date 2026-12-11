// SAT public contract (components/SAT.md §2). Satellites live outside the model: no Run, no Run
// write API (inv 1, FF-10 forbids any SAT import of ENG/VEX/HAC), each behind its own kill switch,
// shed first under load. Model calls carry `purpose` = the service name and no Run attribution
// (inv 8), so MGW counts them against the account/day ceiling (D-13.8).

export const SAT_SERVICES = [
  'advisor',
  'mr-review',
  'wiki-observer',
  'prod-feedback',
  'doc-session',
  'textgen',
  'recording',
] as const
export type SatService = (typeof SAT_SERVICES)[number]
export const isSatService = (s: string): s is SatService =>
  (SAT_SERVICES as readonly string[]).includes(s)

export type ShedCause = 'waiting-set' | 'own-pressure' | 'disk-pressure'
export type Gate = { open: true } | { open: false; why: 'switch-off' | 'shed' }
export type Principal = string

export interface SatConfig {
  switchRefreshS: number
  shedRecoverAfterMin: number
  advisor: { dailyCap: number; suggestionExpiryDays: number; agentId: string }
  mrReview: { projects: string[]; maxPerHourPerProject: number; pollS: number }
  wikiObserver: { freshnessHourUtc: number }
  docSession: {
    // `<workflow>:<station>:<phase>` whose gates judge a draft (the docs station's draft phase) and
    // the name of that station's effect that writes the wiki. Configuration, not code: core
    // components carry no station/workflow/plugin id (FF-02). Unset → doc sessions are `unavailable`.
    chain: string | null
    writeEffect: string | null
    maxTurns: number
  }
  redraft: { ledger: string | null; entry: string }
  sourceFailuresToAlert: number
}

export function satConfigFromEnv(env: Record<string, string | undefined>): SatConfig {
  const n = (k: string, d: number) => {
    const v = Number(env[k])
    return Number.isFinite(v) && v >= 0 && env[k] !== undefined && env[k] !== '' ? v : d
  }
  const s = (k: string) => (env[k] ?? '').trim() || null
  return {
    switchRefreshS: n('SAT_SWITCH_REFRESH_S', 10),
    shedRecoverAfterMin: n('SAT_SHED_RECOVER_MIN', 10),
    advisor: {
      dailyCap: n('SAT_ADVISOR_DAILY_CAP', 20),
      suggestionExpiryDays: n('SAT_ADVISOR_EXPIRY_DAYS', 14),
      agentId: s('SAT_ADVISOR_AGENT') ?? 'agent:ticket-investigator',
    },
    mrReview: {
      projects: (env.SAT_MR_REVIEW_PROJECTS ?? '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean),
      maxPerHourPerProject: n('SAT_MR_REVIEW_MAX_PER_HOUR', 10),
      pollS: n('SAT_MR_REVIEW_POLL_S', 300),
    },
    wikiObserver: { freshnessHourUtc: n('SAT_WIKI_FRESHNESS_HOUR_UTC', 3) },
    docSession: {
      chain: s('SAT_DOC_SESSION_CHAIN'),
      writeEffect: s('SAT_DOC_SESSION_WRITE_EFFECT'),
      maxTurns: n('SAT_DOC_SESSION_MAX_TURNS', 2),
    },
    redraft: {
      ledger: s('SAT_REDRAFT_LEDGER'),
      entry: s('SAT_REDRAFT_ENTRY') ?? 'redraft-requested',
    },
    sourceFailuresToAlert: n('SAT_SOURCE_FAILURES_TO_ALERT', 3),
  }
}

/** Nest tokens HAC binds its Admin switch page and suggestion accept/reject to (HAC → SAT edge). */
export const SAT_SWITCHES = 'SAT_SWITCHES'
export const SAT_ADVISOR = 'SAT_ADVISOR'
