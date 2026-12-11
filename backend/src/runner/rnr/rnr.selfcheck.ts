// RNR selfcheck. Run from backend/ with required env/DB:
//   set -a && . ./.env && set +a && npx ts-node --transpile-only src/runner/rnr/rnr.selfcheck.ts
// Part 1 (no database): launch-ref expansion (the runner token never reaches the CLI), usage counted once
// per message, spool order / 4xx / exhaustion and recovery after a 300 s backend gap with result.json last,
// result.json N and N-1, and the whole state machine in sandbox mode (clone, mount, CLI, harness files
// stripped from the commit, Checks with read-only target config, bundle before result, cut-turn resume
// ≤ 3). Part 2 (dev Postgres): FF-22, a token only works for its own Attempt and scope.
import { strict as assert } from 'node:assert'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applySchemas } from '../../engine/shell/schema-registry'
import { skipPart, withScratchSchema } from '../../engine/shell/scratch-schema'
import type { AgentCliPort, LaunchSpec, UnifiedEvent } from '../../runtime/agt/agt.types'
import { ADAPTER_FACTORIES } from '../../runtime/agt/cli/adapters'
import { MODEL_TOKEN_REF, PROMPT_FILE, backendRef } from '../../runtime/agt/cli/launch-refs'
import { FakeBackend, type BackendPort, type Reply } from './backend-client'
import {
  ATTEMPT_SPEC_VERSION,
  RESULT_VERSION,
  parseResultJson,
  resultJsonSchema,
  type AttemptSpec,
} from './contract'
import { journalCheck, sandbox } from './main'
import { LaunchRefError, expandLaunch } from './refs'
import './server/rnr.schema'
import { AttemptTokens, authorizeRunnerCall } from './server/attempt-tokens'
import { Spool, realTiming, type Timing } from './spool'
import { Runner } from './runner'
import { UsageCounter } from './usage'

const tmp = mkdtempSync(join(tmpdir(), 'rnr-selfcheck-'))
const sh = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-C', cwd, ...args], { stdio: 'pipe' })
    .toString()
    .trim()

// ---------------------------------------------------------------- refs (D-13.1)
function checkRefs(): void {
  const h = join(tmp, 'harness')
  mkdirSync(h, { recursive: true })
  writeFileSync(join(h, 'model-token'), 'MODEL\n')
  writeFileSync(join(h, 'token'), 'RUNNER\n')
  const launch: LaunchSpec = {
    argv: ['cli', '-p'],
    env: {
      ANTHROPIC_API_KEY: MODEL_TOKEN_REF,
      ANTHROPIC_BASE_URL: backendRef('/v1/mgw/anthropic'),
    },
    files: [{ path: PROMPT_FILE, content: 'do it' }],
    sessionIdShape: '.*',
    modelAlias: 'wb-author',
  }
  const x = expandLaunch(launch, { baseUrl: 'http://backend:3002/api/', harnessDir: h })
  assert.equal(x.env.ANTHROPIC_API_KEY, 'MODEL')
  assert.equal(x.env.ANTHROPIC_BASE_URL, 'http://backend:3002/api/v1/mgw/anthropic')
  assert.equal(x.stdin, 'do it')
  assert.ok(!JSON.stringify(x).includes('RUNNER'), 'the runner token never reaches the CLI')
  assert.throws(
    () =>
      expandLaunch(
        { ...launch, env: { K: '@file:/harness/token' } },
        { baseUrl: '', harnessDir: h },
      ),
    LaunchRefError,
  )
  assert.throws(
    () =>
      expandLaunch(
        { ...launch, env: { K: '@file:/harness/../harness/token' } },
        { baseUrl: '', harnessDir: h },
      ),
    LaunchRefError,
  )
  assert.throws(
    () => expandLaunch({ ...launch, env: { HARNESS_X: '1' } }, { baseUrl: '', harnessDir: h }),
    (e: unknown) => e instanceof LaunchRefError && e.reason === 'core/runner:harness-var-override',
  )
  console.log('ok refs')
}

