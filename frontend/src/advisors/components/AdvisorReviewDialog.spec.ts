// The accept-time dialogs (design §6, "At accept"; ruling W16). `t` resolves against the REAL
// English catalog, so a wrong key fails here.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { AdvisorRun, AdvisorSuggestion } from '@/advisors/contract'

const { message, service, auth } = vi.hoisted(() => ({
  message: { success: vi.fn(), error: vi.fn() },
  service: { commit: vi.fn(), cancel: vi.fn(), skipOpen: vi.fn(), answer: vi.fn() },
  auth: { currentUser: { username: 'wang' } as { username: string } | null, isAdmin: false },
}))

vi.mock('element-plus', async () => {
  const { default: locale } = await import('@/i18n/locales/advisors')
  function t(key: string, vals?: Record<string, unknown>): string {
    let node: unknown = locale.en
    for (const part of key.split('.'))
      node = node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined
    const text = (node as { text?: unknown } | undefined)?.text
    let msg = typeof node === 'string' ? node : typeof text === 'string' ? text : key
    // An `fmt: 'icu'` count, as Ui formats it (its real output: locales/advisors.spec.ts).
    msg = msg.replace(/\{(\w+), plural, one \{([^}]*)\} other \{([^}]*)\}\}/g, (_, k, one, other) =>
      (vals?.[k] === 1 ? one : other).replaceAll('#', String(vals?.[k])),
    )
    for (const [k, v] of Object.entries(vals ?? {})) msg = msg.replaceAll(`{${k}}`, String(v))
    return msg
  }
  return { useI18n: () => ({ t, locale: 'en' }), ElMessage: message }
})
vi.mock('@/i18n/composable', async () => {
  const ep = await import('element-plus')
  return { useI18n: (ep as any).useI18n }
})
vi.mock('@/advisors/api', () => ({ advisorService: () => service }))
vi.mock('@/composables/useTimeFormat', () => ({
  useTimeFormat: () => ({ dateTime: (iso: string) => `<${iso}>` }),
}))
vi.mock('@/stores/auth', () => ({ useAuthStore: () => auth }))

import AdvisorReviewDialog from './AdvisorReviewDialog.vue'
import AdvisorRunningDialog from './AdvisorRunningDialog.vue'

const T0 = '2026-10-27T08:00:00.000Z'

const stubs = {
  ElDialog: {
    props: ['modelValue', 'title'],
    emits: ['update:modelValue'],
    template:
      '<div v-if="modelValue"><h4>{{ title }}</h4><slot /><footer><slot name="footer" /></footer></div>',
  },
  ElButton: {
    props: ['disabled', 'loading', 'color'],
    emits: ['click'],
    template:
      '<button type="button" :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
  },
  ElTag: {
    template: '<span class="tag"><slot /></span>',
  },
  ElInput: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<textarea :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  },
  ElCheckbox: {
    props: ['modelValue', 'disabled'],
    emits: ['update:modelValue'],
    template:
      '<input type="checkbox" :checked="modelValue" @change="$emit(\'update:modelValue\', $event.target.checked)" />',
  },
}

function row(over: Partial<AdvisorSuggestion> = {}): AdvisorSuggestion {
  return {
    id: 11,
    runId: 7,
    seq: 1,
    kind: 'title',
    effect: 'amend',
    proposed: 'Import fails for ⟦PERSON_3⟧',
    rationale: '',
    claimIds: [],
    evidenceIds: [],
    flags: [],
    decision: 'open',
    answer: null,
    decidedBy: null,
    decidedAt: null,
    reason: null,
    ...over,
  }
}

function run(over: Partial<AdvisorRun> = {}): AdvisorRun {
  return {
    id: 7,
    agent: 'ticket-investigator',
    subject: 'ticket:HD-1',
    status: 'succeeded',
    errorClass: null,
    errorDetail: null,
    snapshot: { textHash: 'abc' },
    usage: {},
    result: null,
    startedBy: 'anna',
    createdAt: T0,
    claimedAt: T0,
    finishedAt: T0,
    cancelRequestedAt: null,
    cancelRequestedBy: null,
    stoppedBy: null,
    suggestions: [],
    evidence: [],
    commits: [],
    ...over,
  }
}

// An open gap, an open split, a reclassified open row, and one the person accepted in the panel.
const ROWS = [
  row({ id: 11, kind: 'behaviour-gap' }),
  row({ id: 12, kind: 'split' }),
  row({ id: 13, flags: ['reclassified'] }),
  row({ id: 14, kind: 'description', decision: 'accepted', decidedBy: 'wang' }),
]

function mountReview(stale = false, questions: AdvisorSuggestion[] = []) {
  return mount(AdvisorReviewDialog, {
    props: { modelValue: true, run: run(), rows: ROWS, stale, questions },
    global: { stubs },
  })
}

