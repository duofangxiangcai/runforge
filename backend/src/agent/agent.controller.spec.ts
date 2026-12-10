import { BadRequestException } from '@nestjs/common'
import { AuthService } from '../core/governance/auth.service'
import { ADMIN_ROLE } from '../core/governance/demo-accounts'
import { AgentController } from './agent.controller'
import type { AgentCatalog } from './agent-catalog'
import type { AgentExecutor } from './agent-executor.service'
import { BindingStore } from './binding.store'
import { RunStore } from './run.store'

// The agent BFF's authorization surface. Every route authenticates; what these specs cover is what
// happens AFTER that — the back-office write is Admin-only and the run reads are scoped to the
// caller, the same two rules `projects.controller.ts` and `activity.controller.ts` already state.

const ADMIN = { username: 'admin', role: ADMIN_ROLE, side: 'DE' as const }
const DEVELOPER = { username: 'wang', role: 'CN Developer', side: 'CN' as const }

function make() {
  const auth = new AuthService()
  auth.register('tok-admin', ADMIN)
  auth.register('tok-dev', DEVELOPER)
  const bindings = new BindingStore()
  const runs = new RunStore()
  const list = jest.fn(() => [])
  const catalog = {
    list,
    resolve: (id: string) => (id === 'diagram-agent' ? { id } : undefined),
  } as unknown as AgentCatalog
  const start = jest.fn(() => ({ id: 'run-1' }))
  const executor = { start } as unknown as AgentExecutor
  return {
    c: new AgentController(auth, catalog, bindings, runs, executor),
    auth,
    bindings,
    runs,
    list,
    start,
  }
}

const BINDING_BODY = {
  agentId: 'diagram-agent',
  promptRef: 'diagram',
  skills: ['mermaid'],
  localOnly: true,
}

describe('PUT agent/bindings/:capability (back-office write)', () => {
  it('lets an admin write the default and records who did it', async () => {
    const { c, bindings } = make()
    const saved = await c.setBinding('diagram', BINDING_BODY, 'Bearer tok-admin')
    expect(saved.updatedBy).toBe('admin')
    expect(bindings.get('diagram')?.agentId).toBe('diagram-agent')
  })
})

describe('PUT agent/bindings/:capability (request validation)', () => {
  it.each([
    ['an unknown capability', 'bogus', BINDING_BODY, 'Invalid option'],
    ['a non-array skills', 'diagram', { ...BINDING_BODY, skills: 'mermaid' }, 'skills'],
    ['a blank agentId', 'diagram', { ...BINDING_BODY, agentId: ' ' }, 'agentId'],
    ['an unknown promptRef', 'diagram', { ...BINDING_BODY, promptRef: 'diagarm' }, 'promptRef'],
    [
      'an agent the registry does not know',
      'diagram',
      { ...BINDING_BODY, agentId: 'x' },
      'agentId',
    ],
  ])('refuses %s with a 400 and stores nothing', (_label, capability, body, message) => {
    const { c, bindings } = make()
    const before = bindings.list()
    expect(() => c.setBinding(capability, body, 'Bearer tok-admin')).toThrow(BadRequestException)
    expect(() => c.setBinding(capability, body, 'Bearer tok-admin')).toThrow(message)
    expect(bindings.list()).toEqual(before)
  })
})

describe('POST agent/runs (request validation)', () => {
  it.each([
    ['a null body', null],
    ['an unknown capability', { capability: 'bogus' }],
    ['a non-object input', { capability: 'diagram', input: 'idea' }],
    ['a non-object override', { capability: 'diagram', override: 'x' }],
  ])('refuses %s with a 400 before the executor runs', (_label, body) => {
    const { c, start } = make()
    expect(() => c.startRun(body, 'Bearer tok-dev')).toThrow(BadRequestException)
    expect(start).not.toHaveBeenCalled()
  })

  it('forwards a valid body with the identity from the token', () => {
    const { c, start } = make()
    c.startRun(
      {
        capability: 'diagram',
        override: { agentId: '' },
        input: { idea: 'x' },
        sensitiveHint: true,
      },
      'Bearer tok-dev',
    )
    expect(start).toHaveBeenCalledWith({
      capability: 'diagram',
      identity: DEVELOPER,
      override: { agentId: '' },
      input: { idea: 'x' },
      sensitiveHint: true,
    })
  })
})

