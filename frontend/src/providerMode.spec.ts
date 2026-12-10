import { describe, expect, it, vi } from 'vitest'
import { resolveProviderMode } from './providerMode'

describe('resolveProviderMode', () => {
  it('defaults to real (unset / unknown / "real")', () => {
    expect(resolveProviderMode(undefined)).toBe('real')
    expect(resolveProviderMode('real')).toBe('real')
    expect(resolveProviderMode('whatever')).toBe('real')
  })
  it('returns mock only for the explicit "mock" escape hatch', () => {
    expect(resolveProviderMode('mock')).toBe('mock')
  })
  it('warns about a value it does not know instead of switching silently', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(resolveProviderMode('Mock')).toBe('real')
    expect(warn).toHaveBeenCalledTimes(1)
    resolveProviderMode('real')
    resolveProviderMode(undefined)
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })
})
