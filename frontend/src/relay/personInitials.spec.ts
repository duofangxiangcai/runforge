import { describe, expect, it } from 'vitest'
import { personInitials } from './personInitials'

describe('personInitials', () => {
  it('takes the first letters of the two name parts of an email', () => {
    expect(personInitials('alice.example@example.com')).toBe('AE')
  })

  it('takes the first and last word of a display name', () => {
    expect(personInitials('A. Example')).toBe('AE')
    expect(personInitials('Alice Maria Example')).toBe('AE')
  })

  it('takes two letters of a single word', () => {
    expect(personInitials('alice')).toBe('AL')
  })

  it('splits on any character that is not a letter or a digit, never on the host', () => {
    expect(personInitials('alice+test@example.com')).toBe('AT')
  })

  it('answers a question mark for nobody rather than an empty circle', () => {
    expect(personInitials('')).toBe('?')
    expect(personInitials('   ')).toBe('?')
  })
})
