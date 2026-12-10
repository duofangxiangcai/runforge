import type { TextGenerationService } from '../../textgen/textgen.service'
import type { CodeAnalysisRequest } from './code-analysis.port'
import { DEFAULT_CLAUDE_CLI_TIMEOUTS } from '../../kb/answer/claude-cli-streamer'
import {
  analysisTimeoutMsOf,
  ANALYSIS_IDLE_MS,
  CliCodeAnalysis,
  CODE_ANALYSIS_SYSTEM,
  DEFAULT_ANALYSIS_TIMEOUT_MS,
  EMPTY_ANALYSIS_DETAIL,
  NO_CODE_ROOTS_DETAIL,
  NOT_IN_REPOSITORY,
  NO_WORKSPACE_DETAIL,
  saysNotInRepository,
} from './cli-code-analysis'
import { AgentNotAdmittedError } from '../../../runtime/agt/agent-not-admitted.error'

const CORE = '/srv/repos/sampleapp-core'
const PPA = '/srv/repos/sampleapp-ppa'

const request: CodeAnalysisRequest = {
  topic: 'how a subscription is cancelled',
  codePaths: [{ repo: 'sampleapp-core', glob: 'src/main/java/**' }],
}

const textgen = (over: Partial<TextGenerationService>): TextGenerationService =>
  ({
    workspaceAvailable: () => true,
    generateInWorkspace: async () => 'CancelService.cancel() writes the end date.',
    ...over,
  }) as TextGenerationService

