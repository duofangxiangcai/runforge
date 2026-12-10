import {
  AI_CONTRIBUTION_TRAILER_PATTERN,
  AI_CONTRIBUTION_VALUES,
  aiContributionTrailerIn,
  aiContributionTrailerValue,
  commitTrailerLines,
  gitlabCommitMessageRegex,
  lastParagraphLines,
  matchesAiContributionTrailer,
  PROTECTED_BRANCH_REFUSED_VALUE,
  protectedBranchRefusalPattern,
} from './ai-contribution-rule'

const withTrailer = (value: string) =>
  `feat(kb): add gitlab webhook receiver\n\nWires the push hook into the refresh queue.\n\nAI-Contribution: ${value}`

describe('matchesAiContributionTrailer', () => {
  it('accepts each allowed contribution value as a real trailer line', () => {
    expect(matchesAiContributionTrailer(withTrailer('human'))).toBe(true)
    expect(matchesAiContributionTrailer(withTrailer('ai-reviewed'))).toBe(true)
    expect(matchesAiContributionTrailer(withTrailer('ai-auto'))).toBe(true)
  })

  it('rejects a commit message with no trailer at all', () => {
    expect(matchesAiContributionTrailer('fix: tidy up\n\nNo trailer here.')).toBe(false)
  })

  it('rejects an unknown contribution value', () => {
    expect(matchesAiContributionTrailer(withTrailer('maybe'))).toBe(false)
  })

  it('requires the trailer at the start of a line, not mid-sentence', () => {
    expect(matchesAiContributionTrailer('docs: mention AI-Contribution: human in prose')).toBe(
      false,
    )
  })

  it('tolerates spaces or tabs after the colon', () => {
    expect(matchesAiContributionTrailer('chore: x\n\nAI-Contribution:\thuman')).toBe(true)
    expect(matchesAiContributionTrailer('chore: x\n\nAI-Contribution:   ai-auto')).toBe(true)
  })
})

describe('aiContributionTrailerValue', () => {
  it('returns the marker for each allowed value', () => {
    expect(aiContributionTrailerValue(withTrailer('human'))).toBe('human')
    expect(aiContributionTrailerValue(withTrailer('ai-reviewed'))).toBe('ai-reviewed')
    expect(aiContributionTrailerValue(withTrailer('ai-auto'))).toBe('ai-auto')
  })

  it('returns undefined when there is no valid trailer (no line, unknown value, mid-sentence)', () => {
    expect(aiContributionTrailerValue('fix: tidy up\n\nNo trailer here.')).toBeUndefined()
    expect(aiContributionTrailerValue(withTrailer('maybe'))).toBeUndefined()
    expect(aiContributionTrailerValue('docs: AI-Contribution: human in prose')).toBeUndefined()
  })

  it('agrees with the boolean check on every input (single source of truth)', () => {
    for (const msg of [withTrailer('ai-auto'), withTrailer('maybe'), 'no trailer']) {
      expect(aiContributionTrailerValue(msg) !== undefined).toBe(matchesAiContributionTrailer(msg))
    }
  })
})

describe('AI_CONTRIBUTION_VALUES', () => {
  // harness-config.controller.ts stamps its commit trailer with `AI_CONTRIBUTION_VALUES[0]` rather
  // than a literal 'human'. Reordering this array would silently change the marker that channel
  // writes — which is the one thing making the "this endpoint refuses agents" refusal honest.
  it('keeps human first — the config write channel takes its trailer from index 0', () => {
    expect(AI_CONTRIBUTION_VALUES[0]).toBe('human')
  })
})

describe('gitlabCommitMessageRegex', () => {
  it('prefixes the multiline flag so GitLab RE2 anchors the trailer to a line start', () => {
    expect(gitlabCommitMessageRegex()).toBe(`(?m)${AI_CONTRIBUTION_TRAILER_PATTERN}`)
  })
})

// The hook, the CI jobs and the runbook mirror these strings literally; both are built from one line
// shape, and building them must not change a byte of what is mirrored.
describe('the mirrored pattern strings', () => {
  it('keeps the trailer pattern byte-identical to the mirrored literal', () => {
    expect(AI_CONTRIBUTION_TRAILER_PATTERN).toBe(
      '^AI-Contribution:[ \\t]*(human|ai-reviewed|ai-auto)\\b',
    )
  })

  it('keeps the refusal pattern byte-identical to the hook REFUSED_VALUE_RE', () => {
    expect(protectedBranchRefusalPattern()).toBe('^AI-Contribution:[ \\t]*ai-auto\\b')
  })

  it('gives the same answer on repeated calls (the compiled patterns keep no state)', () => {
    const msg = withTrailer('ai-reviewed')
    expect([1, 2, 3].map(() => aiContributionTrailerValue(msg))).toEqual([
      'ai-reviewed',
      'ai-reviewed',
      'ai-reviewed',
    ])
    expect(aiContributionTrailerIn(['AI-Contribution: human'])).toBe('human')
    expect(aiContributionTrailerIn(['AI-Contribution: human'])).toBe('human')
  })
})

