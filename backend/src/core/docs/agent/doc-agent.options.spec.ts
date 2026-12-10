import { DEFAULT_CLAUDE_CLI_TIMEOUTS } from '../../kb/answer/claude-cli-streamer'
import { DEFAULT_RUN_TTL_MS } from './draft-lifecycle'
import {
  DEFAULT_MODEL_TIMEOUT_MS,
  modelTimeoutMsOf,
  parseProjectWikis,
  runTtlMsOf,
  targetWikiOf,
  UnknownProjectWikiError,
} from './doc-agent.options'

describe('runTtlMsOf', () => {
  it('reads a positive number of milliseconds', () => {
    expect(runTtlMsOf('60000')).toBe(60_000)
  })

  it('falls back on anything that is not one', () => {
    // A zero read literally would end every run the instant it opened, and a blank, a negative or
    // prose that is a lifetime are all the same mistake: the variable was not set to a duration.
    for (const raw of [undefined, '', '   ', '0', '-1', 'a day', 'NaN']) {
      expect(runTtlMsOf(raw)).toBe(DEFAULT_RUN_TTL_MS)
    }
  })
})

describe('modelTimeoutMsOf', () => {
  it('takes a positive number of milliseconds', () => {
    expect(modelTimeoutMsOf('120000')).toBe(120_000)
  })

  it.each([undefined, '', 'soon', '0', '-1'])('falls back on %s', (raw) => {
    expect(modelTimeoutMsOf(raw)).toBe(DEFAULT_MODEL_TIMEOUT_MS)
  })

  // The relation rather than the literal: what matters is that the agent is not bounded by the
  // budget of a person waiting for a chat answer, which is where the streamer's default comes from.
  it('is longer than the streamer default it replaces', () => {
    expect(DEFAULT_MODEL_TIMEOUT_MS).toBeGreaterThan(DEFAULT_CLAUDE_CLI_TIMEOUTS.totalMs)
  })
})

describe('parseProjectWikis', () => {
  it('reads project=wiki entries', () => {
    expect(parseProjectWikis(' alpha = alpha-wiki, beta=beta-wiki ')).toEqual({
      alpha: 'alpha-wiki',
      beta: 'beta-wiki',
    })
    expect(parseProjectWikis(undefined)).toEqual({})
  })

  it.each(['alpha', 'alpha=', '=wiki', 'a=x,a=y'])('refuses %s', (raw) => {
    expect(() => parseProjectWikis(raw)).toThrow(/KB_PROJECT_WIKIS/)
  })
})

describe('targetWikiOf', () => {
  const options = { wiki: 'general', projectWikis: { alpha: 'alpha-wiki' } }

  it('keeps an unnamed request in the general wiki', () => {
    expect(targetWikiOf(options, undefined)).toBe('general')
  })

  it('sends a named project to its own wiki for L2, L3 and L5', () => {
    for (const layer of ['L2', 'L3', 'L5'] as const) {
      expect(targetWikiOf(options, 'alpha', layer)).toBe('alpha-wiki')
    }
  })

  it('keeps L1 in the general wiki whatever project is named', () => {
    expect(targetWikiOf(options, 'alpha', 'L1')).toBe('general')
  })

  it('refuses a project with no declared wiki instead of writing it globally', () => {
    expect(() => targetWikiOf(options, 'gamma')).toThrow(UnknownProjectWikiError)
    expect(() => targetWikiOf({ wiki: 'general' }, 'alpha')).toThrow(UnknownProjectWikiError)
  })
})
