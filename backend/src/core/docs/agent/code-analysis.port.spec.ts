import {
  CODE_ANALYSIS,
  NO_CODE_ANALYSIS_DETAIL,
  UnavailableCodeAnalysis,
  type CodeAnalysisRequest,
} from './code-analysis.port'

const request: CodeAnalysisRequest = {
  topic: 'how a subscription is cancelled',
  codePaths: [{ repo: 'sampleapp-core', glob: 'src/main/java/**' }],
}

describe('the code-analysis port', () => {
  it('names itself, so an unresolved provider reads as a missing binding', () => {
    expect(CODE_ANALYSIS.description).toBe('CODE_ANALYSIS')
  })

  it('reports unavailable by name rather than throwing', async () => {
    await expect(new UnavailableCodeAnalysis().analyze(request)).resolves.toEqual({
      kind: 'unavailable',
      detail: NO_CODE_ANALYSIS_DETAIL,
    })
  })

  it('never answers "analyzed", whatever it is asked', async () => {
    const outcomes = await Promise.all([
      new UnavailableCodeAnalysis().analyze(request),
      new UnavailableCodeAnalysis().analyze({ topic: '', codePaths: [] }),
    ])
    for (const outcome of outcomes) {
      expect(outcome.kind).toBe('unavailable')
    }
  })

  it('names the two things an operator has to provide', () => {
    expect(NO_CODE_ANALYSIS_DETAIL).toContain('CODE_SEARCH_ROOTS')
    expect(NO_CODE_ANALYSIS_DETAIL).toContain('claude')
  })
})
