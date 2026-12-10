import { describe, expect, it, vi, beforeEach } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t: (k: string) => k }) }))
const api = vi.hoisted(() => ({
  fetchVerdicts: vi.fn(),
  fetchGateAudit: vi.fn(),
  fetchJournal: vi.fn(),
  fetchTranscript: vi.fn(),
}))
vi.mock('@/workflow/runViewsApi', () => api)

import { ApiError } from '@/api'
import RunAuditPanel from './RunAuditPanel.vue'

const stubs = {
  LoadErrorAlert: { props: ['detail'], template: '<div class="lea">{{ detail }}</div>' },
  ElEmpty: { props: ['description'], template: '<div class="empty">{{ description }}</div>' },
}
const mountPanel = (view: 'verdicts' | 'journal' | 'transcript', attemptIds = ['a1', 'a2']) =>
  mount(RunAuditPanel, { props: { view, runId: 'r1', attemptIds }, global: { stubs } })

describe('RunAuditPanel', () => {
  beforeEach(() => {
    vi.resetAllMocks()
    setActivePinia(createPinia())
  })

  it('reads the newest attempt transcript and shows it', async () => {
    api.fetchTranscript.mockResolvedValue('{"line":1}\n')
    const w = mountPanel('transcript')
    await flushPromises()
    expect(api.fetchTranscript).toHaveBeenCalledWith('a1')
    expect(w.find('[data-test="audit-transcript"]').text()).toContain('"line":1')
  })

  it('treats a 404 transcript as an empty tab, not a failure', async () => {
    api.fetchTranscript.mockRejectedValue(
      new ApiError({ kind: 'http', status: 404, message: 'gone' }),
    )
    const w = mountPanel('transcript')
    await flushPromises()
    expect(w.find('.lea').exists()).toBe(false)
    expect(w.find('.empty').text()).toBe('runViews.audit.noTranscript')
  })

  it('shows any other failure', async () => {
    api.fetchJournal.mockRejectedValue(new ApiError({ kind: 'http', status: 500, message: 'boom' }))
    const w = mountPanel('journal')
    await flushPromises()
    expect(w.find('.lea').text()).toBe('boom')
  })

  it('reads verdicts with the chosen attempt gate audit, and none without attempts', async () => {
    api.fetchVerdicts.mockResolvedValue([])
    api.fetchGateAudit.mockResolvedValue({ audit: [], panels: [] })
    mountPanel('verdicts')
    await flushPromises()
    expect(api.fetchVerdicts).toHaveBeenCalledWith('r1')
    expect(api.fetchGateAudit).toHaveBeenCalledWith('a1')
    api.fetchGateAudit.mockClear()
    mountPanel('verdicts', [])
    await flushPromises()
    expect(api.fetchGateAudit).not.toHaveBeenCalled()
  })
})
