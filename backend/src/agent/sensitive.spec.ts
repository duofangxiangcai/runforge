import { classifySensitive } from './sensitive'

describe('classifySensitive (only code can be sensitive)', () => {
  it('never flags a non-code result, whatever its content', () => {
    expect(classifySensitive({ kind: 'diagram', content: 'auth payment schema pii' })).toEqual({
      sensitive: false,
      areas: [],
    })
    expect(classifySensitive({ kind: 'text', content: 'password token' }).sensitive).toBe(false)
  })

  it('flags a code result that touches a sensitive area (content scan)', () => {
    const v = classifySensitive({ kind: 'code', content: 'ALTER TABLE invoice ADD COLUMN iban' })
    expect(v.sensitive).toBe(true)
    expect(v.areas).toEqual(expect.arrayContaining(['schema', 'payment']))
  })

  it('honours a self-declared area even when the content is bland', () => {
    const v = classifySensitive({ kind: 'code', areas: ['auth'], content: 'noop' })
    expect(v).toEqual({ sensitive: true, areas: ['auth'] })
  })

  it('passes an ordinary code change', () => {
    expect(classifySensitive({ kind: 'code', content: 'fix typo in readme' })).toEqual({
      sensitive: false,
      areas: [],
    })
  })
})
