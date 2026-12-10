import { describe, expect, it } from 'vitest'
import en from '@/i18n/locales/runActions'
import { HUMAN_ACTION_NAMES, type RefusalKind } from './contract'
import { runActionGroups } from './runActionGroups'

const names = (g: ReturnType<typeof runActionGroups>) =>
  Object.fromEntries(g.map((x) => [x.name, x.actions]))
const base = { state: 'active', visitStage: 'working', holdId: null, holdReason: null } as const

describe('runActionGroups (mirror of admit check 3)', () => {
  it('an active working run offers interventions and the sweep, no releasers', () => {
    const g = names(runActionGroups(base))
    expect(g.decision).toBeUndefined()
    expect(g.intervention).toEqual([
      'advance',
      'stop',
      'kill',
      'repin',
      'sendback',
      'interrupt.reviseUpstream',
      'comment',
    ])
    expect(g.operator).toEqual(['operator.sweepNow'])
  })

  it('a decision hold offers its releasers, and sendback/comment only once', () => {
    const g = names(
      runActionGroups({ ...base, state: 'held', holdId: 'h', holdReason: 'decision' }),
    )
    expect(g.decision).toEqual(['accept', 'sendback', 'rejudge', 'resume', 'comment'])
    expect(g.intervention).toEqual(['advance', 'stop', 'kill', 'repin', 'interrupt.reviseUpstream'])
  })

  it('while the Visit is acting only kill and sendback show', () => {
    const g = names(
      runActionGroups({
        ...base,
        state: 'held',
        holdId: 'h',
        holdReason: 'failure',
        visitStage: 'acting',
      }),
    )
    expect(g.decision).toEqual(['sendback'])
    expect(g.intervention).toEqual(['kill'])
    expect(g.operator).toBeUndefined()
  })

  it('a cancelled run can only start afresh; a done run offers nothing', () => {
    expect(names(runActionGroups({ ...base, state: 'cancelled' }))).toEqual({
      operator: ['startFresh'],
    })
    expect(runActionGroups({ ...base, state: 'done' })).toEqual([])
  })
})

describe('runActions locale', () => {
  const kinds: RefusalKind[] = [
    'staleEntryKey',
    'reasonMissing',
    'accountRole',
    'notASigner',
    'signerIsExecutor',
    'signerIsBot',
    'answerRequired',
    'answerNotAllowed',
    'actionNotAllowedHere',
    'admitRule',
    'externalEvidenceStale',
    'externalEvidenceUnreadable',
    'boundToChanged',
    'gateClosed',
    'findingUnknown',
    'repinConflict',
    'planConflict',
    'workflowNotRegistered',
    'startFreshNotCancelled',
    'casLost',
    'memberRefused',
    'versionConflict',
    'effectRefused',
    'deferredByHold',
  ]
  const at = (tree: unknown, path: string) =>
    path.split('.').reduce<unknown>((n, k) => (n as Record<string, unknown> | undefined)?.[k], tree)

  it.each(['en', 'de', 'zh'] as const)('%s names every action and every RefusalKind', (loc) => {
    const root = at(en[loc], 'runActions')
    for (const a of HUMAN_ACTION_NAMES) expect(typeof at(root, `action.${a}`), a).toBe('string')
    for (const k of kinds) expect(typeof at(root, `refusal.${k}`), k).toBe('string')
  })
})
