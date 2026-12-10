import { RequirementInterrogationService } from './requirement-interrogation.service'
import type { TextGenerationService } from '../core/textgen/textgen.service'

function svc(generate: jest.Mock): RequirementInterrogationService {
  const textgen = { available: () => true, generate } as unknown as TextGenerationService
  return new RequirementInterrogationService(textgen)
}

describe('RequirementInterrogationService.interrogate', () => {
  it('passes goal-gate instruction when phase is goal_gate and returns parsed output', async () => {
    const generate = jest.fn(async (_system: string, _userText: string) =>
      JSON.stringify({ coverage: { '1': 'partial' }, questions: [] }),
    )
    const out = await svc(generate).interrogate({
      originalText: 'idea',
      rounds: [],
      phase: 'goal_gate',
    })
    const systemArg = generate.mock.calls[0][0] as string
    expect(systemArg).toMatch(/GOAL GATE/)
    expect(out.coverage['1']).toBe('partial')
  })

  it('does NOT pass goal-gate instruction when phase is clarifying', async () => {
    const generate = jest.fn(async (_system: string, _userText: string) =>
      JSON.stringify({ coverage: {}, questions: [] }),
    )
    await svc(generate).interrogate({ originalText: 'idea', rounds: [], phase: 'clarifying' })
    expect(generate.mock.calls[0][0] as string).not.toMatch(/GOAL GATE/)
  })
})

describe('RequirementInterrogationService.decompose', () => {
  it('returns a parsed decompose result', async () => {
    const generate = jest.fn(async () =>
      JSON.stringify({ refinedRequirement: 'clear', stories: [] }),
    )
    const out = await svc(generate).decompose({ originalText: 'idea', rounds: [] })
    expect(out.refinedRequirement).toBe('clear')
    expect(out.stories).toEqual([])
  })
})

const OUT = JSON.stringify({ coverage: { '1': 'clear' }, questions: [] })

describe('workspace routing', () => {
  it('uses the plain generator when no workspace is given', async () => {
    const generate = jest.fn().mockResolvedValue(OUT)
    const generateInWorkspace = jest.fn()
    const svc = new RequirementInterrogationService({
      generate,
      generateInWorkspace,
    } as never)
    await svc.interrogate({ originalText: 'x', rounds: [], phase: 'goal_gate' })
    expect(generate).toHaveBeenCalledWith(expect.any(String), expect.any(String), {
      purpose: 'textgen:requirement-interrogation',
    })
    expect(generateInWorkspace).not.toHaveBeenCalled()
  })

  it('routes through the workspace generator when one is given', async () => {
    const generate = jest.fn()
    const generateInWorkspace = jest.fn().mockResolvedValue(OUT)
    const svc = new RequirementInterrogationService({
      generate,
      generateInWorkspace,
    } as never)
    await svc.interrogate({
      originalText: 'x',
      rounds: [],
      phase: 'goal_gate',
      workspaceDir: '/ws/1',
    })
    expect(generateInWorkspace).toHaveBeenCalledWith(
      expect.stringContaining('CONTEXT.md'),
      expect.any(String),
      '/ws/1',
      { purpose: 'requirement-workspace' },
    )
    expect(generate).not.toHaveBeenCalled()
  })

  it('routes decompose through the workspace generator too', async () => {
    const generateInWorkspace = jest.fn().mockResolvedValue(
      JSON.stringify({
        refinedRequirement: 'r',
        stories: [],
        keyEntities: [],
        successCriteria: [],
        assumptions: [],
        edgeCases: [],
        needsClarification: [],
      }),
    )
    const svc = new RequirementInterrogationService({
      generate: jest.fn(),
      generateInWorkspace,
    } as never)
    await svc.decompose({ originalText: 'x', rounds: [], workspaceDir: '/ws/2' })
    expect(generateInWorkspace).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      '/ws/2',
      { purpose: 'requirement-workspace' },
    )
  })

  it('treats an empty-string workspaceDir as no workspace', async () => {
    const generate = jest.fn().mockResolvedValue(OUT)
    const generateInWorkspace = jest.fn()
    const svc = new RequirementInterrogationService({
      generate,
      generateInWorkspace,
    } as never)
    await svc.interrogate({ originalText: 'x', rounds: [], phase: 'goal_gate', workspaceDir: '' })
    expect(generate).toHaveBeenCalled()
    expect(generateInWorkspace).not.toHaveBeenCalled()
  })

  it('treats a whitespace-only workspaceDir as no workspace', async () => {
    const generate = jest.fn().mockResolvedValue(OUT)
    const generateInWorkspace = jest.fn()
    const svc = new RequirementInterrogationService({
      generate,
      generateInWorkspace,
    } as never)
    await svc.interrogate({
      originalText: 'x',
      rounds: [],
      phase: 'goal_gate',
      workspaceDir: '   ',
    })
    expect(generate).toHaveBeenCalled()
    expect(generateInWorkspace).not.toHaveBeenCalled()
  })
})
