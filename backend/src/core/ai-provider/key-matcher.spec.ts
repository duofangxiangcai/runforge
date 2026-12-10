import { buildKeyMatcher } from './key-matcher'

describe('buildKeyMatcher', () => {
  const key = 'sk-or-v1-0123456789abcdef'
  const match = buildKeyMatcher([
    { providerId: 'openrouter', value: key },
    { providerId: 'short', value: 'abcd1234' },
  ])

  it('names the provider whose key occurs verbatim', () => {
    expect(match(`env: OPENAI_API_KEY=${key}\n`)).toBe('openrouter')
  })

  it('names the provider whose key occurs base64-encoded', () => {
    const b64 = Buffer.from(key).toString('base64')
    expect(match(`{"data":{"key":"${b64}"}}`)).toBe('openrouter')
  })

  it('never matches a credential shorter than 12 characters', () => {
    expect(match('abcd1234 and ' + Buffer.from('abcd1234').toString('base64'))).toBeNull()
  })

  it('returns null for unrelated text and never the key itself', () => {
    expect(match('nothing here')).toBeNull()
    expect(match(key)).not.toContain(key)
  })
})