describe('CliCodeAnalysis', () => {
  it('reads the repository the page names, and no other', async () => {
    const dirs: string[] = []
    const analysis = new CliCodeAnalysis(
      textgen({
        generateInWorkspace: async (_system: string, _user: string, dir: string) => {
          dirs.push(dir)
          return 'CancelService.cancel() writes the end date.'
        },
      }),
      [CORE, PPA],
    )
    const outcome = await analysis.analyze(request)
    expect(dirs).toEqual([CORE])
    expect(outcome).toMatchObject({ kind: 'analyzed', roots: [CORE] })
    expect(outcome.kind === 'analyzed' && outcome.notes).toContain('CancelService')
    // The notes name the repository rather than the server path it sits at: a draft is written
    // from them, and an absolute path of the backend host is not a fact about the code.
    expect(outcome.kind === 'analyzed' && outcome.notes).toContain('sampleapp-core')
    expect(outcome.kind === 'analyzed' && outcome.notes).not.toContain('/srv/repos')
  })

  it('reads every configured root when the page names no repository', async () => {
    const dirs: string[] = []
    const analysis = new CliCodeAnalysis(
      textgen({
        generateInWorkspace: async (_system: string, _user: string, dir: string) => {
          dirs.push(dir)
          return `what ${dir} does`
        },
      }),
      [CORE, PPA],
    )
    const outcome = await analysis.analyze({
      topic: 'how a subscription is cancelled',
      codePaths: [],
    })
    expect(dirs).toEqual([CORE, PPA])
    expect(outcome).toMatchObject({ kind: 'analyzed', roots: [CORE, PPA] })
  })

  it('reports unavailable where the workspace call is not available, and asks the model nothing', async () => {
    let calls = 0
    const analysis = new CliCodeAnalysis(
      textgen({
        workspaceAvailable: () => false,
        generateInWorkspace: async () => {
          calls += 1
          return 'anything at all'
        },
      }),
      [CORE],
    )
    await expect(analysis.analyze(request)).resolves.toEqual({
      kind: 'unavailable',
      detail: NO_WORKSPACE_DETAIL,
    })
    expect(calls).toBe(0)
  })

  // MODEL-GAVE-UP AND NOT UNAVAILABLE. The workspace call was there and was made, and the analysis
  // ended because the CLI died or its budget ran out. The root is bound, so an operator sent here
  // by the word "unavailable" would find nothing to fix.
  it('reports model-gave-up when the workspace call throws, not letting it out', async () => {
    const analysis = new CliCodeAnalysis(
      textgen({
        generateInWorkspace: async () => {
          throw new Error('the claude CLI exited with code 1')
        },
      }),
      [CORE],
    )
    const outcome = await analysis.analyze(request)
    expect(outcome.kind).toBe('model-gave-up')
    expect(outcome.kind === 'model-gave-up' && outcome.detail).toContain('exited with code 1')
  })

  // UC-OPS-11: a call the agent register refused never reached a model, so it is `unavailable`
  // (an operator has a row to commit), not `model-gave-up`.
  it('reports unavailable when the agent register refuses the workspace call', async () => {
    const refused = new AgentNotAdmittedError('agent:documentation', 'core/agent:unregistered')
    const analysis = new CliCodeAnalysis(
      textgen({
        generateInWorkspace: async () => {
          throw refused
        },
      }),
      [CORE],
    )
    await expect(analysis.analyze(request)).resolves.toEqual({
      kind: 'unavailable',
      detail: refused.message,
    })
  })

  // A model that answers with nothing is a model that did not deliver, and the estate it was
  // pointed at is bound and readable. Not `not-in-code` either: a blank answer is not a documented
  // absence.
  it('reports model-gave-up when the model answers with nothing', async () => {
    const analysis = new CliCodeAnalysis(textgen({ generateInWorkspace: async () => '  \n  ' }), [
      CORE,
    ])
    await expect(analysis.analyze(request)).resolves.toEqual({
      kind: 'model-gave-up',
      detail: EMPTY_ANALYSIS_DETAIL,
    })
  })

  it('reports unavailable when no root is configured at all', async () => {
    let calls = 0
    const analysis = new CliCodeAnalysis(
      textgen({
        generateInWorkspace: async () => {
          calls += 1
          return 'anything at all'
        },
      }),
      [],
    )
    await expect(analysis.analyze(request)).resolves.toEqual({
      kind: 'unavailable',
      detail: NO_CODE_ROOTS_DETAIL,
    })
    expect(calls).toBe(0)
  })

  it('sends the system prompt, the rendered request and the directory, and nothing else', async () => {
    const seen: unknown[] = []
    let argCount = 0
    const analysis = new CliCodeAnalysis(
      textgen({
        // `...args` rather than named parameters, the way `doc-review.agent.spec.ts` does it:
        // named parameters only ever see the ones the signature declares, which is exactly the
        // "and nothing else" half of this assertion.
        generateInWorkspace: async (...args: unknown[]) => {
          argCount = args.length
          seen.push(...args)
          return 'CancelService.cancel() writes the end date.'
        },
      }),
      [CORE],
    )
    await analysis.analyze(request)
    // FOUR, since this lane names its own wall clock budget: the streamer's default is the answer
    // lane's and is too short to read a repository (see `DEFAULT_ANALYSIS_TIMEOUT_MS`). The count is
    // still asserted, because "and nothing else" is what keeps a caller from quietly passing more.
    expect(argCount).toBe(4)
    expect(seen[0]).toContain('Read, Grep and Glob')
    expect(seen[1]).toContain('how a subscription is cancelled')
    expect(seen[1]).toContain('src/main/java/**')
    expect(seen[2]).toBe(CORE)
    // The purpose (the docs-workspace route) and the budget, both halves of it: the ceiling and the
    // silence limit answer different questions, and this lane needs the second one because it
    // streams for minutes.
    expect(seen[3]).toEqual({
      purpose: 'docs-workspace',
      budget: { totalMs: DEFAULT_ANALYSIS_TIMEOUT_MS, idleMs: ANALYSIS_IDLE_MS },
    })
  })
})

