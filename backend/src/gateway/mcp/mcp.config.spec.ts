import { Logger } from '@nestjs/common'
import {
  parseAgentSessions,
  parseEditorSessions,
  parseRerankBudgetPerAttempt,
  parseRerankHardMultiple,
} from './mcp.config'

describe('parseRerankBudgetPerAttempt', () => {
  it('defaults when unset or blank', () => {
    expect(parseRerankBudgetPerAttempt(undefined)).toBe(20)
    expect(parseRerankBudgetPerAttempt('')).toBe(20)
  })

  it('takes a whole non-negative number', () => {
    expect(parseRerankBudgetPerAttempt('40')).toBe(40)
  })

  // Zero is "no guard", which an operator may want deliberately; junk is not a request for
  // anything, and reading a typo as zero would silently remove the only ceiling on retrieval spend.
  it('keeps zero and falls back on junk', () => {
    expect(parseRerankBudgetPerAttempt('0')).toBe(0)
    expect(parseRerankBudgetPerAttempt('plenty')).toBe(20)
    expect(parseRerankBudgetPerAttempt('-1')).toBe(20)
    expect(parseRerankBudgetPerAttempt('1.5')).toBe(20)
  })
})

afterEach(() => jest.restoreAllMocks())

describe('parseRerankHardMultiple', () => {
  it('defaults to three and takes two or more', () => {
    expect(parseRerankHardMultiple(undefined)).toBe(3)
    expect(parseRerankHardMultiple('2')).toBe(2)
    expect(parseRerankHardMultiple('5')).toBe(5)
  })

  // At one, CallBudget tests the hard line before the soft one, so the first call past the soft line
  // is refused and `over-soft` is unreachable; below one is worse. Both are corrected to the
  // tightest multiple that still reports before it refuses, and the correction is logged.
  it('corrects 0 and 1 to two, out loud', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    expect(parseRerankHardMultiple('0')).toBe(2)
    expect(parseRerankHardMultiple('1')).toBe(2)
    expect(warn).toHaveBeenCalledTimes(2)
    expect(String(warn.mock.calls[1][0])).toContain('MCP_RERANK_HARD_MULTIPLE=1')
  })
})

describe('the two session pools', () => {
  it('default to 48 for agents and 16 for editors', () => {
    expect(parseAgentSessions(undefined)).toBe(48)
    expect(parseEditorSessions(undefined)).toBe(16)
  })

  // A pool of zero would admit no session at all, which is a dead endpoint rather than a disabled
  // limit — the opposite of what zero means for a budget, and worth its own case so the difference
  // is deliberate rather than inherited.
  it('refuse a pool of zero, out loud', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    expect(parseAgentSessions('0')).toBe(48)
    expect(parseEditorSessions('0')).toBe(16)
    expect(warn.mock.calls.map(([m]) => String(m))).toEqual([
      expect.stringContaining('MCP_AGENT_SESSIONS=0'),
      expect.stringContaining('MCP_EDITOR_SESSIONS=0'),
    ])
  })

  it('take a positive number', () => {
    expect(parseAgentSessions('8')).toBe(8)
    expect(parseEditorSessions('4')).toBe(4)
  })
})
