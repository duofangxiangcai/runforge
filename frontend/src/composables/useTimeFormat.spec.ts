import { setActivePinia, createPinia } from 'pinia'
import { beforeEach, describe, it, expect, vi } from 'vitest'

const localeRef = { value: 'en' }
vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({
    get locale() {
      return localeRef.value
    },
  }),
}))

import { useTimeFormat } from './useTimeFormat'
import { useSettingsStore } from '@/stores/settings'

describe('useTimeFormat', () => {
  beforeEach(() => {
    localStorage.clear()
    localeRef.value = 'en'
    setActivePinia(createPinia())
  })

  it('falls back to the locale default zone (en → Berlin)', () => {
    const tf = useTimeFormat()
    expect(tf.timezone.value).toBe('Europe/Berlin')
  })

  it('zh locale defaults to Shanghai/CN', () => {
    localeRef.value = 'zh'
    const tf = useTimeFormat()
    expect(tf.timezone.value).toBe('Asia/Shanghai')
  })

  it('an explicit choice overrides the locale default', () => {
    useSettingsStore().setTimezone('Asia/Shanghai')
    const tf = useTimeFormat()
    expect(tf.timezone.value).toBe('Asia/Shanghai')
  })

  it('formats a UTC instant in the effective zone', () => {
    const tf = useTimeFormat() // en → Berlin
    expect(tf.time('2026-06-22T09:00:00Z')).toContain('11')
  })

  it('timezone computed updates when explicit timezone changes after creation', () => {
    const store = useSettingsStore()
    const tf = useTimeFormat()
    expect(tf.timezone.value).toBe('Europe/Berlin')
    store.setTimezone('Asia/Shanghai')
    expect(tf.timezone.value).toBe('Asia/Shanghai')
  })
})