// ---------------------------------------------------------------- usage (K-113, A9)
function checkUsage(): void {
  const c = new UsageCounter()
  const u = (input: number, output: number): UnifiedEvent => ({
    type: 'usage-delta',
    messageId: 'm1',
    usage: { input, output, cacheRead: 0, cacheWrite: 0 },
  })
  c.count(u(100, 10))
  c.count(u(100, 10)) // the same message repeated on another content-block line
  c.count(u(100, 30)) // its running total grew
  c.count({
    type: 'usage-delta',
    messageId: 'm2',
    usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 },
  })
  assert.equal(c.tokens, 140)
  console.log('ok usage')
}

// ---------------------------------------------------------------- spool (K-057, K-092, D-10)
async function checkSpool(): Promise<void> {
  let clock = 0
  const timing: Timing = { now: () => clock, sleep: async (ms) => void (clock += ms) }
  const order: string[] = []
  let downUntil = 300_000 // a 300 s backend gap
  const backend = {
    put: async (cls: string, name: string): Promise<Reply<{ id: string; hash: string }>> => {
      if (clock < downUntil) return { status: 503, retryAfterSec: 5 }
      if (name === 'bad.cred') return { status: 422 }
      order.push(`${cls}/${name}`)
      return { status: 201, body: { id: `id-${name}`, hash: 'h' } }
    },
  } as unknown as BackendPort
  const spool = new Spool(join(tmp, 'spool'), backend, 'u1', timing)
  spool.enqueue('bundle', 'unit.bundle', 'B')
  spool.enqueue('deliverable', 'bad.cred', 'X')
  spool.enqueue('transcript', 'transcript.jsonl', 'T')
  const first = await spool.drain()
  assert.equal(first.kind, 'exhausted', 'bounded: ≤ 10 tries / 240 s')
  assert.ok(clock <= 240_000 + 30_000)
  assert.equal(spool.depth, 3, 'nothing lost while lingering')
  clock = downUntil
  assert.equal((await spool.drain()).kind, 'drained')
  spool.enqueue('result', 'result.json', '{}')
  assert.equal((await spool.drain()).kind, 'drained')
  assert.deepEqual(order, [
    'bundle/unit.bundle',
    'transcript/transcript.jsonl',
    'result/result.json',
  ])
  assert.deepEqual(
    spool.refused,
    [{ cls: 'deliverable', name: 'bad.cred', status: 422 }],
    '4xx never retried',
  )
  downUntil = 0
  console.log('ok spool')
}

// ---------------------------------------------------------------- result.json N / N-1 (FF-15)
function sampleResult(version: number): Record<string, unknown> {
  return {
    schemaVersion: version,
    attemptId: 'a',
    bundleDigest: 'd',
    outcome: 'completed',
    unitBranch: { ref: 'agent/x', head: 'h', commits: 1, bundleRef: 'r' },
    treeHashes: { whole: 'w', codeNoCi: 'c' },
    deliverables: [],
    journal: [{ kind: 'progress' }],
    checkRuns: [],
    usage: {
      sessionReported: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      metered: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    },
    innerLoop: { revisions: 0, handedToGates: false },
    timings: { cloneMs: 0, installMs: 0, agentMs: 0, checksMs: 0, uploadMs: 0 },
    oob: [],
  }
}
function checkResultVersions(): void {
  assert.ok(parseResultJson(sampleResult(3)).ok)
  const v2 = parseResultJson(sampleResult(2))
  assert.ok(v2.ok && v2.result.schemaVersion === RESULT_VERSION)
  assert.ok(!parseResultJson(sampleResult(1)).ok)
  assert.ok(
    !resultJsonSchema.safeParse({ ...sampleResult(3), verdict: 'green' }).success,
    'no verdict in result.json (D-13.4)',
  )
  assert.deepEqual(journalCheck([{ kind: 'progress' }]), [])
  assert.equal(journalCheck([{ kind: 'escalate' }]).length, 1)
  console.log('ok result.json versions')
}

// ---------------------------------------------------------------- sandbox state machine
function makeOrigin(): string {
  const work = join(tmp, 'seed')
  const origin = join(tmp, 'origin.git')
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin])
  execFileSync('git', ['init', '-q', '-b', 'main', work])
  writeFileSync(join(work, 'cfg.txt'), 'target-config\n')
  writeFileSync(join(work, 'README.md'), 'seed\n')
  sh(work, 'add', '.')
  sh(work, '-c', 'user.name=s', '-c', 'user.email=s@x', 'commit', '-qm', 'seed')
  sh(work, 'remote', 'add', 'origin', origin)
  sh(work, 'push', '-q', 'origin', 'main')
  return origin
}

