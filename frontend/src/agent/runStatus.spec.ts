import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '@/stores/auth'
import { anyActive, demoToken, isActive, statusTagType } from './runStatus'

describe('runStatus helpers', () => {
  it('treats only queued/running as active', () => {
    expect(isActive('queued')).toBe(true)
    expect(isActive('running')).toBe(true)
    expect(isActive('done')).toBe(false)
    expect(isActive('error')).toBe(false)
    expect(isActive('escalated')).toBe(false)
  })

  it('anyActive is true iff some run is still active', () => {
    expect(anyActive(['done', 'escalated'])).toBe(false)
    expect(anyActive(['done', 'running'])).toBe(true)
    expect(anyActive([])).toBe(false)
  })

  it('maps each status to a sensible UiTag type', () => {
    expect(statusTagType('done')).toBe('success')
    expect(statusTagType('error')).toBe('danger')
    expect(statusTagType('escalated')).toBe('warning')
    expect(statusTagType('queued')).toBe('info')
    expect(statusTagType('running')).toBe('')
  })
})

// The bearer is the session the backend issued at login, held in the auth store. Nothing about it
// may be derived from the user name: that is what made every user's bearer guessable.
describe('demoToken', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it("returns the signed-in session's token", () => {
    useAuthStore().setUser(
      { username: 'alice', name: 'A. Example', side: 'CN', role: 'CN Developer' },
      'tok-x',
    )
    expect(demoToken('alice')).toBe('tok-x')
  })

  it('never derives a token from the user name', () => {
    expect(demoToken('alice')).toBeNull()
    expect(demoToken('alice')).not.toBe('demo-alice')
  })

  it('is null when signed out', () => {
    expect(demoToken(undefined)).toBeNull()
  })
})
