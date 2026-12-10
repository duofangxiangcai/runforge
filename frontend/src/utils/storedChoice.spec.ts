import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readStoredChoice, writeStoredChoice } from './storedChoice'

const CHOICES = ['light', 'dark'] as const

describe('storedChoice', () => {
  beforeEach(() => localStorage.clear())
  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  it('reads a stored value that is one of the choices', () => {
    localStorage.setItem('k', 'dark')
    expect(readStoredChoice('k', CHOICES)).toBe('dark')
  })

  it('reads nothing for a missing or unknown value', () => {
    expect(readStoredChoice('k', CHOICES)).toBeNull()
    localStorage.setItem('k', 'sepia')
    expect(readStoredChoice('k', CHOICES)).toBeNull()
  })

  it('writes a value', () => {
    writeStoredChoice('k', 'light')
    expect(localStorage.getItem('k')).toBe('light')
  })

  it('reads nothing and warns when storage refuses', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied')
    })
    expect(readStoredChoice('k', CHOICES)).toBeNull()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('k'), expect.any(Error))
  })

  it('keeps going and warns when storage refuses a write', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied')
    })
    expect(() => writeStoredChoice('k', 'dark')).not.toThrow()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('k'), expect.any(Error))
  })
})
