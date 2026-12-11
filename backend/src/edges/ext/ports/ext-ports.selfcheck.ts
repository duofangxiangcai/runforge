// EXT.ports selfcheck: the outbound wrapper's breaker / retry budget / cache against port fakes that
// fail, repeat and stall (D-07, EXT §3.2, §4.3, §9 "熔断器测试", "重试乘积测试"), plus mask and
// credentialScan. Run from backend/ with required env/DB: set -a && . ./.env && set +a &&
//   npx ts-node --transpile-only src/edges/ext/ports/ext-ports.selfcheck.ts
// With DB_* set it also checks breaker_state persistence (rows under subject 'provider:sc-<rand>').
// Invariants covered (EXT component file):
//   breaker: 5 consecutive transport failures or >= 50 % of the last 20 tries open it; 401 never opens it
//     (credential-rejected instead); half-open probe; state persisted and restored (breaker_state, DB part)
//   retry: read 5xx <= 3 retries, writes only on connection refused, 429 honours Retry-After; the retry
//     budget max(3, 10 % of calls) per minute; a stalled exec is cut at the timeout (write = maybe-applied)
//   cache: one network call per read bucket, fresh bypasses, failures never cached
//   boundary: mask() lets no token out; scope check (E5) before any network; credentialScan placeholders/allow
//   ticket projection (EXT §4.4): stage in flow_status, read-back confirm, unconfigured source refused (DB part)
//   port methods: request shapes of the GitLab / wiki / config-repo / cluster ports (addendum)
// Miscellaneous helper checks (trailer normalisation) sit in miscChecks() at the end of the file.
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { applySchemas } from '../../../engine/shell'
import { skipPart, withScratchSchema } from '../../../engine/shell/scratch-schema'
import './ext-ports.schema'
import { scanBlob, unallowed } from './gitlab/credential-scan'
import { stripTrailers, trailerKeys } from './gitlab/git-ops'
import { mask, registerSecret } from './mask'
import { OutboundWrapperService } from './outbound-wrapper'
import { DbCiCauseSource } from './ci-cause/ci-cause.source'
import { K8sClusterPort, tailOf, type ClusterConfig } from './cluster/cluster.port'
import { GitLabConfigRepoPort } from './config-repo/config-repo.port'
import { GitLabGitHost } from './gitlab/gitlab-git-host'
import { ConnectorAccessOAuth, UsersIdentity } from './identity/identity.port'
import { RelayTicketPort, answersFrom } from './ticket/relay-ticket-port'
import { InternalTicketStore } from '../../../relay/internal/internal-ticket.store'
import { flowStageToRelay, relayStatusToJira } from '../../../relay/jira/jira-issue-mapping'
import { GitLabWikiPort, revisionOf } from './wiki/wiki.port'
import { globMatch } from '../../../core/util/glob'
import { pathOrBasenameMatch, scopeRefusal, spec } from './port-support'
import type { CallContext, DbTime, ExtHealthSink, RawResponse, Subject } from './types'

type Fake = { calls: number; exec: (signal: AbortSignal) => Promise<RawResponse<string>> }

// A port fake commanded per call: 'ok' | 503 | 401 | 429 | 'refused' | 'stall'.
function fake(
  script: Array<'ok' | 503 | 401 | 404 | 429 | 'refused' | 'stall'>,
  fallback: 'ok' | 503 = 'ok',
): Fake {
  const f: Fake = {
    calls: 0,
    exec: async (signal) => {
      const cmd = script[f.calls] ?? fallback
      f.calls++
      if (cmd === 'ok') return { ok: true, value: `answer-${f.calls}` }
      if (cmd === 'refused')
        throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })
      if (cmd === 'stall') return new Promise(() => void signal) // never answers, ignores the signal
      return {
        ok: false,
        status: cmd,
        error: `HTTP ${cmd} glpat-abcdefghijklmnopqrstuv`,
        ...(cmd === 429 ? { retryAfterS: 2 } : {}),
      }
    },
  }
  return f
}

