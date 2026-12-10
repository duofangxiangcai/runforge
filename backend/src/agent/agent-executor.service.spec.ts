import { BadRequestException } from '@nestjs/common'
import type { ConfigService } from '@nestjs/config'
import { AuditStore } from '../core/audit/audit.store'
import { GovernanceService } from '../core/governance/governance.service'
import type { Identity } from '../core/governance/identity'
import { InMemoryPromptRepository } from '../core/prompts/prompt-repository'
import { PromptService } from '../core/prompts/prompt.service'
import { MockAgentProvider } from '../core/registry/mock-agent-provider'
import type { AgentDescriptor } from '../core/registry/descriptor'
import { mockExtensions } from '../core/registry/mock-extensions'
import { RegistryService } from '../core/registry/registry.service'
import { SecretStore } from '../core/secrets/secret-store'
import { mockToolset } from '../gateway/mock-toolset'
import { ToolGatewayService } from '../gateway/tool-gateway.service'
import { GatewayRefusal, type CallContext, type ModelGateway } from '../core/ai-provider'
import * as claudeCli from '../core/kb/answer/claude-cli-streamer'
import { AgentCatalog } from './agent-catalog'
import { AgentExecutor } from './agent-executor.service'
import { BindingStore } from './binding.store'
import { RunStore } from './run.store'

const WANG: Identity = { username: 'wang', role: 'CN Developer', side: 'CN' }

// A stand-in for the model seam: a canned `generate()` answer behind a gateway whose purpose route is
// recorded. With no `generate` the `agent-executor` route names the in-process mock.
interface FakeModel {
  generate: (system: string, userText: string) => Promise<string>
}

function fakeTextgen(answer: string): FakeModel {
  return { generate: async () => answer }
}

// The recording gateway: `calls` holds every context `routeOf` saw; `route` decides the answer.
function fakeGateway(
  model: FakeModel | undefined,
  route: (ctx: CallContext) => { providerId: string } | GatewayRefusal = () => ({
    providerId: model ? 'fake' : 'mock',
  }),
) {
  const calls: CallContext[] = []
  const gateway = {
    routeOf: (ctx: CallContext) => {
      calls.push(ctx)
      return route(ctx)
    },
    streamer: () =>
      async function* (input: { system: string; userText: string }) {
        yield await model!.generate(input.system, input.userText)
      },
  } as unknown as ModelGateway
  return { gateway, calls }
}

function build(
  model?: FakeModel,
  env: Record<string, string> = {},
  modelGateway: ModelGateway = fakeGateway(model).gateway,
) {
  const audit = new AuditStore()
  const gov = new GovernanceService(audit)
  const secrets = new SecretStore()
  secrets.provide('erpnext-svc', { kind: 'token', value: 'mock-erpnext' })
  secrets.provide('gitlab-svc', { kind: 'bearer', value: 'mock-gitlab' })
  const gateway = new ToolGatewayService(gov, audit, secrets, mockToolset())
  gateway.onModuleInit()
  const registry = new RegistryService()
  registry.registerAll(mockExtensions())
  const bindings = new BindingStore()
  const runs = new RunStore()
  const catalog = new AgentCatalog(registry)
  const prompts = new PromptService(new InMemoryPromptRepository())
  const executor = new AgentExecutor(
    bindings,
    runs,
    catalog,
    prompts,
    gateway,
    { get: (key: string) => env[key] } as unknown as ConfigService,
    modelGateway,
  )
  return { audit, runs, executor, registry }
}

