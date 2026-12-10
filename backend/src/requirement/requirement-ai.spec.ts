import {
  CATEGORIES,
  extractJsonBlock,
  interrogateSystemPrompt,
  nextPhase,
  parseDecomposeOutput,
  parseInterrogateOutput,
  renderSessionForPrompt,
  withWorkspace,
  WORKSPACE_PREAMBLE,
} from './requirement-ai'

describe('CATEGORIES', () => {
  it('has the 10 taxonomy categories', () => {
    expect(CATEGORIES).toHaveLength(10)
    expect(CATEGORIES[0].id).toBe(1)
    expect(CATEGORIES[8].id).toBe(9)
  })
})

describe('interrogateSystemPrompt', () => {
  it('goal-gate mode restricts to categories 1 and 9', () => {
    const p = interrogateSystemPrompt(true)
    expect(p).toMatch(/ONLY .*categor(y|ies) 1 and 9/i)
  })
  it('normal mode does not restrict', () => {
    expect(interrogateSystemPrompt(false)).not.toMatch(/ONLY .*categor/i)
  })
})

describe('extractJsonBlock', () => {
  it('extracts a JSON object even with prose around it', () => {
    expect(extractJsonBlock('sure:\n{"a":1}\nthanks')).toEqual({ a: 1 })
  })
  it('returns null when there is no JSON', () => {
    expect(extractJsonBlock('no json here')).toBeNull()
  })
  it('ignores unbalanced-looking braces inside string values', () => {
    const raw =
      'here you go:\n{"refinedRequirement":"use a } brace here","stories":[]}\nhope that helps'
    expect(extractJsonBlock(raw)).toEqual({ refinedRequirement: 'use a } brace here', stories: [] })
  })
})

describe('parseInterrogateOutput', () => {
  it('parses coverage + questions', () => {
    const raw = JSON.stringify({
      coverage: { '1': 'partial', '9': 'missing' },
      questions: [
        {
          category: 1,
          text: 'What outcome do you want?',
          options: [{ key: 'A', description: 'faster onboarding' }],
          recommended: 'A',
          rationale: 'most common goal',
        },
      ],
    })
    const out = parseInterrogateOutput(raw)
    expect(out.coverage['1']).toBe('partial')
    expect(out.questions[0].category).toBe(1)
    expect(out.questions[0].options[0].key).toBe('A')
  })
  it('fails open to empty coverage + no questions on garbage', () => {
    expect(parseInterrogateOutput('not json')).toEqual({ coverage: {}, questions: [] })
  })
})

describe('parseDecomposeOutput', () => {
  it('parses a full decompose result', () => {
    const raw = JSON.stringify({
      refinedRequirement: 'clear req',
      stories: [
        {
          priority: 'P1',
          title: 't',
          asA: 'user',
          iWant: 'x',
          soThat: 'y',
          whyPriority: 'core',
          invest: { independent: true, testable: true, small: true, notes: '' },
          ears: [{ id: 'FR-001', pattern: 'event-driven', text: 'When x, the system shall y.' }],
          acceptance: [{ scenario: 's', given: 'g', when: 'w', then: 't' }],
        },
      ],
      keyEntities: [{ name: 'E', note: 'n' }],
      successCriteria: [{ id: 'SC-001', text: 'measurable' }],
      assumptions: ['a'],
      edgeCases: ['e'],
      needsClarification: [],
    })
    const out = parseDecomposeOutput(raw)
    expect(out.refinedRequirement).toBe('clear req')
    expect(out.stories[0].ears[0].id).toBe('FR-001')
    expect(out.successCriteria[0].id).toBe('SC-001')
  })
  it('fails open to an empty-but-valid shape on garbage', () => {
    const out = parseDecomposeOutput('garbage')
    expect(out.refinedRequirement).toBe('')
    expect(out.stories).toEqual([])
    expect(out.needsClarification).toEqual([])
  })
  it('parses correctly when a string value contains an unbalanced-looking brace', () => {
    const raw =
      'sure, here it is:\n{"refinedRequirement":"use a } brace here","stories":[]}\nlet me know'
    const out = parseDecomposeOutput(raw)
    expect(out.refinedRequirement).toBe('use a } brace here')
  })
})

describe('nextPhase', () => {
  it('stays in goal_gate until both 1 and 9 are clear', () => {
    expect(nextPhase('goal_gate', { '1': 'clear', '9': 'partial' })).toBe('goal_gate')
  })
  it('advances goal_gate → clarifying when 1 and 9 are clear', () => {
    expect(nextPhase('goal_gate', { '1': 'clear', '9': 'clear' })).toBe('clarifying')
  })
  it('never downgrades an already-clarifying session', () => {
    expect(nextPhase('clarifying', { '1': 'missing' })).toBe('clarifying')
  })
})

describe('renderSessionForPrompt', () => {
  it('renders original text and each round Q/A', () => {
    const text = renderSessionForPrompt('my idea', [
      {
        index: 0,
        questions: [{ category: 1, text: 'goal?', options: [], recommended: '', rationale: '' }],
        answers: [{ questionIndex: 0, answer: 'faster onboarding' }],
        askedAt: '2026-07-23T00:00:00.000Z',
        answeredAt: '2026-07-23T00:01:00.000Z',
      },
    ])
    expect(text).toMatch(/ORIGINAL IDEA:\nmy idea/)
    expect(text).toMatch(/Q: goal\?/)
    expect(text).toMatch(/A: faster onboarding/)
  })

  it('expands a picked option key to its description', () => {
    const text = renderSessionForPrompt('my idea', [
      {
        index: 0,
        questions: [
          {
            category: 1,
            text: 'What outcome?',
            options: [{ key: 'A', description: 'faster onboarding' }],
            recommended: 'A',
            rationale: '',
          },
        ],
        answers: [{ questionIndex: 0, answer: 'A' }],
        askedAt: '2026-07-23T00:00:00.000Z',
        answeredAt: '2026-07-23T00:01:00.000Z',
      },
    ])
    expect(text).toMatch(/A: A\. faster onboarding/)
  })

  it('renders a free-text answer with no matching option key verbatim', () => {
    const text = renderSessionForPrompt('my idea', [
      {
        index: 0,
        questions: [
          {
            category: 1,
            text: 'What outcome?',
            options: [{ key: 'A', description: 'faster onboarding' }],
            recommended: 'A',
            rationale: '',
          },
        ],
        answers: [{ questionIndex: 0, answer: 'something custom entirely' }],
        askedAt: '2026-07-23T00:00:00.000Z',
        answeredAt: '2026-07-23T00:01:00.000Z',
      },
    ])
    expect(text).toMatch(/A: something custom entirely/)
  })
})

describe('withWorkspace', () => {
  it('returns the prompt untouched when there is no workspace', () => {
    expect(withWorkspace('SYS', false)).toBe('SYS')
  })

  it('prepends the workspace preamble when there is one', () => {
    const out = withWorkspace('SYS', true)
    expect(out).toContain(WORKSPACE_PREAMBLE)
    expect(out).toContain('SYS')
  })

  it('tells the model to read CONTEXT.md first', () => {
    expect(WORKSPACE_PREAMBLE).toContain('CONTEXT.md')
  })

  // A format it cannot open must be stated, not guessed at — this is the last line of defense for the docx/pptx gap.
  it('forbids guessing at a file it could not open', () => {
    expect(WORKSPACE_PREAMBLE.toLowerCase()).toContain('cannot open')
  })
})