function spec(origin: string, over: Partial<AttemptSpec>): AttemptSpec {
  return {
    schemaVersion: ATTEMPT_SPEC_VERSION,
    attemptId: 'att-1',
    runId: '00000000-0000-0000-0000-000000000001',
    entryKey: 'e1',
    unit: 'u1',
    n: 1,
    repo: { cloneUrl: origin, ref: 'agent/run-1/u1', targetRef: 'main', peerRepos: [] },
    launch: {
      argv: ['true'],
      env: {},
      files: [{ path: PROMPT_FILE, content: 'p' }],
      sessionIdShape: '^s-.+$',
      modelAlias: 'wb-author',
    },
    context: {
      prompt: 'p',
      tools: [],
      mcp: [],
      budget: { tokens: 0, durationSec: 600 },
      modelAlias: 'wb-author',
      innerLoop: 'none',
      subagents: false,
    },
    adapter: { cliFamily: 'mock-cli', module: 'runtime/agt/cli/adapters' },
    mounts: [{ path: 'guide.md', content: '# guide' }],
    worktreeDeliverables: [],
    workspaceChecks: [],
    budgets: { durationSec: 600, tokens: 1000 },
    innerLoop: 'none',
    subscriptionLogin: false,
    egressProbe: { allow: ['backend:3002'], canary: 'canary.invalid' },
    mode: 'agent',
    backend: { baseUrl: 'http://backend:3002/api' },
    ...over,
  }
}

async function runSandbox(name: string, s: AttemptSpec, backend?: BackendPort) {
  const file = join(tmp, `${name}.json`)
  writeFileSync(file, JSON.stringify(s))
  return sandbox(file, join(tmp, `out-${name}`), backend)
}

const AGENT_SCRIPT = [
  'echo started',
  'echo change > a.txt',
  'echo tampered > cfg.txt', // the Agent edits the Check config in its worktree: the Check must not see it
  `printf '[{"kind":"progress","note":"done"}]' > .harness/journal.json`,
  'mkdir -p .harness/out && echo report > .harness/out/report.md',
  'git add a.txt cfg.txt && git add -f .harness/budget.json', // force-adds a harness file
  'git -c user.name=a -c user.email=a@x commit -qm "feat: a" -m "AI-Contribution: ai-auto"',
].join(' && ')