async function main(): Promise<void> {
  let now = 1_000_000
  const slept: number[] = []
  const events: string[] = []
  const health: ExtHealthSink = {
    raise: async (s, c) => void events.push(`raise:${s}:${c}`),
    recover: async (s, c) => void events.push(`recover:${s}:${c}`),
    openOutage: async (s) => (events.push(`open:${s}`), { windowId: `w-${s}` }),
    closeOutage: async (s) => void events.push(`close:${s}`),
  }
  const mk = (pool: Pool | null = null): OutboundWrapperService =>
    new OutboundWrapperService({
      pool,
      health,
      now: () => now,
      sleep: async (ms) => void (slept.push(ms), (now += ms)),
      dbNow: async () => new Date(now).toISOString() as DbTime,
      rng: () => 0.5,
    })
  const ctx: CallContext = { correlation: { runId: 'sc' } }
  const call = (
    w: OutboundWrapperService,
    subject: Subject,
    kind: 'read' | 'write',
    f: Fake,
    extra: Partial<CallContext> = {},
    cacheKey?: string,
  ) => w.call(spec(subject, 'op', kind, f.exec, cacheKey), { ...ctx, ...extra })

  // 1. Five consecutive transport failures open the breaker (writes: one try each, no retry on 5xx),
  //    once; the open breaker short-circuits without touching the network.
  {
    const w = mk()
    const f = fake([], 503)
    for (let i = 0; i < 4; i++) {
      const r = await call(w, 'gitlab-write', 'write', f)
      assert(
        !r.ok && r.reason === 'core/external:transient' && r.maybeApplied,
        'write 5xx = transient, maybe applied',
      )
    }
    assert.equal(w.breakerState('gitlab-write').state, 'closed')
    const fifth = await call(w, 'gitlab-write', 'write', f)
    assert(
      !fifth.ok && fifth.reason === 'core/external:outage',
      'the failure that opens answers outage',
    )
    assert.equal(w.breakerState('gitlab-write').state, 'open')
    assert.deepEqual(
      events.filter((e) => e.startsWith('open:')),
      ['open:gitlab-write'],
    )
    const before = f.calls
    const short = await call(w, 'gitlab-write', 'write', f)
    assert(
      !short.ok &&
        short.reason === 'core/external:outage' &&
        short.evidence.outageWindowId === 'w-gitlab-write',
    )
    assert.equal(f.calls, before, 'open breaker: no network')
    assert.equal(
      w.breakerState('gitlab-read').state,
      'closed',
      'read breaker separate from write (P6)',
    )

    // 2. Half-open after 60 s: exactly one probe in flight; a probe failure re-opens without a
    //    second openOutage; the next probe success closes it and closes the OutageWindow once.
    now += 60_000
    let release: (v: RawResponse<string>) => void = () => undefined
    const slow: Fake = {
      calls: 0,
      exec: () =>
        new Promise((res) => {
          slow.calls++
          release = res
        }),
    }
    const probe = call(w, 'gitlab-write', 'write', slow)
    await new Promise((r) => setImmediate(r))
    const concurrent = await call(w, 'gitlab-write', 'write', fake(['ok']))
    assert(
      !concurrent.ok && concurrent.reason === 'core/external:outage',
      'second call during the probe is short-circuited',
    )
    release({ ok: false, status: 502, error: 'still down' })
    assert(!(await probe).ok)
    assert.equal(w.breakerState('gitlab-write').state, 'open')
    assert.equal(events.filter((e) => e.startsWith('open:')).length, 1, 'no second openOutage')
    const early = await call(w, 'gitlab-write', 'write', fake(['ok']))
    assert(
      !early.ok && early.reason === 'core/external:outage',
      'next probe only 60 s after the last',
    )
    now += 60_000
    const ok = await call(w, 'gitlab-write', 'write', fake(['ok']))
    assert(ok.ok, 'probe success')
    assert.equal(w.breakerState('gitlab-write').state, 'closed')
    assert.deepEqual(
      events.filter((e) => e.startsWith('close:')),
      ['close:gitlab-write'],
    )
  }

  // 3. 401 never opens the breaker (credential fact, not an outage) and raises credential-rejected.
  {
    events.length = 0
    const w = mk()
    for (let i = 0; i < 10; i++) {
      const r = await call(w, 'ticket:jira', 'read', fake([401]))
      assert(
        !r.ok && r.reason === 'core/external:credential-rejected' && r.evidence.tries === 1,
        '401: no retry',
      )
    }
    assert.equal(w.breakerState('ticket:jira').state, 'closed')
    await new Promise((r) => setImmediate(r))
    assert(events.includes('raise:credential:ticket:jira:credential-rejected'))
    assert(!events.some((e) => e.startsWith('open:')))
  }

  // 4. ≥ 50 % of the last 20 tries opens even without 5 in a row (alternating fail / ok).
  {
    const w = mk()
    let opened = -1
    for (let i = 0; i < 20; i++) {
      await call(w, 'deploy', 'write', fake([i % 2 === 0 ? 503 : 'ok']))
      if (opened < 0 && w.breakerState('deploy').state === 'open') opened = i
    }
    assert.equal(opened, 19, 'opens when the 20-try window is full at 50 %')
  }

  // 5. Stall: an exec that never answers is cut at the per-call timeout; a write is maybe-applied.
  {
    const w = new OutboundWrapperService({
      health,
      dbNow: async () => new Date().toISOString() as DbTime,
    })
    const s = { ...spec('wiki', 'op', 'write', fake(['stall']).exec), timeoutMs: 50 }
    const t0 = Date.now()
    const r = await w.call(s, ctx)
    assert(
      !r.ok && r.reason === 'core/external:timeout' && r.maybeApplied,
      'stalled write = timeout, maybe applied',
    )
    assert(Date.now() - t0 < 2_000)
    // deadline already spent: no network at all
    const f = fake(['ok'])
    const d = await w.call(spec('wiki', 'op', 'read', f.exec), {
      ...ctx,
      deadline: new Date(Date.now() - 1000).toISOString() as DbTime,
    })
    assert(!d.ok && d.reason === 'core/external:timeout' && f.calls === 0)
  }

  // 6. Retries: read 5xx retried ≤ 3 (4 tries); write retried only on connection refused; 429 honours
  //    Retry-After ≤ 3 times, then rate-limited, and feeds the breaker once.
  {
    const w = mk()
    const r5 = fake([], 503)
    const rr = await call(w, 'gitlab-read', 'read', r5)
    assert(
      !rr.ok && r5.calls === 4 && rr.evidence.tries === 4,
      `read 5xx: 4 tries, got ${r5.calls}`,
    )
    const wr = fake(['refused', 'refused', 'ok'])
    const wo = await call(w, 'gitlab-write', 'write', wr)
    assert(wo.ok && wr.calls === 3, 'write retried on connection refused')
    slept.length = 0
    const w2 = mk()
    const x = await call(w2, 'cluster', 'read', fake([429, 429, 429, 429]))
    assert(
      !x.ok && x.reason === 'core/external:rate-limited' && x.evidence.tries === 4,
      '429: 3 retries then rate-limited',
    )
    assert.deepEqual(slept, [2000, 2000, 2000], 'Retry-After honoured')
    assert.equal(
      w2.breakerState('cluster').state,
      'closed',
      'one exhausted 429 = one breaker failure',
    )
  }

  // 7. Retry budget: a forever-failing read, many calls in one minute: retries ≤ max(3, 10 % of calls).
  {
    const w = new OutboundWrapperService({
      now: () => now,
      sleep: async () => undefined,
      dbNow: async () => new Date(now).toISOString() as DbTime,
    })
    const f = fake([], 503)
    const calls = 50
    let tries = 0
    for (let i = 0; i < calls; i++) {
      const r = await call(w, 'provider:sc', 'read', f)
      if (!r.ok)
        tries += r.evidence.tries
        // keep the breaker from opening so only the budget limits retries
      ;(
        w as unknown as { breakers: Map<string, { state: string; record: unknown }> }
      ).breakers.delete('provider:sc')
      now += 100
    }
    const retries = tries - calls
    assert(retries <= Math.max(3, Math.floor(0.1 * calls)), `retries ${retries} within budget`)
    assert(f.calls === tries)
  }

  // 8. Duplicate reads: same bucket served from the cache (one network call), fresh bypasses it,
  //    a new bucket drops the old; failures are never cached.
  {
    const w = mk()
    const f = fake(['ok', 'ok', 'ok', 503, 503, 503, 503, 'ok'])
    const a = await call(w, 'gitlab-read', 'read', f, { cacheBucket: 7 }, 'k')
    const b = await call(w, 'gitlab-read', 'read', f, { cacheBucket: 7 }, 'k')
    assert(a.ok && b.ok && b.fromCache && b.value === a.value)
    assert.equal(f.calls, 1)
    const c = await call(w, 'gitlab-read', 'read', f, { cacheBucket: 7, fresh: true }, 'k')
    assert(c.ok && !c.fromCache)
    assert.equal(f.calls, 2)
    const d = await call(w, 'gitlab-read', 'read', f, { cacheBucket: 8 }, 'k')
    assert(d.ok && !d.fromCache)
    assert.equal(f.calls, 3)
    const e = await call(w, 'gitlab-read', 'read', f, { cacheBucket: 9 }, 'k')
    assert(!e.ok)
    const g = await call(w, 'gitlab-read', 'read', f, { cacheBucket: 9 }, 'k')
    assert(g.ok && !g.fromCache, 'a failure was not cached')
  }

  // 9. Masking: no token leaves the boundary.
  {
    const w = mk()
    const r = await call(w, 'wiki', 'read', fake([404]))
    assert(!r.ok && r.reason === 'core/external:not-found' && !r.evidence.error.includes('glpat-'))
    registerSecret('super-secret-value-123')
    const m = mask(
      'Authorization: Bearer abcdefghijklmnop12345 then super-secret-value-123 and https://u:pw@host/x?private_token=zzz',
    )
    assert(!/abcdefghijklmnop12345|super-secret|pw@|zzz/.test(m), m)
  }

  // 10. Scope check (E5) before any network, with repo / ref in the evidence.
  {
    const wctx = {
      idempotencyKey: 'k',
      scope: { repositories: ['g/a'], refPatterns: ['agent/**'] },
      correlation: {},
    }
    assert.equal(scopeRefusal('gitlab-git', 'push', wctx, 'g/a', 'agent/run-1/u1'), null)
    const r = scopeRefusal('gitlab-git', 'push', wctx, 'g/b', 'agent/x')
    assert(
      r &&
        r.kind === 'failed' &&
        r.reason === 'core/external:scope-rejected' &&
        r.evidence.repo === 'g/b',
    )
    assert(
      pathOrBasenameMatch('*.pem', 'a/b/key.pem') &&
        pathOrBasenameMatch('.env*', 'x/.env.local') &&
        !globMatch('agent/**', 'main'),
    )
  }

  // 11. credentialScan: content needed; placeholders pass; allow by glob / fingerprint.
  {
    assert.deepEqual(
      scanBlob('.env.example', 'API_KEY=<your-key>\nPASSWORD=changeme\nTOKEN=${TOKEN}\n'),
      [],
    )
    assert.deepEqual(scanBlob('certs/public.pem', '-----BEGIN CERTIFICATE-----\nMIIB\n'), [])
    assert.deepEqual(scanBlob('src/credentials.test.ts', 'const user = "x"\n'), [])
    const hits = scanBlob('.env', 'DB_PASSWORD=s3cr3t-r3al-value\n')
    assert(
      hits.length === 1 &&
        hits[0].pattern === 'secret-assignment' &&
        hits[0].fingerprint.startsWith('cs1:'),
    )
    const pat = scanBlob('src/a.ts', 'const t = "glpat-abcdefghijklmnopqrst"')
    assert(pat.length === 1 && pat[0].pattern === 'gitlab-pat')
    assert.deepEqual(
      unallowed(pat, { paths: [{ path: 'src/**', pattern: 'gitlab-pat' }], fingerprints: [] }),
      [],
    )
    assert.deepEqual(unallowed(pat, { paths: [], fingerprints: [pat[0].fingerprint] }), [])
    assert.equal(
      unallowed(pat, { paths: [{ path: 'src/**', pattern: 'private-key' }], fingerprints: [] })
        .length,
      1,
    )
  }

  // 13. breaker_state persistence and restore (needs the deployment database).
  if (process.env.DB_HOST) {
    // a throwaway schema (withScratchSchema), dropped at the end: nothing is left in the app schema
    await withScratchSchema(async (pool) => {
      await applySchemas(pool, ['ext.ports'])
      const subject = `provider:sc-${randomUUID().slice(0, 8)}` as Subject
      const w = mk(pool)
      for (let i = 0; i < 5; i++) await call(w, subject, 'write', fake([503]))
      const row = (
        await pool.query(`select state, outage_window_id from breaker_state where subject = $1`, [
          subject,
        ])
      ).rows[0]
      assert(
        row && row.state === 'open' && row.outage_window_id === `w-${subject}`,
        'open transition persisted',
      )
      const restarted = mk(pool)
      await restarted.load()
      assert.equal(
        restarted.breakerState(subject).state,
        'open',
        'restart starts from the last state',
      )
      await pool.query(`delete from breaker_state where subject = $1`, [subject])

      // Ticket projection (EXT §4.4): the internal tracker keeps the stage in its own column (not the six
      // statuses), the confirm reads it back; a ticket of an unconfigured source (deployment: Jira) is
      // port-unconfigured before any call; Jira maps a stage onto its own workflow.
      const store = new InternalTicketStore(pool)
      const ticketRow = await store.create('sc', {
        subject: 'projection',
        description: '',
        direction: 'DE→CN',
        ticketType: 'Feature',
        requirementRef: '',
        repo: 'g/a',
        project: '',
        line: '',
      })
      const ref = `AIWB-${ticketRow.seq}`
      const projected: string[] = []
      const relayFake = {
        sources: () => ['internal'],
        sourceOf: (id: string) => (id.startsWith('AIWB-') ? 'internal' : 'jira'),
        projectFlowStatus: async (_who: unknown, id: string, stage: string) => {
          projected.push(`${id}:${stage}`)
          await store.setFlowStatus('bot', id.slice(5), stage)
        },
        flowStatusReflects: async (_who: unknown, id: string, stage: string) =>
          (await store.get(id.slice(5)))?.flowStatus === stage,
      }
      const tport = new RelayTicketPort(
        relayFake as never,
        w,
        pool,
        async () => '2026-11-29T00:00:00Z' as DbTime,
      )
      const pw = {
        idempotencyKey: 'p'.repeat(64),
        scope: { repositories: ['g/a'], refPatterns: ['**'] },
        correlation: {},
      }
      const first = await tport.projectStatus(ref, { state: 'Specifying', round: 1 }, pw)
      assert(first.kind === 'applied' && !first.value.skipped, JSON.stringify(first))
      const stored = await store.get(ticketRow.seq)
      assert(
        stored?.flowStatus === 'Specifying' && stored.status === 'Open',
        'stage in flow_status; the human status untouched',
      )
      const same = await tport.projectStatus(ref, { state: 'Specifying', round: 1 }, pw)
      assert(same.kind === 'applied' && same.value.skipped === 'same-state')
      const conf = await tport.confirm({ kind: 'projectStatus', ref, state: 'Specifying' }, pw)
      assert(conf.kind === 'content' && conf.value.applied, 'read-back sees the stage')
      const jira = await tport.projectStatus('WB-7', { state: 'Planning', round: 2 }, pw)
      assert(
        jira.kind === 'failed' && jira.reason === 'core/plugin-host:port-unconfigured',
        'unconfigured source',
      )
      assert.deepEqual(projected, [`${ref}:Specifying`], 'nothing sent for the unconfigured source')
      assert.equal(relayStatusToJira(flowStageToRelay('Specifying')), 'Accepted')
      assert.equal(relayStatusToJira(flowStageToRelay('In Progress')), 'In Progress')
      assert.equal(relayStatusToJira(flowStageToRelay('Testing')), 'In Review')
      assert.equal(flowStageToRelay('toString'), 'toString', 'no prototype lookup')
      await pool
        .query(`delete from internal_ticket where seq = $1`, [ticketRow.seq])
        .catch(() => undefined)
      console.log('db part: ok')
    })
  } else {
    skipPart('ext-ports db part: breaker_state + ticket projection (no DB_HOST)')
  }

  await portMethodChecks(mk(), ctx)
  miscChecks()
  console.log('ext-ports selfcheck: all checks passed')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})