describe('AgentExecutor (run → governed loop → write-back / escalate)', () => {
  it('starts queued and immediately returns a run record', () => {
    const { executor } = build()
    const run = executor.start({ capability: 'diagram', identity: WANG })
    expect(run.status).toBe('queued')
    expect(run.id).toMatch(/^run-/)
    expect(run.correlationId).toBeTruthy()
  })

  it('runs a write-back capability and writes the result back through one governed tool', async () => {
    const { audit, runs, executor } = build()
    const run = executor.start({
      capability: 'code-review',
      identity: WANG,
      input: { ticketId: 'REL-7' },
    })
    await executor.whenIdle()

    const done = runs.get(run.id)!
    expect(done.status).toBe('done')
    expect(done.finishedAt).toBeTruthy()
    // The write-back landed on the relay as an agent-kind thread message (never advancing ticket status).
    expect(done.resultRef).toMatchObject({
      tool: 'erpnext.thread.post',
      writeKind: 'thread-message',
    })

    // Every call the run made — the agent's reads and the write-back — is audited under the run's
    // one correlationId, attributed to the agent (REQ-0021 trace).
    const trace = audit.list({ runId: done.correlationId })
    expect(trace.length).toBeGreaterThan(0)
    expect(trace.every((e) => e.attribution?.agent === 'review-agent-v1')).toBe(true)
    expect(trace.some((e) => e.action === 'thread.post' && e.outcome === 'ok')).toBe(true)
  })

  it('errors the run instead of writing to a default ticket when the input names none', async () => {
    const { runs, executor } = build()
    const run = executor.start({ capability: 'code-review', identity: WANG, input: {} })
    await executor.whenIdle()
    const done = runs.get(run.id)!
    expect(done.status).toBe('error')
    expect(done.outcomeReason).toMatch(/ticketId/)
  })

  it('errors a code write-back that names no merge request instead of defaulting to MR 42', async () => {
    const { runs, executor } = build()
    const run = executor.start({
      capability: 'test-gen',
      identity: WANG,
      override: { agentId: 'diagram-agent', promptRef: 'test-gen' },
      input: { summary: 'add tests' },
    })
    await executor.whenIdle()
    const done = runs.get(run.id)!
    expect(done.status).toBe('error')
    expect(done.outcomeReason).toMatch(/project/)
  })

  it('runs the diagram capability as a draft-only step — produces an artifact, writes nothing back', async () => {
    const { audit, runs, executor } = build()
    const run = executor.start({
      capability: 'diagram',
      identity: WANG,
      input: { idea: 'User logs in then sees the dashboard', diagramType: 'flowchart' },
    })
    await executor.whenIdle()

    const done = runs.get(run.id)!
    expect(done.status).toBe('done')
    expect(done.finishedAt).toBeTruthy()
    // The creative step yields an editable diagram-as-code + annotation artifact (DESIGN-0007) — the
    // exact shape the AI Diagramming tool reads back (resultRef.diagramCode / resultRef.annotation).
    expect(done.resultRef).toMatchObject({ kind: 'diagram', renderKind: 'mermaid' })
    expect(typeof done.resultRef?.diagramCode).toBe('string')
    expect((done.resultRef?.diagramCode as string).length).toBeGreaterThan(0)
    expect(done.resultRef?.annotation).toBeTruthy()

    // Draft-only: NOTHING is written back — nothing leaves the tool until a human hits Attach. The
    // agent's reads are still audited under the run's one correlationId (REQ-0021 trace).
    const trace = audit.list({ runId: done.correlationId })
    expect(trace.length).toBeGreaterThan(0)
    expect(trace.every((e) => e.attribution?.agent === 'diagram-agent')).toBe(true)
    expect(trace.some((e) => e.action === 'thread.post')).toBe(false)
  })

  it('uses the MODEL output as the diagram when a model is available (the creative step is AI)', async () => {
    // The diagram prompt makes the model emit a fenced ```mermaid block; the executor must surface
    // that as the diagram-as-code rather than the deterministic fallback.
    const modelMermaid = 'flowchart TD\n    A[Login] --> B{Valid?}\n    B -->|Yes| C[Dashboard]'
    const { runs, executor } = build(fakeTextgen('```mermaid\n' + modelMermaid + '\n```'))
    const run = executor.start({
      capability: 'diagram',
      identity: WANG,
      input: { idea: 'User logs in then sees the dashboard', diagramType: 'flowchart' },
    })
    await executor.whenIdle()

    const done = runs.get(run.id)!
    expect(done.status).toBe('done')
    // The model's Mermaid (fence stripped) is the diagram; the annotation stays the deterministic draft.
    expect(done.resultRef).toMatchObject({ kind: 'diagram', diagramCode: modelMermaid })
    expect(done.summaryStatus).toContain('ai')
    expect(done.resultRef?.annotation).toBeTruthy()
  })

  it('falls back to the deterministic diagram when the model answer is unusable', async () => {
    // A model that returns prose (no fenced diagram / no Mermaid header) must not reach the renderer —
    // the executor falls back to the deterministic generator so the tool never emits a broken diagram.
    const { runs, executor } = build(fakeTextgen('Sorry, I cannot draw that right now.'))
    const run = executor.start({
      capability: 'diagram',
      identity: WANG,
      input: { idea: 'User logs in then sees the dashboard', diagramType: 'flowchart' },
    })
    await executor.whenIdle()

    const done = runs.get(run.id)!
    expect(done.status).toBe('done')
    expect(done.summaryStatus).toContain('deterministic')
    expect((done.resultRef?.diagramCode as string).startsWith('flowchart TD')).toBe(true)
  })

  const LLAMA: AgentDescriptor = {
    id: 'local:llama3.1',
    kind: 'agent',
    contractVersion: '1.0.0',
    displayName: 'Local · Llama',
    location: 'local',
    status: 'enabled',
    authRef: 'aiprovider/local',
    capabilities: ['agent.run.generate'],
    tags: ['ai-provider'],
    provider: 'openai-compatible',
    model: 'llama3.1',
    endpoint: 'http://localhost:11434/v1',
    executorProvider: 'real',
    toolset: ['kb.search'],
    localOnly: true,
  }
  const startOnLlama = (executor: AgentExecutor) =>
    executor.start({
      capability: 'code-review',
      identity: WANG,
      sensitiveHint: true, // forces local; local:llama is local, so allowed
      override: { agentId: 'local:llama3.1', promptRef: 'code-review' },
      input: { text: 'review this', ticketId: 'REL-7' },
    })

  it('asks the gateway for purpose agent-executor, pinned to the descriptor, local-only kept (R-15)', async () => {
    const { gateway, calls } = fakeGateway({ generate: async () => 'from-provider' })
    const { runs, executor, registry } = build(undefined, {}, gateway)
    registry.upsert(LLAMA)
    const run = startOnLlama(executor)
    await executor.whenIdle()

    expect(calls).toEqual([
      {
        purpose: 'agent-executor',
        pin: { providerId: 'local', modelId: 'llama3.1' },
        localOnly: true,
      },
    ])
    const done = runs.get(run.id)!
    expect(done.status).toBe('done')
    expect(done.resultRef).toMatchObject({ text: 'from-provider' })
  })

  it('follows the purpose route for a descriptor that is not a provider model (no pin)', async () => {
    const { gateway, calls } = fakeGateway({ generate: async () => 'x' })
    const { executor } = build(undefined, {}, gateway)
    executor.start({ capability: 'diagram', identity: WANG, input: { idea: 'a' } })
    await executor.whenIdle()
    expect(calls).toEqual([{ purpose: 'agent-executor', pin: undefined, localOnly: undefined }])
  })

  it('fails the run with the gateway refusal, never on the mock (F10)', async () => {
    const refusal = new GatewayRefusal('credential-missing', 'no credential for local')
    const { gateway } = fakeGateway(undefined, () => refusal)
    const { runs, executor, registry } = build(undefined, {}, gateway)
    registry.upsert(LLAMA)
    const run = startOnLlama(executor)
    await executor.whenIdle()

    const done = runs.get(run.id)!
    expect(done.status).toBe('error')
    expect(done.outcomeReason).toContain('no credential for local')
  })

  it('fails a mock descriptor by name when agent-executor is unassigned: MockAgentProvider never runs', async () => {
    const unassigned = new GatewayRefusal('purpose-unassigned', 'no route for agent-executor')
    const { gateway } = fakeGateway(undefined, () => unassigned)
    const spy = jest.spyOn(MockAgentProvider.prototype, 'run')
    try {
      const { runs, executor } = build(undefined, {}, gateway)
      const run = executor.start({ capability: 'diagram', identity: WANG, input: { idea: 'a' } })
      await executor.whenIdle()
      expect(runs.get(run.id)!.status).toBe('error')
      expect(runs.get(run.id)!.outcomeReason).toContain('agent-executor')
      expect(spy).not.toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it('a login-CLI route: the claude CLI answers the run, no in-process call (P-8)', async () => {
    const spy = jest
      .spyOn(claudeCli, 'createClaudeCliStreamer')
      .mockReturnValue(async function* () {
        yield 'login answer'
      })
    const savedBin = process.env.CLAUDE_BIN
    process.env.CLAUDE_BIN = process.execPath // an existing path stands in for the claude binary
    const streamer = jest.fn()
    const gateway = {
      routeOf: () => ({ providerId: 'claude', modelId: 'claude-opus-4-8', wire: 'cli' }),
      wireOf: async () => 'cli',
      streamer,
      cliEnv: () => ({ env: {}, model: 'claude-opus-4-8', end: () => undefined }),
      admitCli: async () => ({ release: async () => undefined }),
    } as unknown as ModelGateway
    try {
      const { runs, executor } = build(undefined, {}, gateway)
      const run = executor.start({ capability: 'diagram', identity: WANG, input: { idea: 'a' } })
      await executor.whenIdle()
      expect(runs.get(run.id)!.status).toBe('done')
      expect(spy).toHaveBeenCalledTimes(1)
      expect(spy.mock.calls[0][0]).toMatchObject({ model: 'claude-opus-4-8' })
      expect(streamer).not.toHaveBeenCalled()
    } finally {
      if (savedBin === undefined) delete process.env.CLAUDE_BIN
      else process.env.CLAUDE_BIN = savedBin
      spy.mockRestore()
    }
  })

  it('runs MockAgentProvider only when the route names the mock provider', async () => {
    const { gateway } = fakeGateway(undefined, () => ({ providerId: 'mock' }))
    const spy = jest.spyOn(MockAgentProvider.prototype, 'run')
    try {
      const { runs, executor } = build(undefined, {}, gateway)
      const run = executor.start({ capability: 'diagram', identity: WANG, input: { idea: 'a' } })
      await executor.whenIdle()
      expect(runs.get(run.id)!.status).toBe('done')
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      spy.mockRestore()
    }
  })

  it('errors the run by name when no gateway is configured', async () => {
    const audit = new AuditStore()
    const secrets = new SecretStore()
    const tools = new ToolGatewayService(
      new GovernanceService(audit),
      audit,
      secrets,
      mockToolset(),
    )
    tools.onModuleInit()
    const registry = new RegistryService()
    registry.registerAll(mockExtensions())
    const runs = new RunStore()
    const executor = new AgentExecutor(
      new BindingStore(),
      runs,
      new AgentCatalog(registry),
      new PromptService(new InMemoryPromptRepository()),
      tools,
    )
    const run = executor.start({ capability: 'diagram', identity: WANG, input: { idea: 'a' } })
    await executor.whenIdle()
    expect(runs.get(run.id)!.outcomeReason).toContain('No model gateway')
  })

  it('escalates a sensitive code result — no ai-auto write-back is performed', async () => {
    const { audit, runs, executor, registry } = build()
    // A local mock agent: the diagram agent runs on the cloud seam, so the force-local gate refuses it.
    registry.upsert({
      id: 'local-mock',
      kind: 'agent',
      contractVersion: '1.0.0',
      displayName: 'Local mock',
      location: 'local',
      status: 'enabled',
      capabilities: ['agent.run.generate'],
      tags: [],
      provider: 'mock',
      executorProvider: 'mock',
      toolset: ['kb.search'],
    })
    // Override to a local code-producing run whose input touches a sensitive area.
    const run = executor.start({
      capability: 'test-gen',
      identity: WANG,
      override: { agentId: 'local-mock', promptRef: 'test-gen' },
      input: { areas: ['schema'], summary: 'alter table billing' },
      sensitiveHint: true,
    })
    await executor.whenIdle()

    const settled = runs.get(run.id)!
    expect(settled.status).toBe('escalated')
    expect(settled.outcomeReason).toMatch(/not ai-auto/i)
    // No draft-MR / thread write-back happened for the escalated run.
    expect(
      audit.list({ runId: settled.correlationId }).some((e) => e.action === 'mr.comment'),
    ).toBe(false)
  })

  it('refuses a cloud agent for a sensitive/local-only task (force-local rule)', () => {
    const { executor } = build()
    // The code-review default binds the cloud review-agent-v1; flagging the task sensitive forces local.
    expect(() =>
      executor.start({ capability: 'code-review', identity: WANG, sensitiveHint: true }),
    ).toThrow(BadRequestException)
  })

  it('refuses the diagram agent for a sensitive request: it runs on the cloud seam (L-0148)', () => {
    const { executor } = build()
    expect(() =>
      executor.start({ capability: 'diagram', identity: WANG, sensitiveHint: true }),
    ).toThrow(/"diagram-agent" is cloud/)
  })

  it('errors the run (not throws) when the bound prompt entry point is missing', async () => {
    const { runs, executor } = build()
    const run = executor.start({
      capability: 'diagram',
      identity: WANG,
      override: { agentId: 'diagram-agent', promptRef: 'no-such-entry-point' },
    })
    await executor.whenIdle()
    expect(runs.get(run.id)!.status).toBe('error')
  })
})

describe('AgentExecutor — a failure after the run is gone', () => {
  // `pump()` schedules `process()` with no rejection handler, so the error handler itself must not
  // throw: a run removed (or settled) while the model was working used to make its error
  // transition throw `Unknown run`, an unhandled rejection.
  it('settles quietly instead of rejecting from the error handler', async () => {
    const rejections: unknown[] = []
    const onRejection = (reason: unknown) => rejections.push(reason)
    process.on('unhandledRejection', onRejection)
    try {
      const holder: { runs?: RunStore } = {}
      const textgen: FakeModel = {
        generate: async () => {
          holder.runs?.clear()
          throw new Error('model down')
        },
      }
      const built = build(textgen)
      holder.runs = built.runs
      built.executor.start({ capability: 'code-review', identity: WANG })
      await built.executor.whenIdle()
      await new Promise((resolve) => setImmediate(resolve))
      expect(rejections).toEqual([])
    } finally {
      process.off('unhandledRejection', onRejection)
    }
  })
})

describe('AgentExecutor — queueing beyond the concurrency cap (maxConcurrency = 2)', () => {
  const ALICE: Identity = { username: 'alice', role: 'CN Developer', side: 'CN' }
  const BOB: Identity = { username: 'bob', role: 'CN Developer', side: 'CN' }
  const CAROL: Identity = { username: 'carol', role: 'CN Developer', side: 'CN' }
  const DAVE: Identity = { username: 'dave', role: 'CN Developer', side: 'CN' }

  // A model seam whose `generate()` blocks until the test explicitly releases it, so the test can hold
  // a run "in flight" on purpose — that's what lets it force the concurrency cap and observe the queue.
  // Release is FIFO (oldest still-blocked `generate()` call first), which is exactly the order the
  // executor's own workers reach it in, so the test never has to guess which run a call belongs to.
  function gatedTextgen() {
    const waiting: Array<() => void> = []
    const textgen: FakeModel = {
      generate: (_system: string, userText: string) =>
        new Promise<string>((resolve) => {
          waiting.push(() => resolve(`answer:${userText}`))
        }),
    }
    const releaseNext = (): void => {
      waiting.shift()?.()
    }
    return { textgen, releaseNext }
  }

  // Flushes every pending microtask (promise chains already scheduled), without waiting on any real
  // timer — a macrotask boundary is enough since nothing in this path does real I/O.
  const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

  it("executes a queued run with its own identity, not the latest caller's", async () => {
    const { textgen, releaseNext } = gatedTextgen()
    const { audit, runs, executor } = build(textgen)

    executor.start({ capability: 'code-review', identity: ALICE, input: { ticketId: 'REL-1' } })
    executor.start({ capability: 'code-review', identity: BOB, input: { ticketId: 'REL-2' } })
    await tick()

    // Both worker slots (maxConcurrency === 2) are occupied — this one queues.
    const run3 = executor.start({
      capability: 'code-review',
      identity: CAROL,
      input: { ticketId: 'REL-3' },
    })
    await tick()

    releaseNext() // frees alice's slot
    await tick()

    // A later, unrelated start() is exactly what used to smuggle ITS identity onto the run that was
    // already queued (the bug: `pump()` ran with the latest `start()`'s captured identity/agent/
    // binding/input, not the queued job's own).
    const run4 = executor.start({
      capability: 'code-review',
      identity: DAVE,
      input: { ticketId: 'REL-4' },
    })
    await tick()

    releaseNext() // bob's run finishes
    await tick()
    releaseNext() // carol's queued run finishes
    await tick()
    releaseNext() // dave's queued run finishes
    await tick()

    const actorOf = (runId: string): string | undefined => {
      const rec = runs.get(runId)!
      return audit.list({ runId: rec.correlationId }).find((e) => e.action === 'thread.post')?.actor
    }

    expect(actorOf(run3.id)).toBe('carol')
    expect(actorOf(run4.id)).toBe('dave')
  })

  it('drains the queue without a further start()', async () => {
    const { textgen, releaseNext } = gatedTextgen()
    const { runs, executor } = build(textgen)

    executor.start({ capability: 'code-review', identity: ALICE, input: { ticketId: 'REL-21' } })
    executor.start({ capability: 'code-review', identity: BOB, input: { ticketId: 'REL-22' } })
    await tick()

    const run3 = executor.start({
      capability: 'code-review',
      identity: CAROL,
      input: { ticketId: 'REL-23' },
    })
    await tick()

    releaseNext() // frees alice's slot — the fix re-pumps here and starts carol's queued run
    await tick()
    releaseNext() // frees bob's slot
    await tick()
    releaseNext() // carol's run finishes

    // No further start() happens. Without the re-pump this hangs — the queued run stays `queued`
    // forever and whenIdle() never resolves.
    await expect(executor.whenIdle()).resolves.toBeUndefined()
    expect(runs.get(run3.id)!.status).toBe('done')
  })

  it('refuses a start beyond AGENT_MAX_PENDING with 429 and creates no run', async () => {
    const { textgen, releaseNext } = gatedTextgen()
    const { runs, executor } = build(textgen, {
      AGENT_MAX_CONCURRENCY: '1',
      AGENT_MAX_PENDING: '1',
    })
    const start = (ticketId: string) =>
      executor.start({ capability: 'code-review', identity: ALICE, input: { ticketId } })
    start('REL-31') // runs
    start('REL-32') // waits
    await tick()
    expect(() => start('REL-33')).toThrow(/queue is full/)
    expect(runs.list()).toHaveLength(2)
    releaseNext()
    await tick()
    releaseNext()
    await executor.whenIdle()
  })

  it('reads AGENT_MAX_CONCURRENCY and falls back on an unusable value', async () => {
    for (const [raw, running] of [
      ['3', 3],
      ['0x2', 2],
      ['-1', 2],
    ] as const) {
      const { textgen, releaseNext } = gatedTextgen()
      const { runs, executor } = build(textgen, { AGENT_MAX_CONCURRENCY: raw })
      for (const t of ['a', 'b', 'c', 'd']) {
        executor.start({ capability: 'code-review', identity: ALICE, input: { ticketId: t } })
      }
      await tick()
      expect(runs.list().filter((r) => r.status === 'running')).toHaveLength(running)
      for (let i = 0; i < 4; i++) {
        releaseNext()
        await tick()
      }
      await executor.whenIdle()
    }
  })
})
