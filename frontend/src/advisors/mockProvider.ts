import {
  ENV_INVESTIGATOR,
  TICKET_INVESTIGATOR,
  type AdvisorCapability,
  type AdvisorRun,
  type AdvisorService,
  type AdvisorState,
  type AdvisorSuggestion,
  type EnvResult,
  type ProbeResult,
} from './contract'

// The offline advisor (`VITE_PROVIDER_MODE=mock`): one in-memory run per subject that walks
// queued -> running -> succeeded over three state reads, so every panel state can be seen without a
// backend or a model. Rows carry pseudonym tokens the way the real store does.

const MOCK_USER = 'demo'

const CAPABILITIES: AdvisorCapability[] = [
  {
    id: 'C1',
    tools: ['ticket_read', 'ticket_activity'],
    permission: 'read ticket, thread and activity',
    credential: "the starter's own ERPNext/Jira credential",
    built: true,
    defaultOn: true,
    on: true,
  },
  {
    id: 'C4',
    tools: ['repo_read', 'repo_list', 'repo_grep'],
    permission: 'read code at the pinned sha',
    credential: 'HARNESS_REPO_READ_TOKEN (read-only mirror)',
    built: true,
    defaultOn: true,
    on: true,
  },
  {
    id: 'C13',
    tools: ['run_tests'],
    permission: 'run tests in a sandbox Pod',
    credential: 'attempt Pod image; k8s quota',
    built: false,
    defaultOn: false,
    offReason: 'not built (later)',
    on: false,
  },
]

function suggestions(runId: number): AdvisorSuggestion[] {
  const row = (
    seq: number,
    kind: string,
    effect: string,
    proposed: string,
    flags: string[] = [],
  ): AdvisorSuggestion => ({
    id: runId * 100 + seq,
    runId,
    seq,
    kind,
    effect,
    proposed,
    rationale: 'The reporter wrote the export fails; the trace shows the import step.',
    claimIds: ['A1'],
    evidenceIds: [1],
    flags,
    decision: 'open',
    answer: null,
    decidedBy: null,
    decidedAt: null,
    reason: null,
  })
  return [
    row(1, 'title', 'amend', 'Import of the SEPA mandate file fails for ⟦PERSON_1⟧'),
    row(2, 'acceptance-criterion', 'amend', 'A mandate file with 2 000 rows imports without error'),
    row(3, 'cause-note', 'amend', 'The row parser stops at an empty IBAN field', ['suspected']),
    row(4, 'question', 'info', 'Does the failure happen for every mandate file or only this one?'),
    row(5, 'probe', 'info', 'Import the attached file once more on the test system'),
  ]
}

const ENV_RESULT: EnvResult = {
  summary: 'Your ERPNext user exists but has no role that reads HD Ticket.',
  chain: [
    { link: 'sso-login', status: 'ok', evidenceIds: [1] },
    { link: 'workbench-role', status: 'ok', evidenceIds: [1] },
    { link: 'erpnext-credential', status: 'ok', evidenceIds: [2] },
    { link: 'erpnext-user', status: 'ok', evidenceIds: [2] },
    { link: 'erpnext-permissions', status: 'broken', evidenceIds: [3] },
    { link: 'network', status: 'not-applicable', evidenceIds: [] },
    { link: 'configuration', status: 'unknown', evidenceIds: [] },
  ],
  findings: [
    {
      id: 'F1',
      link: 'erpnext-permissions',
      title: 'No role grants read on HD Ticket',
      cause: 'The ERPNext user has no role with read permission on the HD Ticket doctype.',
      status: 'confirmed',
      evidenceIds: [3],
      fix: { where: 'erpnext', text: 'Give the user a role that reads HD Ticket, e.g. Agent.' },
      owner: 'ERPNext administrator',
    },
  ],
  notChecked: [{ link: 'network', why: 'not offered to non-admins' }],
}

// A finished env run, shaped as the real store returns it (rows pseudonymised, one per finding).
function envFinished(runId: number) {
  const evidence = [
    'signed in through SSO as you',
    'ERPNext credential found and accepted',
    'checked ERPNext permissions as you: HD Ticket read denied',
  ].map((excerpt, i) => ({
    id: i + 1,
    runId,
    citation: `probe-${i + 1}`,
    kind: 'probe',
    excerpt,
    resolved: true,
  }))
  const f = ENV_RESULT.findings[0]
  return {
    status: 'succeeded' as const,
    finishedAt: new Date().toISOString(),
    usage: { turns: 4, calls: 6 },
    result: ENV_RESULT as unknown as AdvisorRun['result'],
    evidence,
    suggestions: [
      {
        id: runId * 100 + 1,
        runId,
        seq: 1,
        kind: 'finding',
        effect: 'info',
        proposed: f.fix.text,
        rationale: f.cause,
        claimIds: [f.id],
        evidenceIds: f.evidenceIds,
        flags: [],
        decision: 'open' as const,
        answer: null,
        decidedBy: null,
        decidedAt: null,
        reason: null,
      },
    ],
  }
}

export class MockAdvisorService implements AdvisorService {
  private readonly runs = new Map<string, AdvisorRun>()
  private readonly reads = new Map<string, number>()
  private nextId = 1

  constructor(private readonly agent: string = TICKET_INVESTIGATOR) {}

