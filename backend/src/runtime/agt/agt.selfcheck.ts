// AGT selfcheck. Run from backend/ with required env/DB:
//   set -a && . ./.env && set +a && npx ts-node --transpile-only src/runtime/agt/agt.selfcheck.ts
// Part 1 (no database): fingerprint and admission invariants. Part 2 (dev Postgres): the audit row,
// the bounded in-process queue, restart re-queue and the change-list gate. Rows it writes are removed.
import { randomUUID } from 'node:crypto'
import { strict as assert } from 'node:assert'
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Pool } from 'pg'
import { applySchemas } from '../../engine/shell/schema-registry'
import './agt.schema'
import { ADAPTER_FACTORIES } from './cli/adapters'
import { MODEL_TOKEN_REF, launchesBlind } from './cli/launch-refs'
import { validateChangeSet } from './inprocess/changeset'
import { InProcessAgentsService, DEFAULT_INPROCESS } from './inprocess/in-process-agents.service'
import type { ModelRoutePort } from './model-route.port'
import { AgentRegistryService } from './registry/agent-registry.service'
import { decide, type AdmitDeps } from './registry/admit'
import { canonicalJson } from '../../core/util/canonical-json'
import { parseRegistry } from './registry/registry-file'
import type { AdmitRequest } from './agt.types'

const PURPOSES = [
  'attempt-agent:claude-code',
  'attempt-agent:opencode',
  'textgen:doc-review',
  'textgen:docs-agent',
  'docs-workspace',
]
const route: ModelRoutePort = {
  listPurposes: async () =>
    PURPOSES.map((name) => ({ name, tools: false, countsToBudget: false, localOnly: false })),
  routeIndependent: async (a, b) => a !== b,
  call: async (_c, req) => ({ text: `echo:${req.user}` }),
}

// ---------- fixture registry on disk ----------
const base = mkdtempSync(join(tmpdir(), 'agt-selfcheck-'))
mkdirSync(join(base, 'agents'))
writeFileSync(join(base, 'agents/guide.md'), 'guide v1')
writeFileSync(join(base, 'agents/prompt.md'), 'prompt v1')
writeFileSync(join(base, 'agents/src.ts'), 'source v1')

const owner = `owner: { person: P, failureOwners: { business: B, harness: H } }`
const guard = `guardrail: { egress: [backend], push: ['agent/**'], tools: [read, write], writableScope: [src/], user: '1000' }`
const tuning = (extra = '') =>
  `tuning: { modelTier: flash, tools: [read], mcp: [], budget: { durationSec: 60, tokens: 1000 }, guide: agents/guide.md, prompts: [agents/prompt.md], innerLoop: none, subagents: false ${extra} }`
const pod = (id: string, more: string) =>
  `  - { id: ${id}, kind: pod, agentRole: r, ${owner}, cli: [claude-code, opencode], failureModes: [harness], purposes: ['attempt-agent:claude-code'], ${more} }`

const yaml = (agents: string[]) => `
schemaVersion: 1
tierTable:
  - { tier: flash, cli: claude-code, model: m-flash-cc }
  - { tier: strong, cli: claude-code, model: m-strong-cc }
  - { tier: flash, cli: opencode, model: m-flash-oc }
cliAllowList: [claude-code, opencode]
platformEgress:
  - { name: backend, host: backend.local, port: 3002 }
  - { name: llm, host: api.anthropic.com, port: 443 }
  - { name: ghost, host: ghost.invalid, port: 443 }
agents:
${agents.join('\n')}
`

const ok = async (): Promise<boolean> => true
const resolveHost = async (h: string): Promise<boolean> => h !== 'ghost.invalid'
const depsFor = (agents: string[]): AdmitDeps => ({
  content: parseRegistry(yaml(agents), base),
  route,
  purposes: async () => new Set(PURPOSES),
  resolveHost,
  adapter: (c) => ADAPTER_FACTORIES[c]?.(),
})
const req = (agentId: string, extra: Partial<AdmitRequest> = {}): AdmitRequest => ({
  agentId,
  usage: 'attempt',
  cliFamily: 'claude-code',
  correlation: { runId: 'r1' },
  ...extra,
})
const refusedWith = async (
  agents: string[],
  r: AdmitRequest,
  reason: string,
  label: string,
): Promise<void> => {
  const d = await decide(r, depsFor(agents))
  assert.equal(d.status, 'refused', `${label}: expected refusal, got ${d.status}`)
  assert.equal(d.status === 'refused' && d.reason, reason, label)
}

