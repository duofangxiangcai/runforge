// The environment investigator panel's states. `t` resolves against the REAL English catalog.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import type { AdvisorRun, AdvisorState, EnvResult } from '@/advisors/contract'

const { message, service } = vi.hoisted(() => ({
  message: { success: vi.fn(), error: vi.fn() },
  service: { state: vi.fn(), start: vi.fn(), cancel: vi.fn(), copied: vi.fn() },
}))

vi.mock('element-plus', async () => {
  const { default: locale } = await import('@/i18n/locales/envInvestigator')
  function t(key: string, vals?: Record<string, unknown>): string {
    let node: unknown = locale.en
    for (const part of key.split('.'))
      node = node && typeof node === 'object' ? (node as Record<string, unknown>)[part] : undefined
    let msg = typeof node === 'string' ? node : key
    for (const [k, v] of Object.entries(vals ?? {})) msg = msg.replaceAll(`{${k}}`, String(v))
    return msg
  }
  return { useI18n: () => ({ t, locale: 'en' }), ElMessage: message }
})
vi.mock('@/i18n/composable', async () => {
  const ep = await import('element-plus')
  return { useI18n: (ep as any).useI18n }
})
vi.mock('@/advisors/api', () => ({ envAdvisorService: () => service }))

import EnvInvestigatorPanel from './EnvInvestigatorPanel.vue'

const Slotted = { template: '<div><slot /></div>' }
const stubs = {
  ElAlert: Slotted,
  AppIcon: true,
  ElTag: Slotted,
  ElButton: {
    emits: ['click'],
    template: '<button @click="$emit(\'click\')"><slot /></button>',
  },
  ElInput: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<textarea :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  },
}

const LINKS = [
  'sso-login',
  'workbench-role',
  'erpnext-credential',
  'erpnext-user',
  'erpnext-permissions',
  'network',
  'configuration',
] as const

const result: EnvResult = {
  summary: 'No role reads Customer.',
  chain: LINKS.map((link) => ({
    link,
    status: link === 'erpnext-permissions' ? 'broken' : 'ok',
    evidenceIds: [],
  })),
  findings: [
    {
      id: 'F1',
      link: 'erpnext-permissions',
      title: 'No role reads Customer',
      cause: 'The user has no role with read on Customer.',
      status: 'confirmed',
      evidenceIds: [1],
      fix: { where: 'erpnext', text: 'Give the user the Sales User role.' },
      owner: 'ERPNext admin',
    },
  ],
  notChecked: [],
}

function run(over: Partial<AdvisorRun> = {}): AdvisorRun {
  return {
    id: 7,
    agent: 'env-investigator',
    subject: 'env:me',
    status: 'succeeded',
    errorClass: null,
    errorDetail: null,
    snapshot: {},
    usage: {},
    result: result as unknown as AdvisorRun['result'],
    startedBy: 'wang',
    createdAt: '2026-11-02T08:00:00Z',
    claimedAt: null,
    finishedAt: null,
    cancelRequestedAt: null,
    cancelRequestedBy: null,
    stoppedBy: null,
    suggestions: [
      {
        id: 701,
        runId: 7,
        seq: 1,
        kind: 'finding',
        effect: 'info',
        proposed: 'Give the user the Sales User role.',
        rationale: 'cause',
        claimIds: ['F1'],
        evidenceIds: [1],
        flags: [],
        decision: 'open',
        answer: null,
        decidedBy: null,
        decidedAt: null,
        reason: null,
      },
    ],
    evidence: [],
    commits: [],
    ...over,
  }
}

function state(r: AdvisorRun | null): AdvisorState {
  return {
    agent: 'env-investigator',
    subject: 'env:me',
    run: r,
    viewer: { canRead: true, reason: null },
    lock: null,
    switches: { masterOn: true, hardOff: false, on: {} },
    capabilities: [],
    slotHolders: [],
    capUsage: { used: 0, cap: 20, resetsAt: '2026-11-03T00:00:00Z' },
    unavailable: null,
    bridge: { lastAdvisorAnswerAt: null },
    newCommentsSinceRun: null,
    currentTextHash: null,
    budgetMs: null,
  }
}

const mountPanel = async (props: { initialQuestion?: string } = {}) => {
  const w = mount(EnvInvestigatorPanel, { props, global: { stubs } })
  await flushPromises()
  return w
}