async function checkSandbox(): Promise<void> {
  const origin = makeOrigin()
  const backend = new FakeBackend(join(tmp, 'out-happy'))
  const happy = await runSandbox(
    'happy',
    spec(origin, {
      launch: {
        argv: ['sh', '-c', AGENT_SCRIPT],
        env: {},
        files: [{ path: PROMPT_FILE, content: 'p' }],
        sessionIdShape: '^s-.+$',
        modelAlias: 'wb-author',
      },
      workspaceChecks: [
        {
          gateId: 'cfg-is-target',
          profileKey: 'lint',
          command: [
            'sh',
            '-c',
            `grep -q target-config cfg.txt && printf '{"ok":true}' > report.json`,
          ],
          configPaths: ['cfg.txt'],
          timeoutSec: 30,
          treeScope: 'whole',
          baseline: false,
          rerunRedsOnce: false,
          outputs: ['report.json'],
        },
        {
          gateId: 'red',
          profileKey: 'test',
          command: ['sh', '-c', 'test -f nope'],
          configPaths: [],
          timeoutSec: 30,
          treeScope: 'code',
          baseline: true,
          rerunRedsOnce: true,
        },
      ],
    }),
    backend,
  )
  assert.equal(happy.end.kind, 'done', JSON.stringify(happy.end))
  if (happy.end.kind !== 'done') return
  const r = happy.end.result
  assert.equal(r.outcome, 'completed', JSON.stringify(r.evidence))
  assert.equal(r.unitBranch.commits, 2, 'agent commit + runner commit dropping .harness')
  assert.ok(r.unitBranch.bundleRef)
  const kinds = backend.calls.map((c) => c.kind)
  assert.equal(kinds.filter((k) => k !== 'heartbeat').at(-1), 'result', 'the result call is last')
  const puts = backend.calls
    .filter((c) => c.kind === 'put')
    .map((c) => (c.detail as { cls: string }).cls)
    .filter((c) => c !== 'checkpoint')
  assert.equal(puts.at(-1), 'result', 'result.json is the last upload (K-092)')
  assert.ok(puts.indexOf('bundle') < puts.indexOf('result'))
  // the bundle carries no .harness file
  const verify = join(tmp, 'verify')
  execFileSync('git', ['clone', '-q', '--branch', 'main', origin, verify])
  sh(
    verify,
    'fetch',
    '-q',
    join(tmp, 'out-happy', 'artifacts', 'bundle--unit.bundle'),
    'refs/heads/agent/run-1/u1:refs/heads/check',
  )
  assert.equal(
    sh(verify, 'ls-tree', '-r', '--name-only', 'check')
      .split('\n')
      .filter((p) => p.startsWith('.harness')).length,
    0,
  )
  const cfg = r.checkRuns.find((c) => c.gateId === 'cfg-is-target')
  assert.equal(
    cfg?.exitCode,
    0,
    'the Check read the target ref config, not the Agent edit (D-13.4)',
  )
  const report = cfg?.outputs.find((o) => o.path === 'report.json')
  assert.ok(
    report && report.artifactRef && report.artifactRef !== 'report.json',
    'a declared report.json is an output with its STO ref',
  )
  assert.equal(
    readFileSync(
      join(tmp, 'out-happy', 'artifacts', `log-tail--check-cfg-is-target-change--report.json`),
      'utf8',
    ),
    '{"ok":true}',
  )
  const red = r.checkRuns.filter((c) => c.gateId === 'red')
  assert.equal(red[0].rerun?.firstExitCode, 1, 'rerunRedsOnce records only the second run')
  assert.equal(red[1]?.side, 'baseline', 'a red change side runs the baseline side')
  assert.deepEqual(
    r.deliverables.map((d) => d.path),
    ['report.md'],
  )
  assert.equal(r.journal[0].kind, 'progress')
  console.log('ok sandbox happy path')

  // S3 qa: a new Unit branch starts at the change head and result.json echoes `change` (PKD commit-tests)
  const seed = join(tmp, 'seed')
  sh(seed, 'checkout', '-q', '-b', 'feature')
  writeFileSync(join(seed, 'feature.txt'), 'f\n')
  sh(seed, 'add', '.')
  sh(seed, '-c', 'user.name=s', '-c', 'user.email=s@x', 'commit', '-qm', 'feature')
  sh(seed, 'push', '-q', 'origin', 'feature')
  const headSha = sh(seed, 'rev-parse', 'HEAD')
  const qaScript = `echo writing && echo t > feature.test && printf '[{"kind":"progress"}]' > .harness/journal.json && git add feature.test && git -c user.name=a -c user.email=a@x commit -qm "test: f" -m "AI-Contribution: ai-auto"`
  const qa = await runSandbox(
    'qa',
    spec(origin, {
      attemptId: 'att-qa',
      repo: { cloneUrl: origin, ref: 'agent/run-1/qa', targetRef: 'main', peerRepos: [] },
      change: { project: 'workbench-demo/sample-repo', sourceBranch: 'feature', headSha },
      launch: {
        argv: ['sh', '-c', qaScript],
        env: {},
        files: [],
        sessionIdShape: '.*',
        modelAlias: 'a',
      },
    }),
  )
  assert.ok(qa.end.kind === 'done', JSON.stringify(qa.end))
  if (qa.end.kind === 'done') {
    assert.equal(qa.end.result.outcome, 'completed', JSON.stringify(qa.end.result.evidence))
    assert.deepEqual(qa.end.result.change, {
      project: 'workbench-demo/sample-repo',
      sourceBranch: 'feature',
      headSha,
    })
    assert.equal(
      qa.end.result.unitBranch.commits,
      1,
      'only the test commit on top of the change head',
    )
  }
  console.log('ok sandbox qa change start')

  // manual mode (VEX §9.12): no CLI; the runner idles until ping says done, then runs the Checks and uploads
  const manualBackend = new FakeBackend(join(tmp, 'out-manual'))
  manualBackend.manualState = 'humanAtWork'
  setTimeout(() => (manualBackend.manualState = 'done'), 2500)
  const manual = await runSandbox(
    'manual',
    spec(origin, {
      attemptId: 'att-manual',
      mode: 'manual',
      repo: { cloneUrl: origin, ref: 'agent/run-1/manual', targetRef: 'main', peerRepos: [] },
      workspaceChecks: [
        {
          gateId: 'ok',
          profileKey: 'test',
          command: ['true'],
          configPaths: [],
          timeoutSec: 30,
          treeScope: 'whole',
          baseline: false,
          rerunRedsOnce: false,
        },
      ],
    }),
    manualBackend,
  )
  assert.ok(
    manual.end.kind === 'done' && manual.end.result.outcome === 'completed',
    JSON.stringify(manual.end),
  )
  assert.ok(manualBackend.calls.filter((c) => c.kind === 'ping').length >= 2, 'idled across pings')
  assert.ok(
    manual.end.kind === 'done' && manual.end.result.checkRuns[0]?.exitCode === 0,
    'Checks ran after manual.done',
  )
  console.log('ok sandbox manual mode')

  // no commit -> core/agent:no-commit; spec with a harness var -> harness-var-override
  const noCommit = await runSandbox(
    'nocommit',
    spec(origin, {
      attemptId: 'att-2',
      launch: {
        argv: ['sh', '-c', 'echo hi'],
        env: {},
        files: [],
        sessionIdShape: '.*',
        modelAlias: 'a',
      },
    }),
  )
  assert.ok(
    noCommit.end.kind === 'done' && noCommit.end.result.failureReason === 'core/agent:no-commit',
  )
  const override = await runSandbox(
    'override',
    spec(origin, {
      attemptId: 'att-3',
      launch: {
        argv: ['true'],
        env: { HARNESS_X: '1' },
        files: [],
        sessionIdShape: '.*',
        modelAlias: 'a',
      },
    }),
  )
  assert.ok(
    override.end.kind === 'done' &&
      override.end.result.failureReason === 'core/runner:harness-var-override',
  )
  const egress = await runSandbox(
    'egress',
    spec(origin, {
      attemptId: 'att-4',
      egressProbe: { allow: ['canary.invalid'], canary: 'canary.invalid' },
    }),
  )
  assert.ok(
    egress.end.kind === 'done' && egress.end.result.failureReason === 'core/runner:egress-policy',
  )
  const missing = await runSandbox(
    'missing',
    spec(origin, {
      attemptId: 'att-5',
      repo: { cloneUrl: origin, ref: 'agent/x', targetRef: 'nope', peerRepos: [] },
    }),
  )
  assert.ok(
    missing.end.kind === 'done' && missing.end.result.failureReason === 'core/runner:ref-missing',
  )
  console.log('ok sandbox failure reasons')

  // cut-turn resume (K-106): a test adapter cuts every turn; the runner resumes 3 times then reports stream-cut
  let launches = 0
  const cutAdapter = (cutAlways: boolean): AgentCliPort => ({
    cliFamily: 'mock-cli',
    credentialEnv: [],
    buildLaunch: () => ({ refused: 'core/agent:blind-run' }),
    resumeSpec: (sid) => ({
      argv: ['sh', '-c', cutAlways ? `echo '{"session_id":"${sid}"}'; echo CUT` : 'echo END'],
      env: {},
      files: [],
      sessionIdShape: '^s-.+$',
      modelAlias: 'a',
    }),
    stopInnerLoop: () => ({ signal: 'SIGINT' }),
    stopSequence: () => [{ signal: 'SIGKILL', afterMs: 0 }],
    parseEvent: (line) => {
      if (line.includes('session_id')) launches++
      return line === 'CUT'
        ? [{ type: 'stream-cut' }]
        : line === 'END'
          ? [{ type: 'turn-end' }]
          : [{ type: 'cli-event', name: 'l', data: line }]
    },
  })
  const cutLaunch = {
    argv: ['sh', '-c', `echo '{"session_id":"s-1"}'; echo CUT`],
    env: {},
    files: [],
    sessionIdShape: '^s-.+$',
    modelAlias: 'a',
  }
  ADAPTER_FACTORIES['selfcheck-cut'] = () => cutAdapter(true)
  const cut = await runSandbox(
    'cut',
    spec(origin, {
      attemptId: 'att-6',
      adapter: { cliFamily: 'selfcheck-cut', module: '' },
      launch: cutLaunch,
    }),
  )
  assert.ok(
    cut.end.kind === 'done' && cut.end.result.failureReason === 'core/agent:stream-cut',
    JSON.stringify(cut.end),
  )
  assert.equal(launches, 4, 'first launch + 3 resumes')
  assert.ok(cut.end.kind === 'done' && cut.end.result.oob.includes('stream-cut'))
  ADAPTER_FACTORIES['selfcheck-cut'] = () => cutAdapter(false)
  const healed = await runSandbox(
    'healed',
    spec(origin, {
      attemptId: 'att-7',
      adapter: { cliFamily: 'selfcheck-cut', module: '' },
      launch: cutLaunch,
    }),
  )
  assert.ok(
    healed.end.kind === 'done' && healed.end.result.failureReason === 'core/agent:no-commit',
    'resumed turn ended: not a stream-cut',
  )
  // too little time left: no resume
  launches = 0
  ADAPTER_FACTORIES['selfcheck-cut'] = () => cutAdapter(true)
  const late = await runSandbox(
    'late',
    spec(origin, {
      attemptId: 'att-8',
      adapter: { cliFamily: 'selfcheck-cut', module: '' },
      launch: cutLaunch,
      budgets: { durationSec: 59, tokens: 0 },
    }),
  )
  assert.ok(late.end.kind === 'done' && late.end.result.failureReason === 'core/agent:stream-cut')
  assert.equal(launches, 1, 'never resumes with < 60 s left')
  delete ADAPTER_FACTORIES['selfcheck-cut']
  console.log('ok sandbox cut-turn resume')
}

