// The investigation panel's states (design §8): each shows its reason and exactly its buttons.
// `t` resolves against the REAL English catalog, so a wrong key fails here.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { AdvisorRun, AdvisorState, AdvisorSuggestion } from '@/advisors/contract'
import { workTableStub } from '@/test/workTableStub'

const { message, service, auth } = vi.hoisted(() => ({
  message: { success: vi.fn(), error: vi.fn() },
  service: {
    state: vi.fn(),
    start: vi.fn(),
    cancel: vi.fn(),
    decide: vi.fn(),
    answer: vi.fn(),
    record: vi.fn(),
    copied: vi.fn(),
    commit: vi.fn(),
    postComment: vi.fn(),
  },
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

import AdvisorPanel from './AdvisorPanel.vue'

const T0 = '2026-10-27T08:00:00.000Z'

function row(over: Partial<AdvisorSuggestion> = {}): AdvisorSuggestion {
  return {
    id: 11,
    runId: 7,
    seq: 1,
    kind: 'title',
    effect: 'amend',
    proposed: 'Import fails for ⟦PERSON_3⟧',
    rationale: 'the trace names the import',
    claimIds: ['A1'],
    evidenceIds: [1],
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
    snapshot: { textHash: 'abc', pack: 'tv' },
    usage: { turns: 4, calls: 9 },
    result: {
      verdict: 'ready-with-corrections',
      causeClass: 'code',
      summary: 'The title names the wrong step.',
      claims: [],
      rivals: [],
      needs: [],
    },
    startedBy: 'wang',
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

function state(over: Partial<AdvisorState> = {}): AdvisorState {
  return {
    agent: 'ticket-investigator',
    subject: 'ticket:HD-1',
    run: null,
    viewer: { canRead: true, reason: null },
    lock: null,
    switches: { masterOn: true, hardOff: false, on: { C1: true, C10: true } },
    capabilities: [
      {
        id: 'C1',
        tools: ['ticket_read'],
        permission: 'read ticket, thread and activity',
        credential: "the starter's own credential",
        built: true,
        defaultOn: true,
        on: true,
      },
      {
        id: 'C13',
        tools: ['run_tests'],
        permission: 'run tests in a sandbox Pod',
        credential: 'attempt Pod image',
        built: false,
        defaultOn: false,
        offReason: 'not built (later)',
        on: false,
      },
    ],
    slotHolders: [],
    capUsage: { used: 3, cap: 20, resetsAt: '2026-10-28T00:00:00.000Z' },
    unavailable: null,
    bridge: { lastAdvisorAnswerAt: null },
    newCommentsSinceRun: null,
    currentTextHash: null,
    budgetMs: null,
    ...over,
  }
}

const RouterLink = {
  props: ['to'],
  template: '<a :data-to="JSON.stringify(to)"><slot /></a>',
}
const ElInput = {
  props: ['modelValue'],
  emits: ['update:modelValue'],
  template:
    '<textarea :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
}

async function mountPanel(s: AdvisorState) {
  service.state.mockResolvedValue(s)
  const wrapper = mount(AdvisorPanel, {
    props: { ticketRef: 'HD-1' },
    global: {
      stubs: {
        RouterLink,
        ElInput,
        WorkTable: workTableStub,
        // UiDialog 原是全局 stub，会把 slot 直接渲染进树里；真实 ElDialog 会
        // teleport 到 body，jsdom 里 find 不到。这里用等价的透传 stub。
        ElDialog: {
          name: 'ElDialog',
          inheritAttrs: false,
          template: '<div v-bind="$attrs"><slot /></div>',
        },
      },
    },
  })
  await flushPromises()
  return wrapper
}

/** The data-test names of every button in the dialog, in order. */
const buttons = (w: Awaited<ReturnType<typeof mountPanel>>) =>
  w
    .get('[data-test="advisor-dialog"]')
    .findAll('button')
    .map((b) => b.attributes('data-test'))

const reason = (w: Awaited<ReturnType<typeof mountPanel>>) =>
  w.get('[data-test="advisor-reason"]').text()

beforeEach(() => {
  vi.clearAllMocks()
  auth.currentUser = { username: 'wang' }
  auth.isAdmin = false
  for (const fn of Object.values(service)) fn.mockResolvedValue({})
})
afterEach(() => vi.useRealTimers())

describe('AdvisorPanel: on the ticket', () => {
  it('shows one status line and opens the full panel in a dialog', async () => {
    const w = await mountPanel(state())
    expect(w.get('[data-test="advisor-status"]').text()).toBe('Not run yet')
    const dialog = w.get('[data-test="advisor-dialog"]')
    expect(dialog.attributes('modelvalue')).toBe('false')
    await w.get('[data-test="advisor-open"]').trigger('click')
    expect(dialog.attributes('modelvalue')).toBe('true')
  })

  it('names the run status once a run exists', async () => {
    const w = await mountPanel(state({ run: run({ status: 'failed' }) }))
    expect(w.get('[data-test="advisor-status"]').text()).toBe('Failed')
  })
})

describe('AdvisorPanel: agent off / unavailable / cap reached', () => {
  it('off: says an admin turned it off, no buttons', async () => {
    const w = await mountPanel(
      state({ switches: { masterOn: false, hardOff: false, on: {} }, run: run() }),
    )
    expect(w.get('[data-test="advisor-panel"]').attributes('data-state')).toBe('off')
    expect(reason(w)).toBe('The ticket investigator is turned off by an admin.')
    expect(buttons(w)).toEqual([])
  })

  it('hard off: names the operator switch, no buttons', async () => {
    const w = await mountPanel(state({ switches: { masterOn: true, hardOff: true, on: {} } }))
    expect(reason(w)).toContain('ADVISORS_HARD_OFF')
    expect(buttons(w)).toEqual([])
  })

  it('unavailable: shows the server reason, no buttons', async () => {
    const w = await mountPanel(state({ unavailable: 'CONNECTOR_SECRET_KEY is not set' }))
    expect(reason(w)).toBe('The investigator cannot run now: CONNECTOR_SECRET_KEY is not set')
    expect(buttons(w)).toEqual([])
  })

  it('in the pipeline before any run: names the JobRun, no Investigate', async () => {
    const w = await mountPanel(
      state({ lock: { reason: 'JobRun #101 is active for HD-1 since T', jobRunId: 101 } }),
    )
    expect(reason(w)).toBe(
      'The investigator cannot run now: JobRun #101 is active for HD-1 since T',
    )
    expect(buttons(w)).toEqual([])
  })

  it('cap reached: "N of 20 used today, resets at T", no buttons', async () => {
    const w = await mountPanel(
      state({ capUsage: { used: 20, cap: 20, resetsAt: '2026-10-28T00:00:00.000Z' } }),
    )
    expect(reason(w)).toBe(
      '20 of 20 runs used today; the count resets at <2026-10-28T00:00:00.000Z>.',
    )
    expect(buttons(w)).toEqual([])
  })
})

describe('AdvisorPanel: not run', () => {
  it('lists the capabilities (built on/off, not built with its reason) and offers Investigate', async () => {
    const w = await mountPanel(state())
    expect(w.get('[data-test="advisor-panel"]').attributes('data-state')).toBe('not-run')
    const table = w.get('[data-test="advisor-capabilities"]').text()
    expect(table).toContain('read ticket, thread and activity')
    expect(table).toContain('on')
    expect(table).toContain('not built (later)')
    expect(buttons(w)).toEqual(['advisor-investigate'])

    await w.get('[data-test="advisor-investigate"]').trigger('click')
    await flushPromises()
    expect(service.start).toHaveBeenCalledWith('ticket:HD-1', false)
    expect(service.state).toHaveBeenCalledTimes(2)
  })

  it('names when the bridge last answered an advisor', async () => {
    const w = await mountPanel(state({ bridge: { lastAdvisorAnswerAt: T0 } }))
    expect(w.get('[data-test="advisor-last-answer"]').text()).toContain(`<${T0}>`)
  })

  it('a refused start shows the server reason and changes nothing', async () => {
    const w = await mountPanel(state())
    service.start.mockRejectedValueOnce(new Error('JobRun #4 is active for HD-1'))
    await w.get('[data-test="advisor-investigate"]').trigger('click')
    await flushPromises()
    expect(message.error).toHaveBeenCalledWith('JobRun #4 is active for HD-1')
    expect(service.state).toHaveBeenCalledTimes(1)
  })
})

describe('AdvisorPanel: queued / running', () => {
  const live = () =>
    state({
      run: run({
        id: 8,
        status: 'queued',
        errorDetail: 'queued: bridge busy, 2 in flight',
        claimedAt: null,
        startedBy: 'wang',
        result: null,
        evidence: [
          { id: 1, runId: 8, citation: 'a.ts:1', kind: 'code', excerpt: 'x', resolved: true },
        ],
      }),
      slotHolders: [{ runId: 3, subject: 'ticket:HD-9', startedBy: 'anna', claimedAt: T0 }],
    })

  it('names the queue reason and the slot holders, linked to their ticket', async () => {
    const w = await mountPanel(live())
    expect(reason(w)).toContain('Queued')
    expect(reason(w)).toContain('queued: bridge busy, 2 in flight')
    const holders = w.get('[data-test="advisor-holders"]')
    expect(holders.text()).toContain('HD-9 by anna')
    expect(holders.get('a').attributes('data-to')).toContain('"ticket":"HD-9"')
    expect(w.get('[data-test="advisor-progress"]').text()).toContain('1 evidence rows')
  })

  it('shows a non-ticket slot holder as plain text, without a person or a link', async () => {
    const v = live()
    v.slotHolders = [{ runId: 4, subject: '', startedBy: '', claimedAt: T0 }]
    const w = await mountPanel(v)
    const holders = w.get('[data-test="advisor-holders"]')
    expect(holders.text()).toContain('An environment check')
    expect(holders.find('a').exists()).toBe(false)
  })

  it('Cancel is shown to the requester, and cancels the run', async () => {
    const w = await mountPanel(live())
    expect(buttons(w)).toEqual(['advisor-cancel'])
    await w.get('[data-test="advisor-cancel"]').trigger('click')
    await flushPromises()
    expect(service.cancel).toHaveBeenCalledWith(8)
  })

  it('Cancel is shown to an Admin who did not start it', async () => {
    auth.currentUser = { username: 'boss' }
    auth.isAdmin = true
    const w = await mountPanel(live())
    expect(buttons(w)).toEqual(['advisor-cancel'])
  })

  it('anyone else sees who may cancel instead of the button', async () => {
    auth.currentUser = { username: 'li' }
    const w = await mountPanel(live())
    expect(buttons(w)).toEqual([])
    expect(w.get('[data-test="advisor-cancel-only"]').text()).toBe(
      'Only wang, who started this run, or an Admin can cancel it.',
    )
  })

  it('reads the state again while the run is live, and stops once it ended', async () => {
    vi.useFakeTimers()
    const w = await mountPanel(live())
    service.state.mockResolvedValueOnce(state({ run: run() }))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(service.state).toHaveBeenCalledTimes(2)
    expect(w.get('[data-test="advisor-panel"]').attributes('data-state')).toBe('finished')
    await vi.advanceTimersByTimeAsync(20_000)
    expect(service.state).toHaveBeenCalledTimes(2)
  })
})

describe('AdvisorPanel: succeeded / inconclusive', () => {
  const finished = (over: Partial<AdvisorState> = {}) =>
    state({
      run: run({
        suggestions: [
          row({ id: 11 }),
          row({ id: 12, kind: 'question', effect: 'info', proposed: 'Every file?' }),
          row({ id: 13, kind: 'probe', effect: 'info', proposed: 'Import it again' }),
          row({ id: 14, decision: 'accepted', decidedBy: 'wang', flags: ['reclassified'] }),
        ],
      }),
      newCommentsSinceRun: 0,
      ...over,
    })

  it('shows verdict, cause class, summary and every row with its flags; tokens as they are', async () => {
    const w = await mountPanel(finished())
    expect(w.get('[data-test="advisor-result"]').text()).toContain('ready-with-corrections')
    expect(w.get('[data-test="advisor-result"]').text()).toContain('code')
    expect(w.text()).toContain('The title names the wrong step.')
    expect(w.get('[data-test="advisor-row-11"]').text()).toContain('Import fails for ⟦PERSON_3⟧')
    expect(w.get('[data-test="advisor-row-14"]').text()).toContain('reclassified')
    expect(w.get('[data-test="advisor-row-14"]').text()).toContain('Accepted by wang')
  })

  it('offers Accept/Reject on open amend rows, Enter answer, Record result, Copy and Re-run', async () => {
    const w = await mountPanel(finished())
    expect(buttons(w)).toEqual([
      'advisor-accept-11',
      'advisor-reject-11',
      'advisor-copy-11',
      'advisor-answer-12',
      'advisor-copy-12',
      'advisor-record-13',
      'advisor-copy-13',
      'advisor-copy-14',
      'advisor-rerun',
    ])
  })

  it('with C10 off, neither Enter answer nor Record result is offered', async () => {
    const off = finished()
    off.switches = { masterOn: true, hardOff: false, on: { C1: true, C10: false } }
    const w = await mountPanel(off)
    expect(buttons(w)).not.toContain('advisor-answer-12')
    expect(buttons(w)).not.toContain('advisor-record-13')
    expect(buttons(w)).toContain('advisor-accept-11')
  })

  it('inconclusive is the same state', async () => {
    const s = finished()
    s.run!.status = 'inconclusive'
    const w = await mountPanel(s)
    expect(w.get('[data-test="advisor-panel"]').attributes('data-state')).toBe('finished')
  })

  it('shows "N new comments since <run time>" only when N > 0', async () => {
    const none = await mountPanel(finished())
    expect(none.find('[data-test="advisor-new-comments"]').exists()).toBe(false)
    const some = await mountPanel(finished({ newCommentsSinceRun: 3 }))
    expect(some.get('[data-test="advisor-new-comments"]').text()).toBe(
      `3 new comments since the run at <${T0}>`,
    )
    const one = await mountPanel(finished({ newCommentsSinceRun: 1 }))
    expect(one.get('[data-test="advisor-new-comments"]').text()).toBe(
      `1 new comment since the run at <${T0}>`,
    )
  })

  it('Accept decides the row', async () => {
    const w = await mountPanel(finished())
    await w.get('[data-test="advisor-accept-11"]').trigger('click')
    await flushPromises()
    expect(service.decide).toHaveBeenCalledWith(11, 'accepted')
  })

  it('Reject needs a reason before it can be sent', async () => {
    const w = await mountPanel(finished())
    // The stand-in button prints the bound value: '' or 'true' when disabled, 'false' when not.
    const disabled = () =>
      ['', 'true'].includes(w.get('[data-test="advisor-edit-save"]').attributes('disabled') ?? '-')
    await w.get('[data-test="advisor-reject-11"]').trigger('click')
    expect(disabled()).toBe(true)
    await w.get('[data-test="advisor-edit-text"]').setValue('the reporter meant the export')
    expect(disabled()).toBe(false)
    await w.get('[data-test="advisor-edit-11"]').trigger('submit')
    await flushPromises()
    expect(service.decide).toHaveBeenCalledWith(11, 'rejected', 'the reporter meant the export')
  })

  it('Enter answer and Record result send the text', async () => {
    const w = await mountPanel(finished())
    await w.get('[data-test="advisor-answer-12"]').trigger('click')
    await w.get('[data-test="advisor-edit-text"]').setValue('only this one')
    await w.get('[data-test="advisor-edit-12"]').trigger('submit')
    await flushPromises()
    expect(service.answer).toHaveBeenCalledWith(12, 'only this one')

    await w.get('[data-test="advisor-record-13"]').trigger('click')
    await w.get('[data-test="advisor-result-contradicts"]').trigger('click')
    await w.get('[data-test="advisor-edit-text"]').setValue('imports fine')
    await w.get('[data-test="advisor-edit-13"]').trigger('submit')
    await flushPromises()
    expect(service.record).toHaveBeenCalledWith(13, 'contradicts', 'imports fine')
  })

  it('Copy puts the row on the clipboard and calls POST suggestions/:id/copied', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const w = await mountPanel(finished())
    await w.get('[data-test="advisor-copy-11"]').trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith('Import fails for ⟦PERSON_3⟧')
    expect(service.copied).toHaveBeenCalledWith(11)
  })

  it('Re-run forces a new run', async () => {
    const w = await mountPanel(finished())
    await w.get('[data-test="advisor-rerun"]').trigger('click')
    await flushPromises()
    expect(service.start).toHaveBeenCalledWith('ticket:HD-1', true)
  })

  it('a reached cap replaces only Re-run', async () => {
    const w = await mountPanel(
      finished({ capUsage: { used: 20, cap: 20, resetsAt: '2026-10-28T00:00:00.000Z' } }),
    )
    expect(buttons(w)).toContain('advisor-accept-11')
    expect(buttons(w)).not.toContain('advisor-rerun')
    expect(w.get('[data-test="advisor-cap"]').text()).toContain('20 of 20')
  })

  it('a viewer who cannot read the ticket sees why and no write button', async () => {
    const w = await mountPanel(
      finished({ viewer: { canRead: false, reason: 'li cannot read HD-1: 403' } }),
    )
    expect(w.get('[data-test="advisor-viewer-refused"]').text()).toContain('li cannot read HD-1')
    expect(buttons(w)).toEqual([])
  })
})

describe('AdvisorPanel: failed / killed / cancelled', () => {
  it.each(['failed', 'killed', 'cancelled'] as const)(
    '%s: reason, by whom, when, checked and not checked; Re-run only',
    async (status) => {
      const w = await mountPanel(
        state({
          run: run({
            status,
            errorClass: 'model-unavailable',
            errorDetail: 'bridge not served',
            cancelRequestedBy: status === 'cancelled' ? 'anna' : null,
            stoppedBy: status === 'cancelled' ? 'anna' : null,
            result: null,
            snapshot: { notChecked: { repo_read: 'capability off' } },
            evidence: [
              {
                id: 4,
                runId: 7,
                citation: 'code-grep:example/tv@abc',
                kind: 'code',
                excerpt: 'x',
                resolved: true,
              },
            ],
          }),
        }),
      )
      expect(w.get('[data-test="advisor-panel"]').attributes('data-state')).toBe('ended')
      // The ledger (spec §7): what the run read before it ended, from its evidence rows.
      expect(w.get('[data-test="advisor-checked"]').text()).toContain(
        'Checked: code · code-grep:example/tv@abc',
      )
      expect(reason(w)).toContain('model-unavailable: bridge not served')
      // A person is named only for a person's cancel; the starter never stands in (spec §8).
      expect(w.text()).toContain(
        {
          cancelled: 'by anna',
          killed: 'Stopped by the system: agent switched off',
          failed: 'Failed: ended by the system',
        }[status],
      )
      expect(w.text()).not.toContain('by wang')
      expect(w.get('[data-test="advisor-not-checked"]').text()).toContain('repo_read')
      expect(buttons(w)).toEqual(['advisor-rerun'])
    },
  )

  // Spec §10 step 14b: a run the bridge left unanswered still names when it last answered an advisor.
  it('model-unavailable: names when the bridge last answered an advisor; other ends do not', async () => {
    const ended = (errorClass: string) =>
      mountPanel(
        state({
          bridge: { lastAdvisorAnswerAt: T0 },
          run: run({ status: 'failed', errorClass, errorDetail: 'x', result: null }),
        }),
      )
    const w = await ended('model-unavailable')
    expect(w.get('[data-test="advisor-last-answer"]').text()).toContain(`<${T0}>`)
    expect((await ended('budget')).find('[data-test="advisor-last-answer"]').exists()).toBe(false)
  })
})

describe('AdvisorPanel: a kill after a cancel request', () => {
  it('names the system, not the person whose cancel the kill overtook', async () => {
    const w = await mountPanel(
      state({
        run: run({
          status: 'killed',
          errorDetail: 'the master switch is off',
          cancelRequestedBy: 'anna',
          stoppedBy: null,
          result: null,
        }),
      }),
    )
    expect(w.text()).toContain('Stopped by the system: agent switched off')
    expect(w.text()).not.toMatch(/by (anna|wang)/)
  })
})

describe('AdvisorPanel: stale', () => {
  const answered = (currentTextHash: string | null) =>
    state({
      run: run({
        snapshot: { textHash: 'abc', notChecked: { repo_read: 'capability off' } },
        suggestions: [row({ id: 11 }), row({ id: 14, decision: 'accepted', decidedBy: 'wang' })],
      }),
      currentTextHash,
    })

  it('a ticket text changed after the run: reason, by whom, when, not checked; rows read-only; Re-run only', async () => {
    const w = await mountPanel(answered('def'))
    expect(w.get('[data-test="advisor-panel"]').attributes('data-state')).toBe('stale')
    expect(reason(w)).toContain(`The ticket text changed after run #7 by wang read it at <${T0}>.`)
    expect(w.get('[data-test="advisor-row-11"]').text()).toContain('Import fails for ⟦PERSON_3⟧')
    expect(w.text()).toContain('repo_read')
    expect(buttons(w)).toEqual(['advisor-rerun'])
  })

  it('the same text, or a text that could not be read now, is not stale', async () => {
    const same = await mountPanel(answered('abc'))
    expect(same.get('[data-test="advisor-panel"]').attributes('data-state')).toBe('finished')
    const unknown = await mountPanel(answered(null))
    expect(unknown.get('[data-test="advisor-panel"]').attributes('data-state')).toBe('finished')
  })
})

describe('AdvisorPanel: locked', () => {
  const locked = (over: Partial<AdvisorRun> = {}) =>
    state({
      lock: {
        reason: 'JobRun #42 is active for HD-1 since 2026-10-27T09:00:00.000Z',
        jobRunId: 42,
      },
      run: run({
        suggestions: [row({ id: 11 }), row({ id: 14, decision: 'accepted', decidedBy: 'wang' })],
        ...over,
      }),
    })

  it('read-only: "Locked: run #N", Open run, and Post internal comment for undelivered rows', async () => {
    const w = await mountPanel(locked())
    expect(reason(w)).toContain('Locked: run #7')
    expect(reason(w)).toContain('JobRun #42 is active')
    expect(w.get('[data-test="advisor-open-run"]').attributes('data-to')).toContain('"id":"42"')
    expect(w.get('[data-test="advisor-not-delivered"]').text()).toContain('⟦PERSON_3⟧')
    expect(buttons(w)).toEqual(['advisor-post-comment'])

    await w.get('[data-test="advisor-post-comment"]').trigger('click')
    await flushPromises()
    expect(service.postComment).toHaveBeenCalledWith(7)
  })

  it('a committed run has nothing undelivered and no Post button', async () => {
    const w = await mountPanel(
      locked({
        commits: [
          {
            id: 1,
            runId: 7,
            ticketRef: 'HD-1',
            textHash: 'abc',
            block: 'b',
            committedBy: 'wang',
            committedAt: T0,
            consumedAt: T0,
            supersededAt: null,
          },
        ],
      }),
    )
    expect(w.find('[data-test="advisor-not-delivered"]').exists()).toBe(false)
    expect(buttons(w)).toEqual([])
  })

  it('a stop-class verdict shows as a banner', async () => {
    const w = await mountPanel(
      locked({
        result: { verdict: 'duplicate-of', causeClass: 'unknown', summary: 'Same as HD-3.' },
      }),
    )
    expect(w.get('[data-test="advisor-stop-banner"]').text()).toContain(
      'Stop verdict: duplicate-of',
    )
  })
})
