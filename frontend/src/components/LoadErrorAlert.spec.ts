import { vi, it, expect } from 'vitest'
import { mount } from '@vue/test-utils'

vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t: (k: string) => k }) }))

import LoadErrorAlert from './LoadErrorAlert.vue'

const stubs = {
  ElAlert: {
    props: ['type', 'title'],
    template: '<div :data-type="type">{{ title }}<slot /></div>',
  },
  ElButton: { template: '<button type="button"><slot /></button>' },
}

it('shows title, detail and emits retry', async () => {
  const w = mount(LoadErrorAlert, {
    props: { title: 'Could not load', detail: 'HTTP 500' },
    global: { stubs },
  })
  expect(w.attributes('data-type')).toBe('error')
  expect(w.text()).toContain('Could not load')
  expect(w.get('[data-test=load-error-detail]').text()).toBe('HTTP 500')
  await w.get('[data-test=load-error-retry]').trigger('click')
  expect(w.emitted('retry')).toHaveLength(1)
})

it('omits the detail when none is given', () => {
  const w = mount(LoadErrorAlert, { props: { title: 't' }, global: { stubs } })
  expect(w.find('[data-test=load-error-detail]').exists()).toBe(false)
})
