import { backendOf, buildTrace, crossLinkFor, queryRecords } from './activity'
import type {
  ActivityOutcome,
  ActivityPage,
  ActivityQuery,
  ActivityRecord,
  ActivityService,
  ActivityTrace,
  Attribution,
} from './contract'

// The in-session Activity feed (DESIGN-0021 §mock | real seam) — the demo default. A faithful cross-axis
// sample: agent runs + the connector writes they caused (sharing one `runId`), plus a denied write and a
// failed run. Timestamps are anchored relative to "now" so the records always fall inside the page's
// default time window. The real path swaps this for the governed `/api/activity` BFF over the persisted
// audit log — the page and shape are unchanged.

interface Seed {
  id: string
  minsAgo: number
  actor: string
  action: string
  axis: ActivityRecord['axis']
  outcome?: ActivityOutcome
  target?: string
  runId?: string
  agent?: string
  reason?: string
}

const SEEDS: Seed[] = [
  // run-301 — the MR reviewer: one run, one comment write it caused.
  {
    id: 'aud-301',
    minsAgo: 9,
    actor: 'becker',
    action: 'agent.run',
    axis: 'agent',
    runId: 'run-301',
    agent: 'mr-reviewer',
  },
  {
    id: 'aud-302',
    minsAgo: 8,
    actor: 'becker',
    action: 'mr.comment',
    axis: 'agent',
    runId: 'run-301',
    agent: 'mr-reviewer',
    target: 'gitlab:mr/120',
  },
  // wang advances a relay ticket (connector axis, no run).
  {
    id: 'aud-303',
    minsAgo: 24,
    actor: 'wang',
    action: 'relay.create',
    axis: 'connector',
    target: 'erpnext:RELAY-22',
  },
  {
    id: 'aud-304',
    minsAgo: 21,
    actor: 'wang',
    action: 'relay.advance',
    axis: 'connector',
    target: 'erpnext:RELAY-22',
  },
  // run-305 — the relay bot: a run that caused a relay advance.
  {
    id: 'aud-305',
    minsAgo: 40,
    actor: 'wang',
    action: 'agent.run',
    axis: 'agent',
    runId: 'run-305',
    agent: 'relay-bot',
  },
  {
    id: 'aud-306',
    minsAgo: 39,
    actor: 'wang',
    action: 'erpnext.relay.advance',
    axis: 'connector',
    runId: 'run-305',
    target: 'erpnext:RELAY-18',
  },
  // a denied write — a delete the envelope refused (surfaces a policy finding).
  {
    id: 'aud-307',
    minsAgo: 55,
    actor: 'becker',
    action: 'erpnext.relay.delete',
    axis: 'agent',
    runId: 'run-307',
    agent: 'relay-bot',
    outcome: 'denied',
    reason: 'Write action not permitted: erpnext.relay.delete',
  },
  // a failed run — the model timed out.
  {
    id: 'aud-308',
    minsAgo: 70,
    actor: 'ops',
    action: 'agent.run',
    axis: 'agent',
    runId: 'run-308',
    agent: 'diagram-gen',
    outcome: 'error',
    reason: 'model timeout',
  },
  // a lead reads the KB; a few more reads to give the timeline body.
  { id: 'aud-309', minsAgo: 90, actor: 'mueller', action: 'kb.search', axis: 'connector' },
  {
    id: 'aud-310',
    minsAgo: 120,
    actor: 'mueller',
    action: 'mr.comment',
    axis: 'agent',
    runId: 'run-310',
    agent: 'mr-reviewer',
    target: 'gitlab:mr/118',
  },
  {
    id: 'aud-311',
    minsAgo: 121,
    actor: 'mueller',
    action: 'agent.run',
    axis: 'agent',
    runId: 'run-310',
    agent: 'mr-reviewer',
  },
  { id: 'aud-312', minsAgo: 200, actor: 'wang', action: 'prompt.read', axis: 'connector' },
]

function build(): ActivityRecord[] {
  const now = Date.now()
  return SEEDS.map((s) => {
    const at = new Date(now - s.minsAgo * 60_000).toISOString()
    const attribution: Attribution | undefined = s.agent
      ? { agent: s.agent, prompt: `${s.agent} task`, skills: [] }
      : undefined
    return {
      id: s.id,
      at,
      actor: s.actor,
      action: s.action,
      target: s.target,
      outcome: s.outcome ?? 'ok',
      axis: s.axis,
      runId: s.runId,
      attribution,
      backend: backendOf(s.action, s.target),
      summary: s.target ? `${s.action} → ${s.target}` : s.action,
      reason: s.reason,
      crossLink: crossLinkFor(s),
    }
  })
}

export class MockActivityService implements ActivityService {
  private readonly records = build()

  async getRecords(query: ActivityQuery): Promise<ActivityPage> {
    return queryRecords(this.records, query)
  }

  async getTrace(correlationId: string): Promise<ActivityTrace> {
    return buildTrace(this.records, correlationId)
  }

  async getRecord(id: string): Promise<ActivityRecord> {
    const found = this.records.find((r) => r.id === id)
    if (!found) throw new Error(`No audit record ${id}`)
    return found
  }
}