async function part1(): Promise<void> {
  const good = pod('worker', `${tuning()}, ${guard}`)

  // admitted: version is derived, 12 hex, credential never in env
  const d = await decide(req('worker'), depsFor([good]))
  if (d.status !== 'registered') throw new Error(`expected registered, got ${JSON.stringify(d)}`)
  assert.match(d.version, /^[0-9a-f]{12}$/)
  assert.equal(d.model, 'm-flash-cc')
  assert.ok(d.launch)
  const env = d.launch!.env
  assert.ok(
    Object.values(env).every((v) => !/sk-|Bearer /.test(v)),
    'env holds no credential',
  )
  assert.equal(
    env.ANTHROPIC_API_KEY,
    MODEL_TOKEN_REF,
    'credential variable carries the reference only',
  )
  assert.equal(
    env.ANTHROPIC_MODEL,
    'wb-author',
    'the model name never reaches the Pod (alias only)',
  )
  assert.equal(d.launch!.argv.includes('m-flash-cc'), false)

  // fingerprint invariants: stable, per CLI, content-sensitive, hand-written version key rejected
  const again = await decide(req('worker'), depsFor([good]))
  assert.equal(
    again.status === 'refused' ? '' : again.version,
    d.version,
    'same inputs, same version',
  )
  const oc = await decide(req('worker', { cliFamily: 'opencode' }), depsFor([good]))
  assert.notEqual(oc.status === 'refused' ? '' : oc.version, d.version, 'a CLI is a version input')
  writeFileSync(join(base, 'agents/guide.md'), 'guide v2')
  const changed = await decide(req('worker'), depsFor([good]))
  assert.notEqual(
    changed.status === 'refused' ? '' : changed.version,
    d.version,
    'guide content changes the version',
  )
  writeFileSync(join(base, 'agents/guide.md'), 'guide v1')
  assert.equal(
    canonicalJson({ b: 1, a: [2, { d: 1, c: 2 }] }),
    canonicalJson({ a: [2, { c: 2, d: 1 }], b: 1 }),
  )
  await refusedWith(
    [pod('worker', `${tuning()}, ${guard}, version: abc123`)],
    req('worker'),
    'core/agent:config-contradiction',
    'hand-written version',
  )

  // default deny table: one row per refusal reason
  await refusedWith([good], req('nobody'), 'core/agent:unregistered', 'no row')
  await refusedWith(
    [good],
    req('worker', { cliFamily: 'gemini' }),
    'core/agent:cli-not-allowed',
    'cli not listed',
  )
  await refusedWith(
    [good],
    req('worker', { cliFamily: undefined }),
    'core/agent:cli-not-allowed',
    'several clis, none named',
  )
  await refusedWith(
    [pod('worker', `${tuning().replace('flash', 'standard')}, ${guard}`)],
    req('worker'),
    'core/agent:unknown-tier',
    'tier not mapped: no default row',
  )
  await refusedWith(
    [
      pod(
        'worker',
        `${tuning(', innerReviewerTier: flash').replace('innerLoop: none', 'innerLoop: single-reviewer')}, ${guard}`,
      ),
    ],
    req('worker'),
    'core/agent:same-model',
    'inner reviewer model equals the author model',
  )
  const noOwner = pod('worker', `${tuning()}, ${guard}`).replace(
    owner + ',',
    'owner: { person: " ", failureOwners: { business: B, harness: H } },',
  )
  await refusedWith([noOwner], req('worker'), 'core/agent:no-owner', 'blank owner')
  await refusedWith(
    [good.replace("'attempt-agent:claude-code'", "'no-such-purpose'")],
    req('worker'),
    'core/agent:purpose-unregistered',
    'unknown purpose',
  )
  await refusedWith(
    [pod('worker', tuning())],
    req('worker'),
    'core/agent:guardrail-missing',
    'no guardrail',
  )
  await refusedWith(
    [pod('worker', `${tuning()}, ${guard.replace("'1000'", 'root')}`)],
    req('worker'),
    'core/agent:root-user',
    'root',
  )
  await refusedWith(
    [pod('worker', `${tuning()}, ${guard.replace("'1000'", "'0:0'")}`)],
    req('worker'),
    'core/agent:root-user',
    'uid 0',
  )
  await refusedWith(
    [pod('worker', `${tuning()}, ${guard.replace('egress: [backend]', 'egress: []')}`)],
    req('worker'),
    'core/agent:empty-egress',
    'empty egress of a pod agent',
  )
  await refusedWith(
    [pod('worker', `${tuning()}, ${guard.replace('egress: [backend]', 'egress: [nowhere]')}`)],
    req('worker'),
    'core/agent:undeclared-host',
    'host not in platformEgress',
  )
  await refusedWith(
    [pod('worker', `${tuning()}, ${guard.replace('egress: [backend]', 'egress: [llm]')}`)],
    req('worker'),
    'core/agent:undeclared-host',
    'a provider host cannot be named',
  )
  await refusedWith(
    [pod('worker', `${tuning()}, ${guard.replace('egress: [backend]', 'egress: [ghost]')}`)],
    req('worker'),
    'core/agent:egress-unresolvable',
    'unresolvable host',
  )
  await refusedWith(
    [pod('worker', `${tuning().replace('tools: [read]', 'tools: [read, bash]')}, ${guard}`)],
    req('worker'),
    'core/agent:undeclared-tool',
    'tool not in the guardrail',
  )
  await refusedWith(
    [pod('worker', `${tuning()}, ${guard.replace('[src/]', '[.git/hooks]')}`)],
    req('worker'),
    'core/agent:config-contradiction',
    'writableScope never .git',
  )
  const none = await decide(req('worker'), { ...depsFor([good]), content: null })
  assert.equal(none.status === 'refused' && none.reason, 'core/agent:registry-unreadable')

  // exemption waives registration only (K-115): still routed and guarded
  const exempt = (more: string) =>
    pod(
      'ex',
      `${tuning()}, ${guard}, exemption: { kind: mock-cli, reason: offline }, ${more}`,
    ).replace(owner + ',', '')
  const ex = await decide(req('ex'), depsFor([exempt('')]))
  assert.equal(ex.status, 'exempt', 'exempt row without owner is admitted')
  await refusedWith(
    [exempt('').replace("'attempt-agent:claude-code'", "'no-such-purpose'")],
    req('ex'),
    'core/agent:purpose-unregistered',
    'exempt still needs a registered purpose',
  )
  await refusedWith(
    [exempt('').replace("'1000'", 'root')],
    req('ex'),
    'core/agent:root-user',
    'exempt still guarded',
  )

  // reviewer independence is the reviewer purpose's route against the author's model (per call in MGW)
  const reviewer = `  - { id: 'agent:rev', kind: reviewer, agentRole: r, ${owner}, cli: [in-process], failureModes: [judgment], purposes: ['textgen:doc-review'], sources: [agents/src.ts] }`
  const sameRoute: AdmitDeps = {
    ...depsFor([good, reviewer]),
    route: { ...route, routeIndependent: async () => false },
  }
  const rv = await decide(
    {
      agentId: 'agent:rev',
      usage: 'lane',
      authorAgentId: 'worker',
      cliFamily: 'claude-code',
      correlation: {},
    },
    sameRoute,
  )
  assert.equal(rv.status === 'refused' && rv.reason, 'core/agent:same-model')
  const rv2 = await decide(
    {
      agentId: 'agent:rev',
      usage: 'lane',
      authorAgentId: 'worker',
      cliFamily: 'claude-code',
      correlation: {},
    },
    depsFor([good, reviewer]),
  )
  assert.equal(rv2.status, 'registered')

  // adapters: usage once per message id, cut vs end, session id shape, blind run
  const cc = ADAPTER_FACTORIES['claude-code']()
  const line = JSON.stringify({
    type: 'assistant',
    message: {
      id: 'm1',
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 },
      content: [],
    },
  })
  const a = cc.parseEvent(line)
  const b = cc.parseEvent(line)
  assert.deepEqual(a, b)
  assert.equal(a[0].type === 'usage-delta' && a[0].messageId, 'm1')
  assert.equal(
    cc
      .parseEvent(
        JSON.stringify({ type: 'result', subtype: 'success', usage: { input_tokens: 1 } }),
      )
      .at(-1)?.type,
    'turn-end',
  )
  assert.equal(
    cc.parseEvent(JSON.stringify({ type: 'result', is_error: true })).at(-1)?.type,
    'stream-cut',
  )
  assert.deepEqual(cc.parseEvent('not json'), [])
  const ctx = {
    prompt: 'p',
    tools: ['read'],
    mcp: [],
    budget: { tokens: 1, durationSec: 1 },
    modelAlias: 'wb-author',
    innerLoop: 'none' as const,
    subagents: false,
  }
  assert.throws(() => cc.resumeSpec('nope', ctx), /does not match/)
  const sid = '123e4567-e89b-12d3-a456-426614174000'
  assert.ok(cc.resumeSpec(sid, ctx).argv.includes(sid))
  assert.throws(() => ADAPTER_FACTORIES.opencode().resumeSpec(sid, ctx), /does not match/)
  assert.equal(launchesBlind(['ANTHROPIC_API_KEY'], { ANTHROPIC_API_KEY: '' }), true)
  assert.equal(launchesBlind([], {}), false, 'a CLI with no credential variable is never blind')
  const oc2 = ADAPTER_FACTORIES.opencode()
  const spec = oc2.buildLaunch({
    ...ctx,
    innerLoop: 'single-reviewer',
    innerReviewerAlias: 'wb-inner-review',
  })
  assert.ok(
    !('refused' in spec) && JSON.parse(spec.env.OPENCODE_CONFIG_CONTENT).agent.reviewer,
    'single reviewer agent defined',
  )
  assert.ok(
    !('refused' in spec) && !spec.env.OPENCODE_CONFIG_CONTENT.includes('"apiKey":"sk'),
    'no key in the opencode config',
  )
  // RNR refuses a launch that sets HARNESS_*/RNR_* (core/runner:harness-var-override); permission rides in the config
  assert.ok(
    !('refused' in spec) && Object.keys(spec.env).every((k) => !/^(HARNESS_|RNR_)/.test(k)),
    'opencode launch sets no runner variable',
  )
  assert.ok(
    !('refused' in spec) &&
      JSON.parse(spec.env.OPENCODE_CONFIG_CONTENT).permission?.read === 'allow',
    'permission carried in the config',
  )
  // the runner expands @backend only as a whole env value, so the config names the URL by {env:...}
  assert.ok(
    !('refused' in spec) &&
      !spec.env.OPENCODE_CONFIG_CONTENT.includes('@backend') &&
      spec.env.AIW_MGW_OPENAI_BASE.startsWith('@backend'),
    'MGW base URL by env reference',
  )
  const sub = ADAPTER_FACTORIES['claude-code']()
  sub.parseEvent(
    JSON.stringify({
      message: {
        content: [{ type: 'tool_use', name: 'Agent', input: { subagent_type: 'author' } }],
      },
    }),
  )
  const rev = sub.parseEvent(
    JSON.stringify({
      message: { content: [{ type: 'tool_use', name: 'SendMessage', input: {} }] },
    }),
  )
  assert.deepEqual(rev, [{ type: 'inner-revision', n: 1 }])

  // change list: all or nothing
  assert.equal(validateChangeSet([{ path: 'src/a.ts', content: 'x' }], ['src/']).ok, true)
  for (const bad of ['../x', '.git/config', 'src/.git/x', '/abs', 'docs/x']) {
    assert.equal(
      validateChangeSet(
        [
          { path: 'src/ok.ts', content: 'x' },
          { path: bad, content: 'x' },
        ],
        ['src/'],
      ).ok,
      false,
      bad,
    )
  }
  assert.equal(
    validateChangeSet([{ path: 'src/big', content: 'x'.repeat(1024 * 1024 + 1) }], ['src/']).ok,
    false,
  )
  console.log('part 1 ok: fingerprint, admission table, adapters, change list')
}