// A repository that was read and does not hold the topic. It is none of `analyzed`, `unavailable`
// and `model-gave-up`, and the cases below are about the two halves of that: the line the prompt
// asks for is recognised, and it is not smuggled into notes a page would then be written from.
describe('a topic no repository holds', () => {
  it('reports not-in-code rather than notes, and names what it read', async () => {
    const analysis = new CliCodeAnalysis(
      textgen({ generateInWorkspace: async () => NOT_IN_REPOSITORY }),
      [CORE],
    )

    const outcome = await analysis.analyze(request)

    expect(outcome.kind).toBe('not-in-code')
    if (outcome.kind !== 'not-in-code') throw new Error('unreachable')
    // The estate the claim was made over. "The code does not hold this" is worth exactly the
    // repositories it was read in, so the sentence names them.
    expect(outcome.detail).toContain('sampleapp-core')
    expect(outcome.detail).not.toContain(NOT_IN_REPOSITORY)
  })

  it('says which estate it searched when no page recorded one', async () => {
    const analysis = new CliCodeAnalysis(
      textgen({ generateInWorkspace: async () => `**${NOT_IN_REPOSITORY}**` }),
      [CORE, PPA],
    )

    const outcome = await analysis.analyze({ topic: 'how billing works', codePaths: [] })

    expect(outcome.kind).toBe('not-in-code')
    if (outcome.kind !== 'not-in-code') throw new Error('unreachable')
    expect(outcome.detail).toContain('sampleapp-core, sampleapp-ppa')
    expect(outcome.detail).toContain('every repository this deployment reads')
  })

  it('keeps the reading of the repository that does hold the topic', async () => {
    const analysis = new CliCodeAnalysis(
      textgen({
        generateInWorkspace: async (_system: string, _user: string, dir: string) =>
          dir === CORE ? NOT_IN_REPOSITORY : 'BillingJob.run() closes the period.',
      }),
      [CORE, PPA],
    )

    const outcome = await analysis.analyze({ topic: 'how billing works', codePaths: [] })

    // One repository saying no is not the estate saying no, and the notes carry only the one that
    // answered: a page written from this must not open with a repository that reported nothing.
    expect(outcome.kind).toBe('analyzed')
    if (outcome.kind !== 'analyzed') throw new Error('unreachable')
    expect(outcome.notes).toContain('BillingJob')
    expect(outcome.notes).not.toContain('sampleapp-core')
  })

  it('stays a model that gave up when one repository says nothing at all', async () => {
    const analysis = new CliCodeAnalysis(
      textgen({
        generateInWorkspace: async (_system: string, _user: string, dir: string) =>
          dir === CORE ? NOT_IN_REPOSITORY : '   ',
      }),
      [CORE, PPA],
    )

    // A blank answer is a repository nobody read, so the estate was not searched and reporting it
    // as searched would be a claim about it. `EMPTY_ANALYSIS_DETAIL` says exactly that, and the
    // kind says whose problem it is: one repository answered the line and the other said nothing,
    // which is the model not delivering rather than this deployment being unable to read code.
    await expect(analysis.analyze({ topic: 'how billing works', codePaths: [] })).resolves.toEqual({
      kind: 'model-gave-up',
      detail: EMPTY_ANALYSIS_DETAIL,
    })
  })

  it('asks the model for the line it later reads', () => {
    expect(CODE_ANALYSIS_SYSTEM).toContain(NOT_IN_REPOSITORY)
  })
})

// The name the analysis was asked about and no configured root answers to. `repositoriesOf` puts it
// in `unresolved` and reads something else, which is the honest fallback; the defect was that the
// fallback was silent, so the notes came back headed with a repository nobody named and the author
// was told beside them to write about the named one only.
describe('a repository this deployment does not hold', () => {
  const askedForPpa: CodeAnalysisRequest = {
    topic: 'how a subscription is cancelled',
    codePaths: [{ repo: 'sampleapp-ppa', glob: '' }],
  }

  it('says in the notes which name was not read, and what was read instead', async () => {
    const analysis = new CliCodeAnalysis(
      textgen({ generateInWorkspace: async () => 'CancelService.cancel() writes the end date.' }),
      [CORE],
    )

    const outcome = await analysis.analyze(askedForPpa)

    expect(outcome.kind).toBe('analyzed')
    if (outcome.kind !== 'analyzed') throw new Error('unreachable')
    expect(outcome.notes).toContain('sampleapp-ppa')
    expect(outcome.notes).toContain('What was read instead: sampleapp-core')
    // In FRONT of the readings and not headed like one: the prompt that renders these notes reads
    // every `###` heading as the name of a repository this deployment holds, which is the one
    // thing `sampleapp-ppa` is not here.
    expect(outcome.notes.indexOf('sampleapp-ppa')).toBeLessThan(outcome.notes.indexOf('###'))
    expect(outcome.notes).not.toContain('### sampleapp-ppa')
  })

  it('says it in the not-in-code sentence too, instead of inviting the name it was given', async () => {
    const analysis = new CliCodeAnalysis(
      textgen({ generateInWorkspace: async () => NOT_IN_REPOSITORY }),
      [CORE],
    )

    const outcome = await analysis.analyze(askedForPpa)

    expect(outcome.kind).toBe('not-in-code')
    if (outcome.kind !== 'not-in-code') throw new Error('unreachable')
    expect(outcome.detail).toContain('sampleapp-ppa')
    // The fallback's own invitation is withdrawn: the person DID name the repository, so asking
    // them to name it would send them round the same loop.
    expect(outcome.detail).not.toContain('Naming the repository would let me look again')
  })

  it('stays quiet about it where every name resolved', async () => {
    const analysis = new CliCodeAnalysis(
      textgen({ generateInWorkspace: async () => 'CancelService.cancel() writes the end date.' }),
      [CORE],
    )

    const outcome = await analysis.analyze(request)

    expect(outcome.kind).toBe('analyzed')
    if (outcome.kind !== 'analyzed') throw new Error('unreachable')
    expect(outcome.notes).not.toContain('did not read')
    expect(outcome.notes.startsWith('### sampleapp-core')).toBe(true)
  })
})