describe('EnvInvestigatorPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    service.start.mockResolvedValue({ runId: 8 })
    service.copied.mockResolvedValue({})
    service.cancel.mockResolvedValue({ runId: 7 })
    Object.assign(navigator, { clipboard: { writeText: vi.fn().mockResolvedValue(undefined) } })
  })
  afterEach(() => vi.useRealTimers())

  it('starts on env:me', async () => {
    service.state.mockResolvedValue(state(null))
    const w = await mountPanel()
    await w.find('[data-test="env-start"]').trigger('click')
    expect(service.start).toHaveBeenCalledWith('env:me', false, undefined)
    expect(service.state).toHaveBeenCalledWith('env:me')
  })

  it('never offers accept or reject, with or without a finished run', async () => {
    service.state.mockResolvedValue(state(null))
    expect((await mountPanel()).text()).not.toMatch(/accept|reject/i)
  })

  it('starts at once with the question it was opened with', async () => {
    service.state.mockResolvedValue(state(null))
    await mountPanel({ initialQuestion: 'me.erpnext: boom' })
    expect(service.start).toHaveBeenCalledWith('env:me', false, { question: 'me.erpnext: boom' })
  })

  it('lists the evidence rows while the run is live and can cancel', async () => {
    const live = run({
      status: 'running',
      result: null,
      suggestions: [],
      evidence: [
        {
          id: 1,
          runId: 7,
          citation: 'p1',
          kind: 'probe',
          excerpt: 'reached keycloak.example.com: TLS ok',
          resolved: true,
        },
      ],
    })
    service.state.mockResolvedValue(state(live))
    const w = await mountPanel()
    expect(w.findAll('[data-test="env-evidence"]').map((e) => e.text())).toEqual([
      'p1: reached keycloak.example.com: TLS ok',
    ])
    await w.find('[data-test="env-cancel"]').trigger('click')
    expect(service.cancel).toHaveBeenCalledWith(7)
  })

  it('shows one short line per evidence row: the citation and the first 120 characters', async () => {
    const long = `[ok] me.account: ${'x'.repeat(200)}\n[fail] me.erpnext.user: second line`
    const evidence = [
      {
        id: 1,
        runId: 7,
        citation: 'access-check',
        kind: 'identity',
        excerpt: long,
        resolved: true,
      },
      { id: 2, runId: 7, citation: 'reach:erpnext', kind: 'net', excerpt: null, resolved: true },
    ]
    service.state.mockResolvedValue(
      state(run({ status: 'running', result: null, suggestions: [], evidence })),
    )
    const w = await mountPanel()
    expect(w.findAll('[data-test="env-evidence"]').map((e) => e.text())).toEqual([
      `access-check: ${long.slice(0, 120)}`,
      'reach:erpnext',
    ])
  })

  it('shows seven links with text labels and the findings, and no accept or reject', async () => {
    service.state.mockResolvedValue(state(run()))
    const w = await mountPanel()
    const chain = w.find('[data-test="env-chain"]').text()
    expect(chain).toContain('ERPNext permissions: Broken')
    expect(chain).toContain('SSO login: OK')
    expect(w.findAll('[data-test^="env-link-"]')).toHaveLength(7)
    const finding = w.find('[data-test="env-finding"]').text()
    expect(finding).toContain('No role reads Customer')
    expect(finding).toContain('Confirmed')
    expect(finding).toContain('Give the user the Sales User role.')
    expect(finding).toContain('Owner: ERPNext admin')
    expect(w.text()).not.toMatch(/accept|reject/i)
  })

  it('Copy writes the fix and records it as copied', async () => {
    service.state.mockResolvedValue(state(run()))
    const w = await mountPanel()
    await w.find('[data-test="env-copy-0"]').trigger('click')
    await flushPromises()
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('Give the user the Sales User role.')
    expect(service.copied).toHaveBeenCalledWith(701)
  })

  it('a follow-up starts with followUpOf', async () => {
    service.state.mockResolvedValue(state(run()))
    const w = await mountPanel()
    await w.find('[data-test="env-followup-input"]').setValue('  and the network? ')
    await w.find('[data-test="env-followup-send"]').trigger('click')
    expect(service.start).toHaveBeenCalledWith('env:me', false, {
      question: 'and the network?',
      followUpOf: 7,
    })
  })

  it('model-unavailable shows its reason and points to Check my access', async () => {
    service.state.mockResolvedValue(
      state(
        run({
          status: 'failed',
          errorClass: 'model-unavailable',
          errorDetail: 'no route for ADVISORS_MODEL',
          result: null,
          suggestions: [],
        }),
      ),
    )
    const w = await mountPanel()
    const text = w.find('[data-test="env-model-unavailable"]').text()
    expect(text).toContain('no route for ADVISORS_MODEL')
    expect(text).toContain('Check my access')
  })

  it('shows a refusal as the server wrote it', async () => {
    service.state.mockResolvedValue(state(null))
    service.start.mockRejectedValue(new Error('daily cap of 20 runs reached'))
    const w = await mountPanel()
    await w.find('[data-test="env-start"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-test="env-start-error"]').text()).toBe('daily cap of 20 runs reached')
  })

  it('Copy pairs the finding with the suggestion naming it, not the position', async () => {
    const base = run()
    const other = { ...base.suggestions[0], id: 999, claimIds: ['F9'] }
    const mine = { ...base.suggestions[0], id: 702, claimIds: ['F1'] }
    service.state.mockResolvedValue(state(run({ suggestions: [other, mine] })))
    const w = await mountPanel()
    await w.find('[data-test="env-copy-0"]').trigger('click')
    await flushPromises()
    expect(service.copied).toHaveBeenCalledWith(702)
  })

  it('Copy falls back to the position when no suggestion names the finding', async () => {
    const base = run()
    service.state.mockResolvedValue(
      state(run({ suggestions: [{ ...base.suggestions[0], id: 555, claimIds: [] }] })),
    )
    const w = await mountPanel()
    await w.find('[data-test="env-copy-0"]').trigger('click')
    await flushPromises()
    expect(service.copied).toHaveBeenCalledWith(555)
  })

  describe('unmounting and the opening question', () => {
    const liveRun = () => run({ status: 'running', result: null, suggestions: [] })

    it('an unmount during the first load starts nothing and polls no more', async () => {
      vi.useFakeTimers()
      let first!: (s: AdvisorState) => void
      service.state.mockReturnValueOnce(new Promise((r) => (first = r)))
      const w = mount(EnvInvestigatorPanel, {
        props: { initialQuestion: 'q' },
        global: { stubs },
      })
      w.unmount()
      first(state(null))
      await flushPromises()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(service.start).not.toHaveBeenCalled()
      expect(service.state).toHaveBeenCalledTimes(1)
    })

    it('an unmount while a run is live stops the polling', async () => {
      vi.useFakeTimers()
      service.state.mockResolvedValue(state(liveRun()))
      const w = await mountPanel()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(service.state).toHaveBeenCalledTimes(2)
      w.unmount()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(service.state).toHaveBeenCalledTimes(2)
    })

    it('a write finishing after the unmount does not read or poll again', async () => {
      vi.useFakeTimers()
      let done!: () => void
      service.start.mockReturnValueOnce(
        new Promise<{ runId: number }>((r) => (done = () => r({ runId: 8 }))),
      )
      service.state.mockResolvedValue(state(null))
      const w = await mountPanel()
      await w.find('[data-test="env-start"]').trigger('click')
      w.unmount()
      done()
      await flushPromises()
      await vi.advanceTimersByTimeAsync(20_000)
      expect(service.state).toHaveBeenCalledTimes(1)
    })

    it('an opening question while a run is live starts nothing and says so', async () => {
      service.state.mockResolvedValue(state(liveRun()))
      const w = await mountPanel({ initialQuestion: 'q' })
      expect(service.start).not.toHaveBeenCalled()
      expect(w.find('[data-test="env-already-running"]').exists()).toBe(true)
      w.unmount()
    })

    it('an opening question after a failed first load starts nothing and shows the error', async () => {
      service.state.mockRejectedValue(new Error('backend down'))
      const w = await mountPanel({ initialQuestion: 'q' })
      expect(service.start).not.toHaveBeenCalled()
      expect(w.find('[data-test="env-load-error"]').text()).toContain('backend down')
    })

    it('asks a question that arrives after the mount', async () => {
      service.state.mockResolvedValue(state(null))
      const w = await mountPanel()
      await w.setProps({ initialQuestion: 'me.erpnext: later' })
      await flushPromises()
      expect(service.start).toHaveBeenCalledWith('env:me', false, { question: 'me.erpnext: later' })
    })

    it('an unmount while a start is in flight does not leave the panel busy', async () => {
      service.start.mockReturnValueOnce(new Promise(() => {}))
      service.state.mockResolvedValue(state(null))
      const w = await mountPanel()
      await w.find('[data-test="env-start"]').trigger('click')
      const vm = w.vm as unknown as { busy: boolean }
      expect(vm.busy).toBe(true)
      w.unmount()
      expect(vm.busy).toBe(false)
    })
  })
})
