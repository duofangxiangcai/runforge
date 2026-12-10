import { describe, expect, it, vi } from 'vitest'

// Prevent the real ui-kit from loading (it imports element-plus CSS which jsdom can't parse).
// `t` returns the key so the assertions below name the exact catalog entry each reason must reach —
// the wording itself is asserted against the real catalog in i18n/locales/knowledge.spec.ts.
vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t: (k: string) => k, locale: 'en' }) }))

import { mount } from '@vue/test-utils'
import KbDegradedNotice from './KbDegradedNotice.vue'
import { DEGRADED_REASONS } from '@/kb/degraded'

// UiAlerts renders el-alert; the stub keeps the two props a reader actually sees plus the ones
// that decide how loud the caveat is (`type`, `closable`).
const stubs = {
  ElAlert: {
    props: {
      title: String,
      description: String,
      type: String,
      closable: Boolean,
      // Boolean-typed so the bare `show-icon` attribute casts to `true`, as el-alert's own prop does.
      showIcon: Boolean,
    },
    template:
      '<div class="alert" :data-type="type" :data-closable="String(closable)"' +
      ' :data-show-icon="String(showIcon)">' +
      '<b class="alert__title">{{ title }}</b><p class="alert__desc">{{ description }}</p></div>',
  },
}

function render(reason: string) {
  return mount(KbDegradedNotice, { props: { reason }, global: { stubs } })
}

describe('KbDegradedNotice', () => {
  it('shows the headline plus the reason-specific detail for every known reason', () => {
    for (const reason of DEGRADED_REASONS) {
      const w = render(reason)
      expect(w.find('.alert__title').text()).toBe('knowledge.degradedTitle')
      // Each reason gets its own catalog entry — not the enum name, and not a shared blob.
      expect(w.find('.alert__desc').text()).toMatch(/^knowledge\.degraded[A-Z]/)
      expect(w.find('.alert__desc').text()).not.toContain(reason)
    }
    // …and no two reasons share their detail line.
    const texts = DEGRADED_REASONS.map((r) => render(r).find('.alert__desc').text())
    expect(new Set(texts).size).toBe(DEGRADED_REASONS.length)
  })

  it('still shows the headline for a reason this build cannot name', () => {
    // A newer backend adds a fifth reason: showing nothing would be today's bug all over again.
    const w = render('quota-exhausted')
    expect(w.find('.alert__title').text()).toBe('knowledge.degradedTitle')
    expect(w.find('.alert__desc').text()).toBe('')
  })

  it('is a warning, not an error, and cannot be dismissed', () => {
    // The answer is still produced and still worth reading — error-red would teach people to read the
    // caveat as "this failed, ignore it"; a close button would let a skimming reader flick it away.
    const alert = render('index-empty').find('.alert')
    expect(alert.attributes('data-type')).toBe('warning')
    expect(alert.attributes('data-closable')).toBe('false')
    // The icon is what makes this read as a caveat at a glance. Without it a warning-tinted box of
    // prose sitting above an answer is just more prose — and the reader we are warning is the one who
    // is skimming.
    expect(alert.attributes('data-show-icon')).toBe('true')
  })
})