describe('GET agent/agents', () => {
  it.each([
    ['true', true],
    ['True', true],
    ['1', true],
    ['yes', true],
    ['false', false],
    [undefined, false],
  ])('reads localOnly=%s as %s', (value, expected) => {
    const { c, list } = make()
    c.agents(value, 'Bearer tok-dev')
    expect(list).toHaveBeenCalledWith(expected)
  })
})

// A run carries the raw model output (`resultRef`) and the input the principal supplied, so the
// list/get pair is read-scoped the way `activity.controller.ts` scopes the audit log: the Admin
// role sees everything, everyone else sees only their own.
function seedRun(runs: RunStore, startedBy: string, startedAt: string) {
  return runs.create({
    capability: 'diagram',
    agentId: 'diagram-agent',
    bindingSnapshot: {
      capability: 'diagram',
      agentId: 'diagram-agent',
      promptRef: 'diagram',
      skills: [],
      localOnly: true,
    },
    attribution: { agent: 'diagram-agent', prompt: 'diagram', skills: [] },
    status: 'queued',
    correlationId: `corr-${startedBy}`,
    startedAt,
    startedBy,
  })
}

// The thrown response as a caller sees it: status plus message. Used to compare the answer for a
// foreign run id against the answer for an unknown one.
function refusalFor(call: () => unknown): { status: number; message: string } {
  try {
    call()
  } catch (err) {
    const e = err as { getStatus(): number; message: string }
    return { status: e.getStatus(), message: e.message }
  }
  throw new Error('expected the call to be refused')
}

describe('GET agent/runs (the Home AI Agents list)', () => {
  it('returns only the calling principal’s own runs', () => {
    const { c, runs } = make()
    seedRun(runs, 'wang', '2026-06-08T01:00:00Z')
    seedRun(runs, 'becker', '2026-06-08T02:00:00Z')

    const mine = c.listRuns('Bearer tok-dev')
    expect(mine.map((r) => r.startedBy)).toEqual(['wang'])
  })

  it('keeps the full view for the Admin role, as the activity BFF does', () => {
    const { c, runs } = make()
    seedRun(runs, 'wang', '2026-06-08T01:00:00Z')
    seedRun(runs, 'becker', '2026-06-08T02:00:00Z')

    expect(c.listRuns('Bearer tok-admin')).toHaveLength(2)
  })
})

describe('GET agent/runs/:id', () => {
  it('answers a foreign run exactly as it answers an unknown one (no existence leak)', () => {
    const { c, runs } = make()
    const foreign = seedRun(runs, 'becker', '2026-06-08T01:00:00Z')
    const unknown = 'run-does-not-exist'

    expect(refusalFor(() => c.getRun(foreign.id, 'Bearer tok-dev'))).toEqual({
      status: 404,
      message: `Unknown run: ${foreign.id}`,
    })
    expect(refusalFor(() => c.getRun(unknown, 'Bearer tok-dev'))).toEqual({
      status: 404,
      message: `Unknown run: ${unknown}`,
    })
  })

  it('serves the caller their own run, and the Admin anyone’s', () => {
    const { c, runs } = make()
    const mine = seedRun(runs, 'wang', '2026-06-08T01:00:00Z')
    expect(c.getRun(mine.id, 'Bearer tok-dev').id).toBe(mine.id)
    expect(c.getRun(mine.id, 'Bearer tok-admin').id).toBe(mine.id)
  })
})