describe('PROTECTED_BRANCH_REFUSED_VALUE', () => {
  it('is ai-auto — the one value a protected branch must not accept', () => {
    expect(PROTECTED_BRANCH_REFUSED_VALUE).toBe('ai-auto')
  })
})

describe('protectedBranchRefusalPattern', () => {
  it('matches the ai-auto trailer line', () => {
    expect(new RegExp(protectedBranchRefusalPattern(), 'm').test(withTrailer('ai-auto'))).toBe(true)
  })

  it('does not match the other two allowed values', () => {
    expect(new RegExp(protectedBranchRefusalPattern(), 'm').test(withTrailer('human'))).toBe(false)
    expect(new RegExp(protectedBranchRefusalPattern(), 'm').test(withTrailer('ai-reviewed'))).toBe(
      false,
    )
  })

  it('does not match a mid-sentence mention of ai-auto', () => {
    expect(
      new RegExp(protectedBranchRefusalPattern(), 'm').test(
        'docs: mention AI-Contribution: ai-auto in prose',
      ),
    ).toBe(false)
  })

  it('tolerates spaces or tabs after the colon, like the trailer pattern it is layered on', () => {
    expect(
      new RegExp(protectedBranchRefusalPattern(), 'm').test(
        'chore: x\n\nAI-Contribution:\tai-auto',
      ),
    ).toBe(true)
  })

  it('agrees with aiContributionTrailerValue: it matches exactly when the parsed value is ai-auto', () => {
    for (const value of AI_CONTRIBUTION_VALUES) {
      const msg = withTrailer(value)
      expect(new RegExp(protectedBranchRefusalPattern(), 'm').test(msg)).toBe(
        aiContributionTrailerValue(msg) === PROTECTED_BRANCH_REFUSED_VALUE,
      )
    }
  })
})

// The accepted decision (docs/superpowers/specs/2026-09-16-ai-contribution-trailer-readers.md) keeps
// the shared reader on first match anywhere; 189 develop commits carry their trailer outside the last
// paragraph and are correctly tagged under it. Only the signed-upgrade reads use the block helpers.
describe('aiContributionTrailerValue stays first match anywhere', () => {
  it('reads a trailer followed by a further paragraph', () => {
    const message =
      'fix: x\n\nAI-Contribution: ai-auto\n\nCo-Authored-By: Claude <noreply@anthropic.com>'
    expect(aiContributionTrailerValue(message)).toBe('ai-auto')
  })
})

describe('aiContributionTrailerIn(commitTrailerLines(...)), the signed-upgrade reading', () => {
  it.each([
    [
      'a trailer-shaped subject above the real block',
      'AI-Contribution: human\n\nAI-Contribution: ai-reviewed',
      'ai-reviewed',
    ],
    ['a one-paragraph message (git reads it as a subject)', 'AI-Contribution: human', undefined],
    [
      'a trailer-shaped line in the body',
      'fix: x\n\nAI-Contribution: human\n\nSee merge request !1',
      undefined,
    ],
    [
      'a U+2028 line separator in the subject',
      'fix: x\u2028AI-Contribution: human\n\nAI-Contribution: ai-auto',
      'ai-auto',
    ],
    [
      'a U+2029 paragraph separator in the block',
      'fix: x\n\nnote\u2029AI-Contribution: human',
      undefined,
    ],
    [
      'CRLF line endings and trailing blank lines',
      'fix: x\r\n\r\nAI-Contribution: human\r\n\r\n  \n',
      'human',
    ],
  ])('%s', (_case, message, expected) => {
    expect(aiContributionTrailerIn(commitTrailerLines(message))).toBe(expected)
  })
})

describe('lastParagraphLines', () => {
  it('reads a one-paragraph text, which a merge request description is', () => {
    expect(lastParagraphLines('AI-Contribution: ai-reviewed\nReviewed-By: Alice')).toEqual([
      'AI-Contribution: ai-reviewed',
      'Reviewed-By: Alice',
    ])
  })

  it('reads the last paragraph of a longer one', () => {
    expect(lastParagraphLines('Reviewed-By: Mallory\n\nAI-Contribution: ai-reviewed\n')).toEqual([
      'AI-Contribution: ai-reviewed',
    ])
  })
})
