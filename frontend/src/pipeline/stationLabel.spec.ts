import { describe, expect, it } from 'vitest'
import { messages, supportedLocales } from '@/i18n'
import { translate } from '@/test/translate'
import { stationKindIcon, stationKindKey, stationLabel } from './stationLabel'

describe('stationLabel', () => {
  it('names a shipped station from the catalogue', () => {
    expect(stationLabel(translate, 'human_review')).toBe('Review')
  })

  it('shows a station of an admin-made line as its id', () => {
    expect(stationLabel(translate, 'legal_check')).toBe('legal_check')
  })

  it('has a name for every shipped station in every locale', () => {
    const ids = [
      'intake',
      'spec',
      'planning',
      'implementing',
      'qa',
      'human_review',
      'release',
      'release_gate',
      'documentation',
      'answering',
      'done',
      'cancelled',
      'blocked',
      'suspended',
    ]
    for (const locale of supportedLocales) {
      const names = (messages[locale] as { stations: { name: Record<string, string> } }).stations
        .name
      for (const id of ids) expect(names[id], `${locale}.${id}`).toMatch(/\S/)
    }
  })
})

describe('stationKindIcon', () => {
  it.each([
    ['human-gate', 'user'],
    ['agent-run', 'robot'],
    ['automatic-check', 'clipboard-check'],
    ['approval', 'user-check'],
  ] as const)('draws %s as %s', (kind, icon) => {
    expect(stationKindIcon(kind)).toBe(icon)
  })

  it('has no icon for an unknown kind', () => {
    expect(stationKindIcon(null)).toBeNull()
  })
})

describe('stationKindKey', () => {
  it('keys a known kind and the unknown one', () => {
    expect(stationKindKey('agent-run')).toBe('stations.kind.agent-run')
    expect(stationKindKey(null)).toBe('stations.kind.unknown')
  })
})
