import { UnauthorizedException } from '@nestjs/common'
import { DiagramAssistController } from './diagram-assist.controller'

const identity = { username: 'lorin' } as any
const auth = { authenticate: jest.fn(() => identity) } as any
const governance = { govern: jest.fn(async (_o: unknown, fn: () => unknown) => fn()) } as any

describe('DiagramAssistController', () => {
  beforeEach(() => jest.clearAllMocks())

  it('annotate: authenticates, governs once, returns the service result', async () => {
    const service = {
      annotate: jest.fn(async () => ({
        annotation: { title: 'T', description: '', nodeNotes: [], assumptions: [] },
        provenance: 'ai-grounded',
      })),
    } as any
    const ctrl = new DiagramAssistController(auth, governance, service)
    const out = await ctrl.annotate(
      { idea: 'i', diagramType: 'flowchart', diagramCode: 'c' },
      'Bearer t',
    )
    expect(auth.authenticate).toHaveBeenCalled()
    expect(governance.govern).toHaveBeenCalledTimes(1)
    expect(governance.govern.mock.calls[0][0]).toMatchObject({ action: 'diagram.annotate' })
    expect(out.provenance).toBe('ai-grounded')
  })

  it('requirements: governs with the diagram.requirements action', async () => {
    const service = {
      draftRequirements: jest.fn(async () => ({
        requirements: { title: '', story: '', invest: '', clauses: [{ kind: 'todo', text: 'x' }] },
        provenance: 'deterministic',
      })),
    } as any
    const ctrl = new DiagramAssistController(auth, governance, service)
    await ctrl.requirements(
      {
        idea: 'i',
        diagramCode: 'c',
        annotation: { title: '', description: '', nodeNotes: [], assumptions: [] },
      },
      'Bearer t',
    )
    expect(governance.govern.mock.calls[0][0]).toMatchObject({ action: 'diagram.requirements' })
  })

  // Ruling 1's OTHER named consumer: `degraded` has to survive the transport, not just the service.
  // `KbController.ask` got this test for SSE; these two endpoints did not, so rewriting the controller
  // to hand back `{ annotation, provenance }` — the exact refactor that produced the round-1 Important
  // in multi-query.ts:137 — dropped the caveat on the wire with every test green. The assertion is
  // deliberately on the WHOLE payload: anything less is satisfied by a reconstruction.
  it('annotate: passes the service payload through whole, including degraded', async () => {
    const payload = {
      annotation: { title: 'T', description: 'd', nodeNotes: ['n'], assumptions: ['a'] },
      provenance: 'ai-grounded',
      degraded: { reason: 'embedder-unavailable' },
    }
    const service = { annotate: jest.fn(async () => payload) } as any
    const ctrl = new DiagramAssistController(auth, governance, service)
    const out = await ctrl.annotate(
      { idea: 'i', diagramType: 'flowchart', diagramCode: 'c' },
      'Bearer t',
    )
    expect(out).toEqual(payload)
  })

  it('requirements: passes the service payload through whole, including degraded', async () => {
    const payload = {
      requirements: { title: 't', story: 's', invest: 'i', clauses: [{ kind: 'todo', text: 'x' }] },
      provenance: 'ai-grounded',
      degraded: { reason: 'index-empty' },
    }
    const service = { draftRequirements: jest.fn(async () => payload) } as any
    const ctrl = new DiagramAssistController(auth, governance, service)
    const out = await ctrl.requirements(
      {
        idea: 'i',
        diagramCode: 'c',
        annotation: { title: '', description: '', nodeNotes: [], assumptions: [] },
      },
      'Bearer t',
    )
    expect(out).toEqual(payload)
  })

  // The false-positive half: a healthy call must not grow a `degraded` key out of nowhere, or a UI
  // that branches on its presence would caveat every answer and the signal would stop meaning anything.
  it('carries no degraded key when the service reports none', async () => {
    const payload = {
      annotation: { title: 'T', description: '', nodeNotes: [], assumptions: [] },
      provenance: 'ai-grounded',
    }
    const service = { annotate: jest.fn(async () => payload) } as any
    const ctrl = new DiagramAssistController(auth, governance, service)
    const out = await ctrl.annotate(
      { idea: 'i', diagramType: 'flowchart', diagramCode: 'c' },
      'Bearer t',
    )
    expect('degraded' in out).toBe(false)
  })

  // The body is untyped at runtime. `String(x)` used to stringify whatever arrived, so `{}` reached
  // the prompt and the deterministic fallback as the annotation text "[object Object]".
  it('requirements: keeps only real strings from the annotation, never stringified objects', async () => {
    const service = { draftRequirements: jest.fn(async () => ({})) } as any
    const ctrl = new DiagramAssistController(auth, governance, service)
    await ctrl.requirements(
      {
        idea: 'i',
        diagramCode: 'c',
        annotation: {
          title: 5,
          description: { x: 1 },
          nodeNotes: ['n1', {}, 2, ['a', 'b']],
          assumptions: 'not an array',
        },
      } as any,
      'Bearer t',
    )
    expect(service.draftRequirements).toHaveBeenCalledWith(
      'i',
      'c',
      { title: '', description: '', nodeNotes: ['n1'], assumptions: [] },
      'lorin',
    )
  })

  it('rejects an unauthenticated call before any work', () => {
    const throwingAuth = {
      authenticate: jest.fn(() => {
        throw new UnauthorizedException()
      }),
    } as any
    const service = { annotate: jest.fn() } as any
    const ctrl = new DiagramAssistController(throwingAuth, governance, service)
    expect(() =>
      ctrl.annotate({ idea: 'i', diagramType: 'flowchart', diagramCode: 'c' }, undefined),
    ).toThrow(UnauthorizedException)
    expect(service.annotate).not.toHaveBeenCalled()
  })
})
