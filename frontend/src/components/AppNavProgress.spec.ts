import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import AppNavProgress from './AppNavProgress.vue'

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('AppNavProgress', () => {
  it('stays hidden for a navigation that finishes before the delay (cached chunk)', async () => {
    const w = mount(AppNavProgress, { props: { active: false } })

    await w.setProps({ active: true })
    vi.advanceTimersByTime(100)
    await w.setProps({ active: false })
    vi.advanceTimersByTime(500)
    await w.vm.$nextTick()

    expect(w.find('.nav-progress').exists()).toBe(false)
  })

  it('appears once a navigation outlasts the delay', async () => {
    const w = mount(AppNavProgress, { props: { active: false } })

    await w.setProps({ active: true })
    vi.advanceTimersByTime(200)
    await w.vm.$nextTick()

    expect(w.find('.nav-progress').exists()).toBe(true)
  })

  it('hides again when the navigation settles', async () => {
    const w = mount(AppNavProgress, { props: { active: true } })
    vi.advanceTimersByTime(200)
    await w.vm.$nextTick()
    expect(w.find('.nav-progress').exists()).toBe(true)

    await w.setProps({ active: false })
    expect(w.find('.nav-progress').exists()).toBe(false)
  })
})