// ---------------------------------------------------------------- Agent uid split (D-13.1, inv 5; root only)
// Run as root with the Pod's capabilities, e.g. in the runner image:
//   docker run --rm --user 0 --cap-drop ALL --cap-add CHOWN --cap-add SETUID --cap-add SETGID \
//     -v $PWD:/b -w /b --entrypoint node <runner image> node_modules/.bin/ts-node --transpile-only src/runner/rnr/rnr.selfcheck.ts
async function checkAgentUid(origin: string): Promise<void> {
  const agent = { uid: 1000, gid: 1000 }
  const script = [
    'echo started',
    '{ cat ../../harness/token > stolen.txt 2>/dev/null || true; }', // the CLI cannot read the runner token
    'echo change > b.txt',
    `printf '[{"kind":"progress"}]' > .harness/journal.json`,
    'mkdir -p .harness/out && ln -s "$PWD/../../harness/token" .harness/out/leak.txt && echo fine > .harness/out/ok.md',
    'ln -s "$PWD/../../harness/token" .harness/rejections.json',
    'git add b.txt && git -c user.name=a -c user.email=a@x commit -qm "feat: b" -m "AI-Contribution: ai-auto"',
  ].join(' && ')
  const file = join(tmp, 'uid.json')
  writeFileSync(
    file,
    JSON.stringify(
      spec(origin, {
        attemptId: 'att-uid',
        repo: { cloneUrl: origin, ref: 'agent/run-1/uid', targetRef: 'main', peerRepos: [] },
        launch: {
          argv: ['sh', '-c', script],
          env: {},
          files: [{ path: PROMPT_FILE, content: 'p' }],
          sessionIdShape: '.*',
          modelAlias: 'a',
        },
        workspaceChecks: [
          {
            gateId: 'whoami',
            profileKey: 'test',
            command: ['sh', '-c', 'id -u > report.json; cat ../../harness/token'],
            configPaths: [],
            timeoutSec: 30,
            treeScope: 'whole',
            baseline: false,
            rerunRedsOnce: false,
            outputs: ['report.json'],
          },
          {
            gateId: 'model',
            profileKey: 'lint',
            command: ['sh', '-c', 'cat ../../harness/model-token'],
            configPaths: [],
            timeoutSec: 30,
            treeScope: 'whole',
            baseline: false,
            rerunRedsOnce: false,
          },
          {
            gateId: 'out-link',
            profileKey: 'lint',
            command: ['sh', '-c', 'ln -sf ../../harness/token report.json'],
            configPaths: [],
            timeoutSec: 30,
            treeScope: 'whole',
            baseline: false,
            rerunRedsOnce: false,
            outputs: ['report.json'],
          },
        ],
      }),
    ),
  )
  const out = join(tmp, 'out-uid')
  const r = await sandbox(file, out, undefined, agent)
  assert.ok(r.end.kind === 'done', JSON.stringify(r.end))
  if (r.end.kind !== 'done') return
  const res = r.end.result
  assert.equal(res.outcome, 'completed', JSON.stringify(res.evidence))
  const who = res.checkRuns.find((c) => c.gateId === 'whoami')
  assert.notEqual(who?.exitCode, 0, 'a Check cannot read /harness/token')
  assert.equal(
    readFileSync(
      join(out, 'artifacts', 'log-tail--check-whoami-change--report.json'),
      'utf8',
    ).trim(),
    '1000',
    'Checks run as the Agent uid',
  )
  assert.notEqual(
    res.checkRuns.find((c) => c.gateId === 'model')?.exitCode,
    0,
    'a Check cannot read /harness/model-token',
  )
  assert.equal(
    res.checkRuns
      .find((c) => c.gateId === 'out-link')
      ?.outputs.some((o) => o.path === 'report.json'),
    false,
    'a symlinked output is not read',
  )
  assert.deepEqual(
    res.deliverables.map((d) => d.path),
    ['ok.md'],
    'a symlinked deliverable is not read',
  )
  assert.equal(res.rejections, undefined, 'a symlinked rejections.json is not read')
  assert.equal(res.unitBranch.commits, 1)
  const leaked = execFileSync(
    'sh',
    ['-c', 'grep -rl sandbox-runner-token "$1" || true', 'sh', out],
    { stdio: 'pipe' },
  )
    .toString()
    .trim()
  assert.equal(leaked, '', 'the runner token is in no upload')
  console.log(
    'ok agent uid: Checks and CLI cannot read the tokens; symlinks are read with Agent rights',
  )
}

