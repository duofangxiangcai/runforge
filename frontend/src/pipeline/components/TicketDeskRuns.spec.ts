import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'

vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t: (k: string) => k, locale: 'en' }) }))

import type { RunListRow } from '@/workflow/contract'
import TicketDeskRuns from './TicketDeskRuns.vue'

const RouterLink = { props: ['to'], template: '<a :data-to="JSON.stringify(to)"><slot /></a>' }

const run = (over: Partial<RunListRow>): RunListRow =>
  ({
    runId: 'r1',
    ticketRef: 'T-1',
    workflowRef: 'default@1',
    station: 's0',
    state: 'active',
    holdReason: null,
    ...over,
  }) as RunListRow

describe('TicketDeskRuns', () => {
  it('links every run to its own page by uuid, in the order given', () => {
    const w = mount(TicketDeskRuns, {
      props: { runs: [run({ runId: 'b' }), run({ runId: 'a' })], loading: false, error: null },
      global: { stubs: { RouterLink, RunStatusTag: true } },
    })
    const ids = w
      .findAll('.desk-runs__run')
      .map((l) => JSON.parse(l.attributes('data-to')!).params.id)
    expect(ids).toEqual(['b', 'a'])
  })

  it('says when the ticket has had no run yet', () => {
    const w = mount(TicketDeskRuns, {
      props: { runs: [], loading: false, error: null },
      global: { stubs: { RouterLink } },
    })
    expect(w.find('[data-test="desk-runs-none"]').exists()).toBe(true)
  })
})