describe('saysNotInRepository', () => {
  it.each([NOT_IN_REPOSITORY, `  ${NOT_IN_REPOSITORY}  `, `**${NOT_IN_REPOSITORY}**`])(
    'reads %s as the absence it is',
    (answer) => {
      expect(saysNotInRepository(answer)).toBe(true)
    },
  )

  it.each([
    `I did not answer ${NOT_IN_REPOSITORY}, because the topic is in CancelService.`,
    'The repository does not hold this topic.',
    '',
    'CancelService.cancel() writes the end date.',
  ])('reads %s as a reading and not as the line', (answer) => {
    expect(saysNotInRepository(answer)).toBe(false)
  })
})

// The wall clock budget this lane asks for, which is not the one the streamer defaults to. The
// default belongs to the answer lane (90s, spec §6's "Agentic 20-90 s"), and reading a repository
// is a different job: measured against this repository the CLI streams within a second and then
// works for minutes, so the default reports a stall for a run that was making progress.
describe('the analysis budget', () => {
  it('asks with its own budget rather than the streamer default', async () => {
    const budgets: (number | undefined)[] = []
    const analysis = new CliCodeAnalysis(
      textgen({
        generateInWorkspace: async (
          _system: string,
          _user: string,
          _dir: string,
          call?: { budget?: { totalMs: number; idleMs?: number } },
        ) => {
          budgets.push(call?.budget?.totalMs)
          return 'what the code does'
        },
      }),
      [CORE],
      450_000,
    )

    await analysis.analyze(request)

    expect(budgets).toEqual([450_000])
  })

  it('falls back to a default long enough to read a repository', async () => {
    const budgets: (number | undefined)[] = []
    const analysis = new CliCodeAnalysis(
      textgen({
        generateInWorkspace: async (
          _system: string,
          _user: string,
          _dir: string,
          call?: { budget?: { totalMs: number; idleMs?: number } },
        ) => {
          budgets.push(call?.budget?.totalMs)
          return 'what the code does'
        },
      }),
      [CORE],
    )

    await analysis.analyze(request)

    expect(budgets).toEqual([DEFAULT_ANALYSIS_TIMEOUT_MS])
    // Stated as a relation and not as a repeated literal: what matters is that this lane is not
    // bounded by the budget of a person waiting for a chat answer.
    expect(DEFAULT_ANALYSIS_TIMEOUT_MS).toBeGreaterThan(DEFAULT_CLAUDE_CLI_TIMEOUTS.totalMs)
  })
})

describe('analysisTimeoutMsOf', () => {
  it('takes a positive number of milliseconds', () => {
    expect(analysisTimeoutMsOf('300000')).toBe(300_000)
  })

  it.each([undefined, '', 'soon', '0', '-1', 'NaN'])('falls back on %s', (raw) => {
    expect(analysisTimeoutMsOf(raw)).toBe(DEFAULT_ANALYSIS_TIMEOUT_MS)
  })
})