// ---------------------------------------------------------------- FF-22 (dev Postgres)
async function part2(): Promise<void> {
  // a throwaway schema (withScratchSchema), dropped at the end: nothing is left in the app schema
  await withScratchSchema(async (pool) => {
    const run = `selfcheck-${Date.now()}`
    await applySchemas(pool, ['rnr'])
    const tokens = new AttemptTokens(pool)
    const a = await tokens.grant({ attemptId: `${run}-A`, runId: run, durationBudgetSec: 600 })
    const b = await tokens.grant({ attemptId: `${run}-B`, runId: run, durationBudgetSec: 600 })
    // FIX-CORE 9: a re-grant for the same Attempt revokes its earlier pair
    const a0 = await tokens.grant({ attemptId: `${run}-R`, runId: run, durationBudgetSec: 600 })
    await tokens.grant({ attemptId: `${run}-R`, runId: run, durationBudgetSec: 600 })
    assert.equal(
      (await tokens.verify(a0.runnerToken, 'heartbeat')).ok,
      false,
      're-grant: old runner token dead',
    )
    assert.equal(
      (await tokens.verify(a0.modelToken, 'model')).ok,
      false,
      're-grant: old model token dead',
    )
    const bearer = (t: string) => `Bearer ${t}`

    const own = await authorizeRunnerCall(tokens, bearer(a.runnerToken), 'heartbeat', `${run}-A`)
    assert.ok(own.ok && own.attemptId === `${run}-A`)
    const cross = await authorizeRunnerCall(tokens, bearer(a.runnerToken), 'result', `${run}-B`)
    assert.ok(!cross.ok && cross.status === 403, "A's runner token for B is 403 (FF-22)")
    const crossUpload = await authorizeRunnerCall(
      tokens,
      bearer(a.runnerToken),
      'upload',
      `${run}-B`,
    )
    assert.ok(!crossUpload.ok && crossUpload.status === 403)
    for (const scope of ['heartbeat', 'upload', 'result'] as const) {
      const m = await authorizeRunnerCall(tokens, bearer(a.modelToken), scope, `${run}-A`)
      assert.ok(!m.ok && m.status === 401, `the model-only token cannot ${scope}`)
    }
    const model = await tokens.verify(a.modelToken, 'model')
    assert.ok(model.ok && model.attemptId === `${run}-A`)
    assert.ok(
      !(await authorizeRunnerCall(tokens, bearer('wbr_' + 'x'.repeat(43)), 'heartbeat', `${run}-A`))
        .ok,
    )
    assert.ok(!(await authorizeRunnerCall(tokens, undefined, 'heartbeat', `${run}-A`)).ok)
    assert.equal(await tokens.revokeAttempt(`${run}-A`, 'attempt-end'), 2)
    const revoked = await tokens.verify(a.runnerToken, 'heartbeat')
    assert.ok(!revoked.ok && revoked.refusal === 'revoked')
    assert.ok(
      (await authorizeRunnerCall(tokens, bearer(b.runnerToken), 'heartbeat', `${run}-B`)).ok,
      'B unaffected',
    )
    assert.equal(await tokens.revokeRun(run, 'kill'), 2)
    const stored = await pool.query(
      `select count(*)::int as n from rnr_attempt_token where token_hash in ($1, $2)`,
      [a.runnerToken, b.runnerToken],
    )
    assert.equal(stored.rows[0].n, 0, 'only hashes are stored')
    console.log('ok FF-22 token binding')
  })
}

