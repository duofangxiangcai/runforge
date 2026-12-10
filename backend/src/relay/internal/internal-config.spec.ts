import {
  assertNoPrefixClash,
  internalId,
  internalSeq,
  internalTicketsEnabled,
  isInternalTicketId,
} from './internal-config'

describe('internal-config', () => {
  it('is on only for the exact value true', () => {
    expect(internalTicketsEnabled({ INTERNAL_TICKETS_ENABLED: 'true' })).toBe(true)
    expect(internalTicketsEnabled({ INTERNAL_TICKETS_ENABLED: '1' })).toBe(false)
    expect(internalTicketsEnabled({})).toBe(false)
  })

  it('recognises only AIWB-<positive integer> ids', () => {
    expect(isInternalTicketId('AIWB-3')).toBe(true)
    for (const bad of ['AIWB-0', 'AIWB-', 'aiwb-3', 'WB-3', 'AIWB-03', 'AIWB-3x']) {
      expect(isInternalTicketId(bad)).toBe(false)
    }
  })

  it('converts between seq and id', () => {
    expect(internalId(12)).toBe('AIWB-12')
    expect(internalId('7')).toBe('AIWB-7')
    expect(internalSeq('AIWB-12')).toBe('12')
  })

  it('fails startup when a Jira key clashes with the internal prefix', () => {
    expect(() => assertNoPrefixClash(['WB', 'AIWB'])).toThrow(/AIWB/)
    expect(() => assertNoPrefixClash(['WB'])).not.toThrow()
  })
})