  async state(subject: string): Promise<AdvisorState> {
    const run = this.runs.get(subject) ?? null
    if (run && (run.status === 'queued' || run.status === 'running')) this.advance(subject, run)
    const now = new Date()
    const resets = new Date(now)
    resets.setUTCHours(24, 0, 0, 0)
    return {
      agent: this.agent,
      subject,
      run: run ? structuredClone(run) : null,
      viewer: { canRead: true, reason: null },
      lock: null,
      switches: {
        masterOn: true,
        hardOff: false,
        on: { C1: true, C4: true, C10: true, C13: false },
      },
      capabilities: CAPABILITIES,
      slotHolders: [],
      capUsage: { used: this.runs.size, cap: 20, resetsAt: resets.toISOString() },
      unavailable: null,
      bridge: { lastAdvisorAnswerAt: null },
      newCommentsSinceRun: run ? 0 : null,
      currentTextHash: 'mock',
      budgetMs: run ? 30 * 60_000 : null,
    }
  }

  async start(subject: string): Promise<{ runId: number }> {
    const live = this.runs.get(subject)
    if (live && (live.status === 'queued' || live.status === 'running')) return { runId: live.id }
    const id = this.nextId++
    this.runs.set(subject, {
      id,
      agent: this.agent,
      subject,
      status: 'queued',
      errorClass: null,
      errorDetail: 'waiting for a slot',
      snapshot: {},
      usage: {},
      result: null,
      startedBy: MOCK_USER,
      createdAt: new Date().toISOString(),
      claimedAt: null,
      finishedAt: null,
      cancelRequestedAt: null,
      cancelRequestedBy: null,
      stoppedBy: null,
      suggestions: [],
      evidence: [],
      commits: [],
    })
    this.reads.set(subject, 0)
    return { runId: id }
  }

  async cancel(runId: number): Promise<{ runId: number }> {
    const run = this.byId(runId)
    Object.assign(run, {
      status: 'cancelled',
      errorDetail: `cancelled by ${MOCK_USER}`,
      cancelRequestedBy: MOCK_USER,
      stoppedBy: MOCK_USER,
      cancelRequestedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
    })
    return { runId }
  }

  async decide(id: number, decision: 'accepted' | 'rejected', reason?: string) {
    const row = this.row(id)
    Object.assign(row, {
      decision,
      reason: reason ?? null,
      decidedBy: MOCK_USER,
      decidedAt: new Date().toISOString(),
    })
    return structuredClone(row)
  }

  async answer(id: number, text: string) {
    return this.reply(id, 'answer', text, [])
  }

  async record(id: number, result: ProbeResult, text: string) {
    return this.reply(id, 'probe-result', text, [`probe-${result}`], `${result}: ${text}`)
  }

  async copied() {
    return { ok: true }
  }

  async commit(runId: number, suggestionIds: number[]) {
    const run = this.byId(runId)
    const commit = {
      id: runId,
      runId,
      ticketRef: run.subject.slice('ticket:'.length),
      textHash: 'mock',
      block: `Person-accepted notes from investigation run #${runId} (${suggestionIds.length} rows)`,
      committedBy: MOCK_USER,
      committedAt: new Date().toISOString(),
      consumedAt: null,
      supersededAt: null,
    }
    run.commits = [commit]
    return { commit }
  }

  async skipOpen(runId: number) {
    const run = this.byId(runId)
    const open = run.suggestions.filter((s) => s.decision === 'open')
    for (const s of open) s.decision = 'skipped-at-accept'
    return { runId, closed: open.length }
  }

  async postComment() {
    return { posted: 1 }
  }

  private advance(subject: string, run: AdvisorRun): void {
    const reads = (this.reads.get(subject) ?? 0) + 1
    this.reads.set(subject, reads)
    if (reads === 1) {
      Object.assign(run, {
        status: 'running',
        errorDetail: null,
        claimedAt: new Date().toISOString(),
        usage: { turns: 2, calls: 3 },
      })
    } else if (reads >= 2 && this.agent === ENV_INVESTIGATOR) {
      Object.assign(run, envFinished(run.id))
    } else if (reads >= 2) {
      Object.assign(run, {
        status: 'succeeded',
        finishedAt: new Date().toISOString(),
        usage: { turns: 6, calls: 11 },
        snapshot: { textHash: 'mock', repo: 'example/tv', notChecked: { run_tests: 'not built' } },
        result: {
          verdict: 'ready-with-corrections',
          causeClass: 'code',
          summary: 'The symptom reproduces from the code reading; the title names the wrong step.',
          claims: [
            {
              id: 'A1',
              text: 'The export fails',
              kind: 'symptom',
              status: 'contradicted',
              evidenceIds: [1],
            },
          ],
          rivals: [{ id: 'R1', hypothesis: 'The file is not UTF-8', rank: 2, evidenceIds: [] }],
          needs: [{ capability: 'C13', text: 'a test run would confirm the parser stop' }],
          checks: { flags: [], counts: {}, notChecked: { run_tests: 'not built' } },
        },
        suggestions: suggestions(run.id),
        evidence: [
          {
            id: 1,
            runId: run.id,
            citation: 'src/import/mandate.ts:88',
            kind: 'code',
            excerpt: 'if (!row.iban) break',
            resolved: true,
          },
        ],
      })
    }
  }

  private reply(id: number, kind: string, text: string, flags: string[], answer = text) {
    const row = this.row(id)
    row.answer = answer
    const run = this.byId(row.runId)
    const amend: AdvisorSuggestion = {
      ...row,
      id: row.id + 50,
      seq: run.suggestions.length + 1,
      kind,
      effect: 'amend',
      proposed: text,
      flags,
      decision: 'accepted',
      answer: null,
      decidedBy: MOCK_USER,
    }
    run.suggestions.push(amend)
    return { suggestion: structuredClone(row), amend }
  }

  private byId(runId: number): AdvisorRun {
    for (const run of this.runs.values()) if (run.id === runId) return run
    throw new Error(`no run #${runId}`)
  }

  private row(id: number): AdvisorSuggestion {
    for (const run of this.runs.values()) {
      const row = run.suggestions.find((s) => s.id === id)
      if (row) return row
    }
    throw new Error(`no suggestion ${id}`)
  }
}
