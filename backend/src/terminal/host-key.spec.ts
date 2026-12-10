import { verifyHostKey } from './host-key'

describe('verifyHostKey', () => {
  it('ok when a known key matches (either policy)', () => {
    expect(verifyHostKey('strict', 'k1', 'k1')).toEqual({ decision: 'ok' })
    expect(verifyHostKey('tofu', 'k1', 'k1')).toEqual({ decision: 'ok' })
  })

  it('mismatch (MITM) when a known key changes — refuse', () => {
    const v = verifyHostKey('strict', 'k1', 'k2')
    expect(v.decision).toBe('mismatch')
    expect(verifyHostKey('tofu', 'k1', 'k2').decision).toBe('mismatch')
  })

  it('trusts an unknown host on first use under tofu', () => {
    expect(verifyHostKey('tofu', undefined, 'k1')).toEqual({ decision: 'trusted' })
  })

  it('refuses an unknown host under strict', () => {
    const v = verifyHostKey('strict', undefined, 'k1')
    expect(v.decision).toBe('mismatch')
    if (v.decision === 'mismatch') {
      expect(v.reason).toMatch(/unknown host/)
    }
  })
})
