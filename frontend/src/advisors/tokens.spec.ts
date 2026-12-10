import { describe, expect, it } from 'vitest'
import { tokenParts } from './tokens'

describe('tokenParts', () => {
  it('splits tokens out of the text, keeping the raw token', () => {
    expect(tokenParts('Ask ⟦PERSON_3⟧ at ⟦ADDR_2 plz=40477 Düsseldorf⟧.')).toEqual([
      { text: 'Ask ' },
      { token: '⟦PERSON_3⟧', kind: 'person', n: '3' },
      { text: ' at ' },
      { token: '⟦ADDR_2 plz=40477 Düsseldorf⟧', kind: 'addr', n: '2' },
      { text: '.' },
    ])
  })

  it('leaves text without a token, and the subject-only form, as it is', () => {
    expect(tokenParts('plain')).toEqual([{ text: 'plain' }])
    expect(tokenParts('⟦person from HD-117⟧')).toEqual([{ text: '⟦person from HD-117⟧' }])
    expect(tokenParts('')).toEqual([])
  })
})