// FIX-CORE 8g: one checkpoint at a time (tick and terminate share it); after 410/401 terminate starts none.
async function checkCheckpointSerial(): Promise<void> {
  const origin = join(tmp, 'cp-origin.git') // never cloned: only the checkpoint path runs
  const mk = (): Runner =>
    new Runner(spec(origin, {}), {
      harnessDir: join(tmp, 'cp-h'),
      workDir: join(tmp, 'cp-w'),
      spoolDir: join(tmp, 'cp-s'),
      agentHome: join(tmp, 'cp-a'),
      podName: 'p',
      backend: new FakeBackend(join(tmp, 'out-cp')),
      timing: realTiming,
      log: () => undefined,
    })
  for (const d of ['cp-h', 'cp-w', 'cp-s', 'cp-a', 'out-cp'])
    mkdirSync(join(tmp, d), { recursive: true })
  let active = 0,
    max = 0,
    writes = 0
  const slow = async (): Promise<void> => {
    writes++
    active++
    max = Math.max(max, active)
    await new Promise((r) => setTimeout(r, 50))
    active--
  }
  const r = mk() as unknown as {
    writeCheckpoint: () => Promise<void>
    checkpoint: () => Promise<void>
    terminate: () => Promise<void>
    stopStatus: number
  }
  r.writeCheckpoint = slow
  await Promise.all([r.checkpoint(), r.checkpoint(), r.terminate()])
  assert.equal(max, 1, 'never two checkpoint writers')
  assert.equal(writes, 1, 'tick and terminate shared the in-flight checkpoint')
  const g = mk() as unknown as typeof r
  writes = 0
  g.writeCheckpoint = slow
  g.stopStatus = 410
  await g.terminate()
  assert.equal(writes, 0, '410: no checkpoint on terminate')
  console.log('ok checkpoint serialised')
}

async function main(): Promise<void> {
  checkRefs()
  await checkCheckpointSerial()
  checkUsage()
  await checkSpool()
  checkResultVersions()
  await checkSandbox()
  if (process.getuid?.() === 0) await checkAgentUid(join(tmp, 'origin.git'))
  else skipPart('rnr agent uid split (needs root, see checkAgentUid)')
  if (process.env.DB_HOST) await part2()
  else skipPart('rnr part 2 FF-22 (no DB_HOST)')
  console.log('RNR selfcheck passed')
}

main()
  .finally(() => rmSync(tmp, { recursive: true, force: true }))
  .then(
    () => process.exit(0),
    (e) => {
      console.error(e)
      process.exit(1)
    },
  )