async function part2(): Promise<void> {
  // a throwaway schema, dropped at the end: nothing is left in the app schema
  const schema = `sc_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    options: `-c search_path=${schema}`,
  })
  try {
    await pool.query(`create schema if not exists "${schema}"`)
    await applySchemas(pool, ['agt'])
    const registry = new AgentRegistryService(
      pool,
      route,
      undefined,
      resolve(process.cwd(), 'agents/registry.yaml'),
      ok as never,
    )
    await registry.onModuleInit()
    // Pod rows: the guide VEX mounts is the row's tuning.guide file (the flow decl's worker.guide is only a name)
    assert.ok(
      (registry.guideOf('toolchain-triage') ?? '').length > 100,
      'toolchain-triage guide is readable',
    )
    assert.equal(registry.guideOf('ghost'), null)

    // committed registry: the in-process rows load, the toy pod agent is admitted with a LaunchSpec
    const adm = await registry.admit({
      agentId: 'agent:doc-review',
      usage: 'textgen',
      correlation: { runId: 'selfcheck-run' },
    })
    assert.equal(adm.status, 'registered', JSON.stringify(adm))
    const denied = await registry.admit({
      agentId: 'agent:gate-panel',
      usage: 'judge',
      correlation: { runId: 'selfcheck-run' },
    })
    assert.equal(denied.status === 'refused' && denied.reason, 'core/agent:unregistered')
    const rows = await pool.query(
      `select status, reason from admission_audit where run_id='selfcheck-run' order by at`,
    )
    assert.deepEqual(
      rows.rows.map((r) => r.status),
      ['registered', 'refused'],
      'every admission path leaves one audit row',
    )
    const resolved = await registry.resolveIds(['toy-author', 'agent:doc-review', 'ghost'])
    assert.ok(resolved['toy-author'].ok && resolved['agent:doc-review'].ok)
    assert.equal(!resolved.ghost.ok && resolved.ghost.reason, 'core/agent:unregistered')

    // in-process queue: bounded, frozen snapshot, restart re-queues running rows
    const cfg = { ...DEFAULT_INPROCESS, queueBound: 2, timeoutSec: 5 }
    const svc = new InProcessAgentsService(
      pool,
      registry,
      route,
      undefined,
      undefined,
      undefined,
      cfg,
    )
    const mk = (n: number) => ({
      agentId: 'agent:doc-review',
      usage: 'judge' as const,
      input: { system: 's', user: `u${n}` },
      attribution: { runId: 'selfcheck-run', ticketId: 'selfcheck-ticket' },
    })
    const p1 = svc.run(mk(1))
    const p2 = svc.run(mk(2))
    await new Promise((r) => setTimeout(r, 300))
    assert.deepEqual(await svc.run(mk(3)), { status: 'busy' }, 'queue full -> busy')
    await pool.query(
      `update inprocess_run set state='running' where ticket_id='selfcheck-ticket' and snapshot->'input'->>'user'='u2'`,
    )
    assert.equal(await svc.recover(), 1, 'a running row without output goes back to queued')
    assert.equal(await svc.step(), 1)
    assert.equal(await svc.step(), 1)
    const [r1, r2] = await Promise.all([p1, p2])
    assert.ok(r1.status === 'ok' && r2.status === 'ok')
    assert.equal(r1.status === 'ok' && r1.output, 'echo:u1')
    const unregistered = await svc.run({ ...mk(4), agentId: 'agent:nobody' })
    assert.equal(
      unregistered.status === 'failed' && unregistered.reason,
      'core/agent:unregistered',
      'an unadmitted agent never reaches the model',
    )
    console.log('part 2 ok: audit rows, queue bound, re-queue, admission before model call')
  } finally {
    await pool
      .query(
        `delete from inprocess_run where ticket_id='selfcheck-ticket' or run_id='selfcheck-run'`,
      )
      .catch(() => undefined)
    await pool
      .query(`delete from admission_audit where run_id='selfcheck-run'`)
      .catch(() => undefined)
    await pool.query(`drop schema if exists "${schema}" cascade`).catch(() => undefined)
    await pool.end()
  }
}

part1()
  .then(part2)
  .finally(() => rmSync(base, { recursive: true, force: true }))
  .then(() => console.log('AGT selfcheck passed'))
  .catch((e) => {
    console.error(e)
    process.exit(1)
  })
