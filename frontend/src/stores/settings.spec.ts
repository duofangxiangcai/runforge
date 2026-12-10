import { setActivePinia, createPinia } from 'pinia'
import { beforeEach, afterEach, describe, it, expect } from 'vitest'
import { useSettingsStore } from './settings'
import type { TimeZone } from '@/utils/datetime'

describe('settings store', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
  })
  afterEach(() => localStorage.clear())

  it('explicitTimezone is null when nothing is stored', () => {
    expect(useSettingsStore().explicitTimezone).toBeNull()
  })

  it('hydrates a valid stored value', () => {
    localStorage.setItem('workbench.timezone', 'Asia/Shanghai')
    setActivePinia(createPinia())
    expect(useSettingsStore().explicitTimezone).toBe('Asia/Shanghai')
  })

  it('ignores an invalid stored value', () => {
    localStorage.setItem('workbench.timezone', 'Mars/Phobos')
    setActivePinia(createPinia())
    expect(useSettingsStore().explicitTimezone).toBeNull()
  })

  it('setTimezone updates state and persists', () => {
    const s = useSettingsStore()
    s.setTimezone('Europe/Berlin')
    expect(s.explicitTimezone).toBe('Europe/Berlin')
    expect(localStorage.getItem('workbench.timezone')).toBe('Europe/Berlin')
  })

  it('setTimezone ignores an invalid value', () => {
    const s = useSettingsStore()
    s.setTimezone('Mars/Phobos' as unknown as TimeZone)
    expect(s.explicitTimezone).toBeNull()
    expect(localStorage.getItem('workbench.timezone')).toBeNull()
  })
})