// ---------------------------------------------------------------- port methods (addendum)
// A fake GitLab answering by method + path; every request is recorded for body checks.
type Route = [string, RegExp, (url: URL, body: unknown) => [number, unknown]]
function fakeGitLab(routes: Route[], seen: Array<{ method: string; path: string; body: unknown }>) {
  return async (url: string, init?: RequestInit): Promise<Response> => {
    const u = new URL(url)
    const method = init?.method ?? 'GET'
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    seen.push({ method, path: u.pathname + u.search, body })
    const hit = routes.find(([m, re]) => m === method && re.test(u.pathname + u.search))
    const [status, json] = hit ? hit[2](u, body) : [404, { message: '404 Not Found' }]
    return new Response(JSON.stringify(json), {
      status,
      headers: { 'content-type': 'application/json' },
    })
  }
}
const b64 = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64')

async function portMethodChecks(w: OutboundWrapperService, ctx: CallContext): Promise<void> {
  const dbNow = async () => new Date().toISOString() as DbTime
  const wctx = {
    idempotencyKey: 'a'.repeat(64),
    scope: { repositories: ['g/a'], refPatterns: ['**'] },
    correlation: {},
  }
  const seen: Array<{ method: string; path: string; body: unknown }> = []
  const mr5 = {
    iid: 5,
    title: 'Draft: old',
    description: 'd',
    state: 'opened',
    sha: 'h5',
    source_branch: 's',
    target_branch: 'main',
  }
  const fetchFn = fakeGitLab(
    [
      ['GET', /^\/api\/v4\/projects\/g%2Fa$/, () => [200, { default_branch: 'main' }]],
      ['GET', /merge_base\?refs/, () => [200, { id: 'base1' }]],
      [
        'GET',
        /repository\/compare\?from=base1&to=feat/,
        () => [
          200,
          {
            commit: { id: 'head1' },
            commits: [{ id: 'c1', message: 'Add x\n\nbody\n\nAI-Contribution: full' }],
            diffs: [
              { new_path: 'a.ts', old_path: 'a.ts', diff: '@@ -1 +1 @@\n+x\n+y\n-z' },
              { new_path: 'b.ts', old_path: 'old.ts', renamed_file: true, diff: '' },
            ],
          },
        ],
      ],
      [
        'GET',
        /^\/api\/v4\/search\?/,
        () => [200, [{ project_id: 7, iid: 3, title: 'fix T-1', references: { full: 'g/b!3' } }]],
      ],
      ['GET', /merge_requests\/5$/, () => [200, mr5]],
      [
        'PUT',
        /merge_requests\/5$/,
        (_u, b) => [
          200,
          {
            ...mr5,
            ...(b as object),
            state: (b as { state_event?: string }).state_event === 'close' ? 'closed' : 'opened',
          },
        ],
      ],
      [
        'PUT',
        /merge_requests\/5\/merge$/,
        () => [200, { ...mr5, state: 'merged', merge_commit_sha: 'm1' }],
      ],
      ['GET', /merge_requests\/6$/, () => [200, { ...mr5, iid: 6, changes_count: '3' }]],
      [
        'GET',
        /merge_requests\/6\/notes/,
        () => [
          200,
          [
            { system: false, body: 'hi' },
            { system: true, body: 'added 2 commits', created_at: '2026-11-01T00:00:00Z' },
          ],
        ],
      ],
      [
        'GET',
        /protected_branches\/main$/,
        () => [
          200,
          {
            push_access_levels: [{ access_level_description: 'Maintainers' }],
            merge_access_levels: [{ access_level_description: 'Developers + Maintainers' }],
            allow_force_push: false,
          },
        ],
      ],
    ],
    seen,
  )
  const host = new GitLabGitHost(
    {
      baseUrl: 'https://gl.test',
      readToken: 'read-token-123456',
      writeToken: 'write-token-123456',
      botName: 'bot',
      botEmail: 'bot@x',
    },
    w,
    { pool: null, health: null, dbNow, fetchFn },
  )
  const none = new GitLabGitHost(null, w, { pool: null, health: null, dbNow })

  const cmp = await host.compare('g/a', '', 'feat', ctx)
  assert(cmp.kind === 'content', JSON.stringify(cmp))
  assert.equal(cmp.value.base, 'base1')
  assert.equal(cmp.value.head, 'head1')
  assert.deepEqual(
    cmp.value.files.map((f) => [f.path, f.status, f.added, f.removed, f.oldPath]),
    [
      ['a.ts', 'modified', 2, 1, undefined],
      ['b.ts', 'renamed', 0, 0, 'old.ts'],
    ],
  )
  assert.deepEqual(cmp.value.commits[0], {
    sha: 'c1',
    subject: 'Add x',
    body: 'body\n\nAI-Contribution: full',
    trailers: { 'AI-Contribution': 'full' },
  })

  const disc = await host.discoverRepoCandidates('g/a', 'T-1', ctx)
  assert(
    disc.kind === 'content' && disc.value.map((d) => d.repo).join() === 'g/a,g/b',
    JSON.stringify(disc),
  )

  const act = await host.readMrActivity({ project: 'g/a', iid: 6 }, ctx)
  assert.deepEqual(act.kind === 'content' && act.value, {
    lastPushAt: '2026-11-01T00:00:00Z',
    changedFiles: 3,
  })

  const pb = await host.readProtectedBranch('g/a', 'main', ctx)
  assert(
    pb.kind === 'content' &&
      pb.value.protected &&
      pb.value.pushAccess[0] === 'Maintainers' &&
      !pb.value.allowForcePush,
  )
  const unprot = await host.readProtectedBranch('g/a', 'dev', ctx)
  assert(unprot.kind === 'content' && !unprot.value.protected)

  const closed = await host.closeMr({ project: 'g/a', iid: 5 }, wctx)
  assert.equal(closed.kind, 'applied')
  assert.deepEqual(
    seen.find((x) => x.method === 'PUT' && /merge_requests\/5$/.test(x.path))?.body,
    { state_event: 'close' },
  )
  const outOfScope = await host.closeMr({ project: 'g/zz', iid: 5 }, wctx)
  assert(outOfScope.kind === 'failed' && outOfScope.reason === 'core/external:scope-rejected')

  seen.length = 0
  const upd = await host.updateMr({ project: 'g/a', iid: 5 }, { title: 'New title' }, wctx)
  assert.equal(upd.kind, 'applied')
  assert.deepEqual(seen.find((x) => x.method === 'PUT')?.body, { title: 'New title' })
  const same = await host.updateMr({ project: 'g/a', iid: 5 }, { title: 'Draft: old' }, wctx)
  assert(same.kind === 'applied' && same.confirmedByReadBack, 'same values: no write')

  seen.length = 0
  const merged = await host.merge(
    { project: 'g/a', iid: 5 },
    { ...wctx, expect: 'h5', message: 'Squash\n\nReviewed-By: x' },
  )
  assert.deepEqual(merged.kind === 'applied' && merged.value, { mergeSha: 'm1' })
  assert.deepEqual(seen.find((x) => /\/merge$/.test(x.path))?.body, {
    sha: 'h5',
    merge_commit_message: 'Squash\n\nReviewed-By: x',
    squash_commit_message: 'Squash\n\nReviewed-By: x',
  })

  // commitFiles (PKT open-mr): missing branch → one commit from the start branch with create/update
  // actions; files already equal → applied with the head, no second commit (idempotent by content).
  const repoFiles = new Map<string, string>([
    ['main:keep.txt', 'same'],
    ['main:old.txt', 'v1'],
  ])
  let tbHead: string | null = null
  const commits: unknown[] = []
  const cf = fakeGitLab(
    [
      [
        'GET',
        /repository\/branches\/tb$/,
        () =>
          tbHead ? [200, { commit: { id: tbHead } }] : [404, { message: '404 Branch Not Found' }],
      ],
      [
        'GET',
        /repository\/files\//,
        (u) => {
          const path = decodeURIComponent(u.pathname.split('/files/')[1])
          const v = repoFiles.get(`${u.searchParams.get('ref')}:${path}`)
          return v === undefined
            ? [404, { message: '404 File Not Found' }]
            : [200, { content: Buffer.from(v).toString('base64'), encoding: 'base64' }]
        },
      ],
      [
        'POST',
        /repository\/commits$/,
        (_u, b) => {
          commits.push(b)
          for (const a of (b as { actions: Array<{ file_path: string; content: string }> }).actions)
            repoFiles.set(`tb:${a.file_path}`, a.content)
          for (const [k, v] of [...repoFiles])
            if (k.startsWith('main:') && !repoFiles.has(`tb:${k.slice(5)}`))
              repoFiles.set(`tb:${k.slice(5)}`, v)
          tbHead = `c${commits.length}`
          return [201, { id: tbHead }]
        },
      ],
      [
        'GET',
        /repository\/tree\?/,
        (u) =>
          u.searchParams.get('page') === '1'
            ? [
                200,
                [
                  { type: 'blob', path: 'go.mod' },
                  { type: 'tree', path: 'a' },
                  { type: 'blob', path: 'a/b/c/d/deep.json' },
                  { type: 'blob', path: 'a/package.json' },
                ],
              ]
            : [200, []],
      ],
    ],
    [],
  )
  const ch = new GitLabGitHost(
    {
      baseUrl: 'https://gl.test',
      readToken: 'read-token-123456',
      writeToken: 'write-token-123456',
      botName: 'bot',
      botEmail: 'bot@x',
    },
    w,
    { pool: null, health: null, dbNow, fetchFn: cf },
  )
  const files = { 'keep.txt': 'same', 'old.txt': 'v2', 'new.txt': 'n' }
  const req = { project: 'g/a', branch: 'tb', startBranch: 'main', message: 'feat: x', files }
  const c1 = await ch.commitFiles(req, wctx)
  assert.deepEqual(c1.kind === 'applied' && c1.value, { headSha: 'c1' })
  assert.deepEqual(commits[0], {
    branch: 'tb',
    start_branch: 'main',
    commit_message: 'feat: x',
    actions: [
      { action: 'update', file_path: 'old.txt', content: 'v2' },
      { action: 'create', file_path: 'new.txt', content: 'n' },
    ],
  })
  const c2 = await ch.commitFiles(req, wctx)
  assert(
    c2.kind === 'applied' && c2.value.headSha === 'c1' && c2.confirmedByReadBack,
    'a repeat commits nothing',
  )
  assert.equal(commits.length, 1)
  const cScope = await ch.commitFiles({ ...req, project: 'g/zz' }, wctx)
  assert(cScope.kind === 'failed' && cScope.reason === 'core/external:scope-rejected')
  assert.equal((await ch.commitFiles({ ...req, files: {} }, wctx)).kind, 'refused')
  const lt = await ch.listTree('g/a', 'main', { maxDepth: 3 }, ctx)
  assert.deepEqual(lt.kind === 'content' && lt.value, {
    paths: ['go.mod', 'a/package.json'],
    truncated: false,
  })
  assert(
    ((await none.commitFiles(req, wctx)) as { reason?: string }).reason ===
      'core/plugin-host:port-unconfigured',
  )
  assert(
    ((await none.listTree('g/a', 'main', { maxDepth: 3 }, ctx)) as { reason?: string }).reason ===
      'core/plugin-host:port-unconfigured',
  )

  for (const r of [
    await none.compare('g/a', '', 'x', ctx),
    await none.discoverRepoCandidates('g/a', 'T', ctx),
    await none.readMrActivity({ project: 'g/a', iid: 1 }, ctx),
    await none.readProtectedBranch('g/a', 'm', ctx),
  ]) {
    assert(r.kind === 'failed' && r.reason === 'core/plugin-host:port-unconfigured')
  }
  for (const r of [
    await none.closeMr({ project: 'g/a', iid: 1 }, wctx),
    await none.updateMr({ project: 'g/a', iid: 1 }, { title: 't' }, wctx),
  ]) {
    assert(r.kind === 'failed' && r.reason === 'core/plugin-host:port-unconfigured')
  }

  // ConfigRepoPort: profile + binding, three distinct outcomes (fix-5 NEW-8), path policy, ladder, runtime binding.
  const C = '/api/v4/projects/cfg%2Frepo/repository/files/'
  const binding = {
    profiles: { node: { credentialAllow: [{ path: 'test/**' }] } },
    pathPolicy: { sensitive: ['secrets/**'], ci: ['.gitlab-ci.yml'] },
    ladder: [{ entry: 'staging' }],
    runtime: { active: true, env: 'staging' },
  }
  const cfgFetch = fakeGitLab(
    [
      [
        'GET',
        new RegExp('^' + C.replace(/\//g, '\\/') + 'profiles%2Fnode\\.json'),
        () => [
          200,
          {
            content: b64({ commands: { test: ['npm', 'test'] }, image: 'node:22' }),
            encoding: 'base64',
            blob_id: 'bp',
            commit_id: 'rev1',
          },
        ],
      ],
      [
        'GET',
        new RegExp('^' + C.replace(/\//g, '\\/') + 'profiles%2Fbroken\\.json'),
        () => [
          200,
          {
            content: Buffer.from('{nope').toString('base64'),
            encoding: 'base64',
            commit_id: 'rev1',
          },
        ],
      ],
      [
        'GET',
        new RegExp('^' + C.replace(/\//g, '\\/') + 'bindings%2Fg%2Fa\\.json'),
        () => [
          200,
          { content: b64(binding), encoding: 'base64', blob_id: 'bb', commit_id: 'rev1' },
        ],
      ],
    ],
    [],
  )
  const cfgPort = new GitLabConfigRepoPort(
    {
      baseUrl: 'https://gl.test',
      repo: 'cfg/repo',
      ref: 'main',
      readToken: 'cfg-read-token-1',
      profilesPath: 'profiles',
      bindingsPath: 'bindings',
    },
    w,
    cfgFetch,
  )
  const prof = await cfgPort.readRuntimeProfile({ repo: 'g/a', name: 'node', ref: null }, ctx)
  assert(
    prof.kind === 'content' &&
      prof.value.image === 'node:22' &&
      prof.value.source.declPath === 'bindings/g/a.json' &&
      prof.value.configRev === 'rev1',
    JSON.stringify(prof),
  )
  const unknown = await cfgPort.readRuntimeProfile({ repo: 'g/a', name: 'nope' }, ctx)
  assert(unknown.kind === 'failed' && unknown.reason === 'core/external:profile-unknown')
  const unbound = await cfgPort.readRuntimeProfile({ repo: 'g/b', name: 'node' }, ctx)
  assert.deepEqual(unbound, { kind: 'absent', why: 'not-yet' })
  const broken = await cfgPort.readRuntimeProfile({ repo: 'g/a', name: 'broken' }, ctx)
  assert(broken.kind === 'failed' && broken.reason === 'core/external:malformed')
  const pol = await cfgPort.readPathPolicy('g/a', ctx)
  assert.deepEqual(pol.kind === 'content' && pol.value, {
    sensitive: ['secrets/**'],
    ui: [],
    protected: [],
    ci: ['.gitlab-ci.yml'],
  })
  assert.equal((await cfgPort.readPathPolicy('g/b', ctx)).kind, 'absent')
  const lad = await cfgPort.readLadder('g/a', ctx)
  assert(lad.kind === 'content' && lad.value.length === 1)
  const rb = await cfgPort.readRuntimeBinding('g/a', ctx)
  assert(rb.kind === 'content' && rb.value.active && rb.value.env === 'staging')
  const cfgNone = new GitLabConfigRepoPort(null, w)
  for (const r of [
    await cfgNone.readPathPolicy('g/a', ctx),
    await cfgNone.readRuntimeProfile({ repo: 'g/a', name: 'node' }),
    await cfgNone.readLadder('g/a', ctx),
    await cfgNone.readRuntimeBinding('g/a', ctx),
  ]) {
    assert(r.kind === 'failed' && r.reason === 'core/plugin-host:port-unconfigured')
  }
  const pbNone = await cfgNone.proposeBinding({ repo: 'g/a', binding: {} }, { ...wctx, expect: '' })
  assert(pbNone.kind === 'failed' && pbNone.reason === 'core/plugin-host:port-unconfigured')

  // Ticket: clarification answers follow a workbench question; amendments read SAT's view.
  const answers = answersFrom([
    { author: 'pre@x', text: 'before any question', at: '2026-11-01T00:00:00Z' },
    { author: 'bot@x', text: 'Please clarify\n\n[wb-effect:abc123]', at: '2026-11-02T00:00:00Z' },
    { author: 'dev@x', text: 'Use option B', at: '2026-11-03T00:00:00Z' },
  ])
  assert.deepEqual(answers, [
    {
      questionId: 'wb-effect:abc123',
      answer: 'Use option B',
      by: 'dev@x',
      at: '2026-11-03T00:00:00Z',
    },
  ])
  const relay = {
    sourceOf: () => 'erpnext',
    get: async () => ({
      comments: [
        { author: 'bot', text: 'q [wb-effect:q1]', at: '1' },
        { author: 'u', text: 'a', at: '2' },
      ],
    }),
  }
  const missingView = {
    query: async () => {
      throw Object.assign(new Error('relation does not exist'), { code: '42P01' })
    },
    connect: async () => {
      throw new Error('unused')
    },
  }
  const tp = new RelayTicketPort(relay as never, w, missingView as never, dbNow)
  const am = await tp.readAmendments('T-1', ctx)
  assert(am.kind === 'failed' && am.reason === 'core/plugin-host:port-unconfigured')
  const withView = {
    query: async () => ({
      rows: [{ text: 'add retry', accepted_by: 'user:a', accepted_at: '2026-11-04T00:00:00Z' }],
    }),
    connect: async () => {
      throw new Error('unused')
    },
  }
  const am2 = await new RelayTicketPort(relay as never, w, withView as never, dbNow).readAmendments(
    'T-1',
    ctx,
  )
  assert(
    am2.kind === 'content' &&
      am2.value[0].sourceMarker === 'advisor' &&
      am2.value[0].text === 'add retry',
  )
  const ans = await tp.readClarificationAnswers('T-1', ctx)
  assert(
    ans.kind === 'content' &&
      ans.value[0].questionId === 'wb-effect:q1' &&
      ans.value[0].answer === 'a',
  )
  assert.equal(
    (await new RelayTicketPort(relay as never, w, null, dbNow).readAmendments('T-1', ctx)).kind,
    'failed',
  )

  // CiCauseSource over ci_cause_current: absent until decided, port-unconfigured before CIO.
  const ciRows = {
    query: async (_sql: string, p: unknown[]) => ({
      rows:
        p[1] === 'sha1'
          ? [
              {
                r: {
                  sha: 'sha1',
                  pipeline_id: 9,
                  mr_iid: 5,
                  cause: 'code',
                  decided_at: 't',
                  version: 2,
                  jobs: [{ name: 'test', status: 'failed' }],
                },
              },
            ]
          : [],
    }),
  }
  const ci = new DbCiCauseSource(ciRows as never, dbNow)
  const cur = await ci.current({ project: 'g/a', of: 'mrHead', sha: 'sha1' }, ctx)
  assert(
    cur.kind === 'content' &&
      cur.value.cause === 'code' &&
      cur.value.pipelineId === 9 &&
      cur.value.jobs.length === 1,
  )
  assert.deepEqual(await ci.current({ project: 'g/a', of: 'mergeCommit', sha: 'other' }, ctx), {
    kind: 'absent',
    why: 'not-yet',
  })
  assert.deepEqual(await ci.current({ project: 'g/a', of: 'mrHead', sha: null }, ctx), {
    kind: 'absent',
    why: 'not-yet',
  })
  const ciNone = await new DbCiCauseSource(missingView as never, dbNow).read(9, ctx)
  assert(ciNone.kind === 'failed' && ciNone.reason === 'core/plugin-host:port-unconfigured')

  // Identity and ConnectorOAuth.
  const ident = new UsersIdentity({
    users: async () => [
      { id: 1, name: 'A', email: 'a@de.example.com', role: 'Admin' },
      { id: 2, name: 'O', email: 'o@de.example.com', role: 'Operator' },
    ],
    bots: { gitlab: { name: 'bot', email: 'bot@x', credentialId: 'c' } },
    operationsRole: 'Operator',
  })
  assert.equal(
    await ident.principalOf({ identity: { username: 'alice', role: 'Admin' } }),
    'user:alice',
  )
  const rp = await ident.resolvePrincipals(['role:Admin', 'email:nobody@x', 'user:bot'])
  assert.deepEqual(
    rp.map((r) => [r.userIds, r.active, r.bot]),
    [
      [['1'], true, false],
      [[], false, false],
      [[], true, true],
    ],
  )
  assert.deepEqual(await ident.byRole('operations'), ['email:o@de.example.com'])
  assert.equal(ident.bot('gitlab-write').name, 'bot')
  const access = {
    gitlabToken: async (o: string) =>
      o === 'alice' ? { value: 'tok', kind: 'bearer' as const } : null,
    erpnextAuthHeader: async () => null,
    jiraAuthHeader: async () => null,
    status: async (o: string) =>
      o === 'alice'
        ? { configured: true }
        : { configured: true, needsReconnect: true, reconnectReason: 'refused' as const },
    disconnect: async () => undefined,
  }
  const oauth = new ConnectorAccessOAuth(access, dbNow)
  const tok = await oauth.accessToken('alice::gitlab', ctx)
  assert(tok.kind === 'content' && tok.value === 'tok')
  assert.deepEqual(await oauth.accessToken('bob::gitlab', ctx), { kind: 'absent', why: 'not-yet' })
  assert.deepEqual(await oauth.testConnection('bob::gitlab'), {
    ok: false,
    status: 502,
    error: 'reconnect needed (refused)',
  })
  await assert.rejects(oauth.confirmRebind('bob::gitlab', 'role:Admin'))
  const oNone = await new ConnectorAccessOAuth(null, dbNow).accessToken('alice::gitlab', ctx)
  assert(oNone.kind === 'failed' && oNone.reason === 'core/plugin-host:port-unconfigured')

  // ClusterPort.logs: tail of the Pod log through the wrapper; 404 absent; unconfigured.
  const k8s: ClusterConfig = {
    conn: {
      server: 'https://k.test',
      namespace: 'wb',
      insecureSkipTlsVerify: false,
      source: 'kubeconfig',
    },
    request: async (s) =>
      s.path.includes('/pods/p1/log')
        ? { status: 200, body: 'line1\nline2\nlast-line' }
        : { status: 404, body: '{}' },
    openExec: () => {
      throw new Error('unused')
    },
  }
  const cl = new K8sClusterPort(k8s, w)
  const lg = await cl.logs('wb', 'p1', 9, ctx)
  assert.deepEqual(lg.kind === 'content' && lg.value, 'last-line')
  assert.equal((await cl.logs('wb', 'gone', 9, ctx)).kind, 'absent')
  const lgNone = await new K8sClusterPort(null, w).logs('wb', 'p1', 9, ctx)
  assert(lgNone.kind === 'failed' && lgNone.reason === 'core/plugin-host:port-unconfigured')
  assert.equal(tailOf('ääää', 3), 'ä')

  // Wiki deletePage (P4-PKD-C): expect = current revision, a missing page is applied, one authorisation
  // per execution consumed once per page; unconfigured → port-unconfigured.
  {
    let pageContent: string | null = '# Old\n'
    const deleted: string[] = []
    const wikiFetch = fakeGitLab(
      [
        [
          'GET',
          /\/projects\/g%2Fwiki\/wikis\/old$/,
          () =>
            pageContent === null
              ? [404, {}]
              : [200, { title: 'old', content: pageContent, format: 'markdown' }],
        ],
        [
          'DELETE',
          /\/projects\/g%2Fwiki\/wikis\/old$/,
          (u) => (deleted.push(u.pathname), (pageContent = null), [200, {}]),
        ],
      ],
      [],
    )
    const consumed: Array<{ id: string; idem: string; page: string }> = []
    const pool = {
      query: async (sql: string, params: unknown[]) => {
        if (sql.startsWith('select idem_key, page from wiki_authorization'))
          return {
            rows: consumed
              .filter((c) => c.id === params[0])
              .map((c) => ({ idem_key: c.idem, page: c.page })),
          }
        if (sql.startsWith('select state, idem_key from effect_execution'))
          return { rows: [{ state: 'inFlight', idem_key: 'idem-1' }] }
        if (sql.startsWith('insert into wiki_authorization'))
          return (
            consumed.push({
              id: String(params[0]),
              idem: String(params[1]),
              page: String(params[2]),
            }),
            { rows: [] }
          )
        throw new Error(`unexpected sql ${sql}`)
      },
    }
    const wiki = new GitLabWikiPort(
      { baseUrl: 'https://gl.test', token: 'wiki-token-123456', wikis: ['g/wiki'] },
      w,
      pool as never,
      wikiFetch,
    )
    const wc = {
      idempotencyKey: 'idem-1',
      scope: { repositories: ['g/wiki'], refPatterns: [] },
      correlation: {},
    }
    const stale = await wiki.deletePage('g/wiki:old', {
      ...wc,
      expect: 'sha256:other',
      authorizationId: '41',
    })
    assert.equal(stale.kind, 'version-mismatch', JSON.stringify(stale))
    const del = await wiki.deletePage('g/wiki:old', {
      ...wc,
      expect: revisionOf('# Old\n'),
      authorizationId: '41',
    })
    assert(del.kind === 'applied' && deleted.length === 1, JSON.stringify(del))
    const again = await wiki.deletePage('g/wiki:old', {
      ...wc,
      expect: revisionOf('# Old\n'),
      authorizationId: '41',
    })
    assert(
      again.kind === 'applied' && deleted.length === 1,
      'a replay is answered from the consumed authorisation',
    )
    const conf = await wiki.confirm({ kind: 'delete', page: 'g/wiki:old' }, wc)
    assert(conf.kind === 'content' && conf.value.applied, JSON.stringify(conf))
    const other = await wiki.deletePage('g/wiki:old', {
      ...wc,
      idempotencyKey: 'idem-2',
      expect: '',
      authorizationId: '41',
    })
    assert(
      other.kind === 'failed' && other.reason === 'core/external:scope-rejected',
      'an authorisation never serves another effect',
    )
    const wikiNone = await new GitLabWikiPort(null, w, null).deletePage('g/wiki:old', {
      ...wc,
      expect: '',
      authorizationId: '41',
    })
    assert(wikiNone.kind === 'failed' && wikiNone.reason === 'core/plugin-host:port-unconfigured')
  }
}

// ---------------------------------------------------------------- miscellaneous helpers
// 12. Normalisation helpers: agent trailers stripped, server-only trailer keys found.
function miscChecks(): void {
  assert.equal(
    stripTrailers('Fix it\n\nbody\n\nSigned-off-by: a <a@b>\nAI-Contribution: full\n'),
    'Fix it\n\nbody',
  )
  assert.deepEqual(trailerKeys('x\n\nWb-Run: 1\nFoo: 2'), ['Wb-Run', 'Foo'])
}
