import { IllegalRunTransitionError, assertTransition, canTransition, isTerminal } from './run-state'
import type { RunStatus } from './agent-shape'

describe('run state machine', () => {
  it('allows the legal lifecycle steps only', () => {
    expect(canTransition('queued', 'running')).toBe(true)
    expect(canTransition('running', 'done')).toBe(true)
    expect(canTransition('running', 'error')).toBe(true)
    expect(canTransition('running', 'escalated')).toBe(true)
  })

  it('refuses skips and backward moves', () => {
    expect(canTransition('queued', 'done')).toBe(false)
    expect(canTransition('done', 'running')).toBe(false)
    expect(canTransition('escalated', 'done')).toBe(false)
  })

  it('marks the three settled states terminal', () => {
    expect(isTerminal('done')).toBe(true)
    expect(isTerminal('error')).toBe(true)
    expect(isTerminal('escalated')).toBe(true)
    expect(isTerminal('queued')).toBe(false)
    expect(isTerminal('running')).toBe(false)
  })

  it('assertTransition throws on an illegal move', () => {
    expect(() => assertTransition('done', 'running')).toThrow(/Illegal run transition/)
  })
})

describe('run state machine — an unrecognised (persisted) status', () => {
  const stale = 'archived' as RunStatus

  it('answers false instead of throwing', () => {
    expect(canTransition(stale, 'running')).toBe(false)
    expect(canTransition('constructor' as RunStatus, 'running')).toBe(false)
    expect(isTerminal(stale)).toBe(false)
  })

  it('is refused by assertTransition with the dedicated error type', () => {
    expect(() => assertTransition(stale, 'running')).toThrow(IllegalRunTransitionError)
    expect(() => assertTransition('done', 'running')).toThrow(IllegalRunTransitionError)
  })
})