type W = ReturnType<typeof mountReview> | ReturnType<typeof mountRunning>
const checkedIds = (w: W) =>
  ROWS.map((r) => r.id).filter(
    (id) => (w.get(`[data-test="advisor-review-check-${id}"]`).element as HTMLInputElement).checked,
  )
const btn = (w: W, name: string) => w.get(`[data-test="${name}"]`)

beforeEach(() => {
  vi.clearAllMocks()
  auth.currentUser = { username: 'wang' }
  auth.isAdmin = false
  service.commit.mockResolvedValue({ commit: {} })
  service.cancel.mockResolvedValue({ runId: 7 })
  service.skipOpen.mockResolvedValue({ runId: 7, closed: 3 })
})

describe('AdvisorReviewDialog', () => {
  it('panel-accepted rows start checked; every open row (gap, split, reclassified) starts unchecked', () => {
    const w = mountReview()
    expect(checkedIds(w)).toEqual([14])
    expect(btn(w, 'advisor-review-commit').text()).toBe('Accept ticket with 1 suggestion')
  })

  it('the button counts only checked rows', async () => {
    const w = mountReview()
    await w.get('[data-test="advisor-review-check-11"]').setValue(true)
    await w.get('[data-test="advisor-review-check-14"]').setValue(false)
    await w.get('[data-test="advisor-review-check-12"]').setValue(true)
    expect(checkedIds(w)).toEqual([11, 12])
    expect(btn(w, 'advisor-review-commit').text()).toBe('Accept ticket with 2 suggestions')
  })

  it('a stale run: every row is marked "based on an older text"; panel-accepted rows still start checked', () => {
    const w = mountReview(true)
    expect(checkedIds(w)).toEqual([14])
    expect(w.get('[data-test="advisor-review-stale-14"]').text()).toBe(
      `Based on an older text (run at <${T0}>)`,
    )
    expect(w.find('[data-test="advisor-review-stale-11"]').exists()).toBe(true)
  })

  it('shows tokens as a role label, the raw token in the title, never re-identified', () => {
    const w = mountReview()
    const label = w.get('[data-test="advisor-review-row-11"] [data-test="advisor-token"]')
    expect(label.text()).toBe('person 3')
    expect(label.attributes('title')).toBe('⟦PERSON_3⟧')
    expect(w.get('[data-test="advisor-review-row-11"]').text()).toContain('Import fails for')
  })

  it('a question is answered inline; its answer row joins the list checked', async () => {
    const q = row({ id: 21, kind: 'question', effect: 'info', proposed: 'Which file?' })
    service.answer.mockResolvedValue({
      suggestion: { ...q, answer: 'mandate.csv' },
      amend: row({ id: 22, kind: 'answer', proposed: 'mandate.csv', decision: 'accepted' }),
    })
    const w = mountReview(false, [q])
    expect(w.get('[data-test="advisor-review-question-21"]').text()).toContain('Which file?')
    await w.get('[data-test="advisor-review-question-21"] textarea').setValue('mandate.csv')
    await btn(w, 'advisor-review-answer-21').trigger('click')
    await flushPromises()
    expect(service.answer).toHaveBeenCalledWith(21, 'mandate.csv')
    expect(w.find('[data-test="advisor-review-question-21"]').exists()).toBe(false)
    expect(
      (w.get('[data-test="advisor-review-check-22"]').element as HTMLInputElement).checked,
    ).toBe(true)
    await btn(w, 'advisor-review-commit').trigger('click')
    await flushPromises()
    expect(service.commit).toHaveBeenCalledWith(7, [14, 22])
  })

  it('a refused answer shows the reason and keeps the question', async () => {
    service.answer.mockRejectedValueOnce(new Error('C10 is switched off'))
    const q = row({ id: 21, kind: 'question', effect: 'info', proposed: 'Which file?' })
    const w = mountReview(false, [q])
    await w.get('[data-test="advisor-review-question-21"] textarea').setValue('x')
    await btn(w, 'advisor-review-answer-21').trigger('click')
    await flushPromises()
    expect(message.error).toHaveBeenCalledWith('C10 is switched off')
    expect(w.find('[data-test="advisor-review-question-21"]').exists()).toBe(true)
  })

  it('"Accept ticket with N suggestions" commits the checked rows, then asks for the status', async () => {
    const w = mountReview()
    await w.get('[data-test="advisor-review-check-11"]').setValue(true)
    await btn(w, 'advisor-review-commit').trigger('click')
    await flushPromises()
    expect(service.commit).toHaveBeenCalledWith(7, [14, 11])
    // The rows left unchecked end skipped-at-accept: after the commit took the checked ones.
    expect(service.skipOpen).toHaveBeenCalledWith(7)
    expect(service.commit.mock.invocationCallOrder[0]).toBeLessThan(
      service.skipOpen.mock.invocationCallOrder[0],
    )
    expect(w.emitted('accept')).toHaveLength(1)
    expect(w.emitted('update:modelValue')).toEqual([[false]])
  })

  it('a refused commit shows the reason, stays open and accepts nothing', async () => {
    service.commit.mockRejectedValueOnce(new Error('run #7 is locked'))
    const w = mountReview()
    await btn(w, 'advisor-review-commit').trigger('click')
    await flushPromises()
    expect(message.error).toHaveBeenCalledWith('run #7 is locked')
    expect(service.skipOpen).not.toHaveBeenCalled()
    expect(w.emitted('accept')).toBeUndefined()
    expect(w.emitted('update:modelValue')).toBeUndefined()
  })

  it('"Accept without suggestions" skips the open rows, then asks for the status; commits nothing', async () => {
    const w = mountReview()
    await btn(w, 'advisor-review-without').trigger('click')
    await flushPromises()
    expect(service.skipOpen).toHaveBeenCalledWith(7)
    expect(service.commit).not.toHaveBeenCalled()
    expect(w.emitted('accept')).toHaveLength(1)
  })

  it('a failed skip never blocks the accept', async () => {
    service.skipOpen.mockRejectedValue(new Error('db down'))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const w = mountReview()
    await btn(w, 'advisor-review-without').trigger('click')
    await flushPromises()
    expect(w.emitted('accept')).toHaveLength(1)
    expect(message.error).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })

  it('Back closes and accepts nothing', async () => {
    const w = mountReview()
    await btn(w, 'advisor-review-back').trigger('click')
    expect(w.emitted('update:modelValue')).toEqual([[false]])
    expect(w.emitted('accept')).toBeUndefined()
  })
})

function mountRunning(over: Partial<AdvisorRun> = {}, budgetMs: number | null = null) {
  return mount(AdvisorRunningDialog, {
    props: {
      modelValue: true,
      run: run({ status: 'running', finishedAt: null, ...over }),
      budgetMs,
    },
    global: { stubs },
  })
}

const footer = (w: W) => w.findAll('footer button').map((b) => b.attributes('data-test'))

describe('AdvisorRunningDialog', () => {
  it('the requester sees Wait, Cancel it and accept, Accept now', () => {
    auth.currentUser = { username: 'anna' }
    const w = mountRunning()
    expect(w.text()).toContain('Run #7 by anna is Running')
    expect(footer(w)).toEqual([
      'advisor-running-wait',
      'advisor-running-cancel-accept',
      'advisor-running-accept-now',
    ])
  })

  it('an Admin may cancel a run someone else started', () => {
    auth.isAdmin = true
    expect(footer(mountRunning())).toContain('advisor-running-cancel-accept')
  })

  it('anyone else gets Accept now and Wait, and is told who may cancel', () => {
    const w = mountRunning({ status: 'queued', claimedAt: null })
    expect(footer(w)).toEqual(['advisor-running-wait', 'advisor-running-accept-now'])
    expect(w.get('[data-test="advisor-running-cancel-only"]').text()).toContain('Only anna')
    expect(w.text()).toContain('about 30 min left')
  })

  it('"about N min left" uses the run\'s own budget', () => {
    const w = mountRunning({ status: 'queued', claimedAt: null }, 20 * 60_000)
    expect(w.text()).toContain('about 20 min left')
  })

  it('Accept now asks for the status at once and cancels nothing', async () => {
    const w = mountRunning()
    await btn(w, 'advisor-running-accept-now').trigger('click')
    expect(service.cancel).not.toHaveBeenCalled()
    expect(w.emitted('accept')).toHaveLength(1)
  })

  it('Cancel it and accept: the cancel first, the status once the server took it', async () => {
    auth.currentUser = { username: 'anna' }
    const w = mountRunning()
    await btn(w, 'advisor-running-cancel-accept').trigger('click')
    await flushPromises()
    expect(service.cancel).toHaveBeenCalledWith(7)
    expect(w.emitted('accept')).toHaveLength(1)
  })

  it('a refused cancel shows the reason and accepts nothing', async () => {
    auth.currentUser = { username: 'anna' }
    service.cancel.mockRejectedValueOnce(new Error('the run already ended'))
    const w = mountRunning()
    await btn(w, 'advisor-running-cancel-accept').trigger('click')
    await flushPromises()
    expect(message.error).toHaveBeenCalledWith('the run already ended')
    expect(w.emitted('accept')).toBeUndefined()
  })

  it('Wait closes and changes nothing', async () => {
    const w = mountRunning()
    await btn(w, 'advisor-running-wait').trigger('click')
    expect(w.emitted('update:modelValue')).toEqual([[false]])
    expect(w.emitted('accept')).toBeUndefined()
  })
})
