import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { t, message } = vi.hoisted(() => ({
  t: (k: string, vals?: Record<string, unknown>) =>
    vals ? `${k} ${Object.values(vals).join(' ')}` : k,
  message: { success: vi.fn(), error: vi.fn() },
}))
vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, ElMessage: Object.assign(vi.fn(), message) }
})
vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({ t, locale: 'en' }),
  ElMessage: message,
}))

import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '@/stores/auth'
import {
  useDependencyScanStore,
  type DependencyScanView,
  type ScanResult,
} from '@/stores/dependencyScan'
import { useProjectsStore, type ProjectRepositorySetView } from '@/stores/projects'
import DependencyScanDialog from './DependencyScanDialog.vue'

// The dependency scan dialog (design record 2026-11-04, §7).

// The project holds example/pca (write, the anchor) and example/bom (read), plus any `extra` (read).
function setView(extra: string[] = []): ProjectRepositorySetView {
  const row = (repo: string, role: 'write' | 'read', anchor = false) => ({
    repo,
    role,
    anchor,
    clone: null,
    note: '',
    addedBy: 'admin',
    addedAt: '',
  })
  const repositories = [
    row('example/pca', 'write', true),
    row('example/bom', 'read'),
    ...extra.map((r) => row(r, 'read')),
  ]
  return {
    set: {
      projectId: 4,
      key: 'sampleapp',
      name: 'SampleApp',
      status: 'active',
      settings: { repoCap: 3, intake: false, repoTickets: false },
      repositories,
      lines: [
        { line: 'default', label: 'Default', isDefault: true, refs: {} },
        { line: '7.10', label: '7.10', isDefault: false, refs: { 'example/pca': 'version/7.10' } },
      ],
    },
    anchor: 'example/pca',
    repositories: repositories.map((r) => ({ ...r, bound: true })),
    anchorFreeze: { held: false, runs: [] },
  }
}

const node = (project: string, treeParent: string | null) => ({
  project,
  root: treeParent === null,
  depth: treeParent === null ? 0 : 1,
  treeParent,
  expanded: true,
  outcome: 'ok',
  manifests: ['pom.xml'],
  produces: [],
  scm: [],
  externals:
    project === 'example/core'
      ? [
          {
            kind: 'dependency' as const,
            coordinate: 'com.x:jackson',
            path: 'pom.xml',
            section: 'dependencies',
          },
        ]
      : [],
  externalsTruncated: false,
  unresolved: [],
})

const result: ScanResult = {
  projectId: 4,
  line: '7.10',
  roots: [
    { project: 'example/pca', ref: 'version/7.10', refFrom: 'line', sha: 's', outcome: 'ok' },
  ],
  index: { listing: 'ok', listed: 3, unchanged: 0, read: 3, failed: [], truncated: false },
  indexedProjects: 3,
  tree: {
    nodes: [
      node('example/pca', null),
      node('example/core', 'example/pca'),
      node('example/psa', 'example/core'),
    ],
    edges: [
      {
        consumer: 'example/core',
        provider: 'example/psa',
        kind: 'dependency',
        evidence: [{ path: 'pom.xml', section: 'dependencies', coordinate: 'x:psa' }],
      },
      {
        consumer: 'example/pca',
        provider: 'example/core',
        kind: 'parent',
        evidence: [{ path: 'pom.xml', section: 'parent', coordinate: 'x:core' }],
      },
    ],
    truncated: { depth: false, nodes: false },
  },
}

const idle = (over: Partial<DependencyScanView> = {}): DependencyScanView => ({
  configured: true,
  state: 'idle',
  running: null,
  pending: null,
  last: null,
  ...over,
})

// A finished scan that ran for the project's set as `setView()` holds it (addendum 2026-11-05, E3).
const SET = ['example/bom', 'example/pca']
const done = (set: string[] = SET): DependencyScanView =>
  idle({
    last: {
      request: { projectId: 4, line: '7.10', roots: ['example/pca'], set },
      requestedBy: 'admin',
      startedAt: '2026-11-04T10:00:00.000Z',
      finishedAt: '2026-11-04T10:01:00.000Z',
      outcome: 'done',
      result,
    },
  })

const reply = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  text: async () => JSON.stringify(body),
})

const stubs = {
  ElOption: {
    props: ['label', 'value', 'disabled'],
    template: '<option :value="value" :disabled="disabled">{{ label ?? value }}</option>',
  },
  ElButton: {
    props: ['disabled', 'loading', 'color'],
    emits: ['click'],
    template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
  },
  ElDialog: {
    props: ['modelValue'],
    template: '<div v-if="modelValue" class="dialog"><slot name="header" /><slot /></div>',
  },
  ElAlert: { props: ['title'], template: '<div class="alert">{{ title }}<slot /></div>' },
  ElSelect: {
    props: ['modelValue', 'options', 'disabled'],
    emits: ['update:modelValue'],
    template:
      '<select :value="modelValue" :disabled="disabled" @change="$emit(\'update:modelValue\', $event.target.value)"><option v-for="o in options" :key="o.value" :value="o.value">{{ o.label }}</option><slot /></select>',
  },
  ElRadioGroup: {
    name: 'ElRadioGroup',
    props: ['modelValue', 'options'],
    emits: ['update:modelValue'],
    template:
      '<select class="role" :value="modelValue" @change="$emit(\'update:modelValue\', $event.target.value)"><option v-for="o in options" :key="o.value" :value="o.value">{{ o.label }}</option><slot /></select>',
  },
  ElRadioButton: { props: ['value'], template: '<option :value="value"><slot /></option>' },
  ElCheckboxGroup: {
    name: 'ElCheckbox',
    props: ['modelValue', 'options'],
    emits: ['update:modelValue'],
    template:
      '<span class="checkbox-group"><slot /><input v-for="o in options" :key="o.value" type="checkbox" :value="o.value" :checked="modelValue?.includes?.(o.value)" @change="$emit(\'update:modelValue\', Array.from($event.target.parentElement.querySelectorAll(\'input:checked\')).map((i) => i.value))" /></span>',
  },
  ElCheckbox: {
    props: ['modelValue', 'label', 'disabled'],
    emits: ['update:modelValue'],
    template:
      '<label><input type="checkbox" :checked="modelValue" :disabled="disabled" @change="$emit(\'update:modelValue\', $event.target.checked)" />{{ label }}<slot /></label>',
  },
}

let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  setActivePinia(createPinia())
  const auth = useAuthStore()
  auth.currentUser = { username: 'admin', name: 'A. Example', side: 'DE', role: 'Admin' }
  auth.token = 'session-admin'
  useProjectsStore().repositorySet = setView()
  message.success.mockClear()
  message.error.mockClear()
})

afterEach(() => vi.useRealTimers())

// A handler's answer other than 200: the status and the body.
class Refusal {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {}
}

// A handler may answer later (a promise), to hold a request in flight.
function route(handlers: Record<string, (init?: RequestInit) => unknown>) {
  fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`
    const handler = handlers[key]
    if (!handler) throw new Error(`unexpected ${key}`)
    const out = await handler(init)
    return out instanceof Refusal ? reply(out.body, out.status) : reply(out)
  })
  globalThis.fetch = fetchMock as unknown as typeof fetch
}

// A request held in flight until the test answers it.
function held<T>() {
  let answer: (value: T) => void = () => undefined
  const promise = new Promise<T>((resolve) => (answer = resolve))
  return { promise, answer }
}

const mountDialog = () =>
  mount(DependencyScanDialog, { props: { projectId: 4 }, global: { stubs } })

describe('DependencyScanDialog', () => {
  it('opens on the button, reads the status, and starts a scan on the chosen line', async () => {
    const posted: unknown[] = []
    route({
      'GET /api/projects/4/dependency-scan': () => done(),
      'POST /api/projects/4/dependency-scan': (init) => {
        posted.push(JSON.parse(String(init?.body)))
        return { ok: true, accepted: 'started', replaced: false, view: done() }
      },
    })
    const w = mountDialog()
    expect(w.find('.dialog').exists()).toBe(false)
    await w.get('[data-test="open-dependency-scan"]').trigger('click')
    await flushPromises()
    expect(posted).toEqual([])
    await w.get('[data-test="scan-line"]').setValue('7.10')
    await w.get('[data-test="scan-start"]').trigger('click')
    await flushPromises()
    // Every repository of the project as a start, write and read (addendum 2026-11-05, E3).
    expect(posted).toEqual([{ line: '7.10', roots: ['example/pca', 'example/bom'] }])
  })

  // Addendum 2026-11-05 "entering many repositories", E3: the scan follows the set.
  describe('the scan follows the set', () => {
    const runningHere = (): DependencyScanView =>
      idle({
        state: 'running',
        running: {
          projectId: 4,
          request: { projectId: 4, line: 'default', roots: ['example/pca'] },
          progress: { phase: 'index', done: 1, total: 4 },
        },
      })

    function scanRoutes(
      status: () => DependencyScanView,
      extra: Record<string, () => unknown> = {},
    ) {
      const posted: unknown[] = []
      route({
        'GET /api/projects/4/dependency-scan': status,
        'POST /api/projects/4/dependency-scan': (init) => {
          posted.push(JSON.parse(String(init?.body)))
          return { ok: true, accepted: 'started', replaced: false, view: runningHere() }
        },
        ...extra,
      })
      return posted
    }

    it('starts a scan by itself when the project has none, and shows its progress', async () => {
      let reads = 0
      const posted = scanRoutes(() => (reads++ === 0 ? idle() : runningHere()))
      const w = mountDialog()
      await w.get('[data-test="open-dependency-scan"]').trigger('click')
      await flushPromises()
      expect(posted).toEqual([{ line: 'default', roots: ['example/pca', 'example/bom'] }])
      expect(w.find('[data-test="scan-progress"]').exists()).toBe(true)
      w.unmount()
    })

    it('starts a scan by itself when the set changed since the last one', async () => {
      let reads = 0
      const posted = scanRoutes(() => (reads++ === 0 ? done(['example/pca']) : runningHere()))
      const w = mountDialog()
      await w.get('[data-test="open-dependency-scan"]').trigger('click')
      await flushPromises()
      expect(posted).toHaveLength(1)
      w.unmount()
    })

    it('shows the stored result and starts nothing when the set is unchanged', async () => {
      const posted = scanRoutes(() => done(['Example/PCA', 'example/bom']))
      const w = mountDialog()
      await w.get('[data-test="open-dependency-scan"]').trigger('click')
      await flushPromises()
      expect(posted).toEqual([])
      expect(w.find('[data-test="scan-list"]').exists()).toBe(true)
    })

    it('starts no second scan while one runs or waits for this project', async () => {
      vi.useFakeTimers()
      const waiting = (): DependencyScanView =>
        idle({ state: 'running', running: { projectId: 9 }, pending: { projectId: 4 } })
      for (const status of [runningHere, waiting]) {
        const posted = scanRoutes(status)
        const w = mountDialog()
        await w.get('[data-test="open-dependency-scan"]').trigger('click')
        await flushPromises()
        await vi.advanceTimersByTimeAsync(5000)
        expect(posted).toEqual([])
        w.unmount()
      }
    })

    it('waits while another project holds the slot, then starts once it is free', async () => {
      vi.useFakeTimers()
      let reads = 0
      const posted = scanRoutes(() =>
        reads++ < 2 ? idle({ state: 'running', running: { projectId: 9 } }) : idle(),
      )
      const w = mountDialog()
      await w.get('[data-test="open-dependency-scan"]').trigger('click')
      await flushPromises()
      expect(posted).toEqual([])
      await vi.advanceTimersByTimeAsync(1600)
      expect(posted).toEqual([])
      await vi.advanceTimersByTimeAsync(1600)
      expect(posted).toHaveLength(1)
      w.unmount()
    })

    it('starts the next scan after a save that added repositories, with them as roots', async () => {
      let added = false
      const posted = scanRoutes(() => done(), {
        'POST /api/projects/4/dependency-scan/save': () => {
          added = true
          return {
            ok: true,
            nodes: [{ repo: 'example/core', role: 'read', outcome: 'written' }],
            pairs: null,
          }
        },
        'GET /api/projects/4/repository-set': () => setView(added ? ['example/core'] : []),
      })
      const w = mountDialog()
      await w.get('[data-test="open-dependency-scan"]').trigger('click')
      await flushPromises()
      expect(posted).toEqual([])
      await w.get('[data-repo="example/core"] [data-test="pick"] input').setValue(true)
      await w.get('[data-test="scan-save"]').trigger('click')
      await flushPromises()
      // The next scan reads the line the last one ran on (7.10): the set still has it.
      expect(posted).toEqual([
        { line: '7.10', roots: ['example/pca', 'example/bom', 'example/core'] },
      ])
      w.unmount()
    })

    it('keeps the starts the admin unticked off after a save, and adds the new repository', async () => {
      let added = false
      const posted = scanRoutes(() => done(), {
        'POST /api/projects/4/dependency-scan/save': () => {
          added = true
          return { ok: true, nodes: [{ repo: 'example/core', role: 'read', outcome: 'written' }] }
        },
        'GET /api/projects/4/repository-set': () => setView(added ? ['example/core'] : []),
      })
      const w = mountDialog()
      await w.get('[data-test="open-dependency-scan"]').trigger('click')
      await flushPromises()
      w.getComponent({ name: 'ElCheckbox' }).vm.$emit('update:modelValue', ['example/pca'])
      await flushPromises()
      await w.get('[data-repo="example/core"] [data-test="pick"] input').setValue(true)
      await w.get('[data-test="scan-save"]').trigger('click')
      await flushPromises()
      expect(posted).toEqual([{ line: '7.10', roots: ['example/pca', 'example/core'] }])
      w.unmount()
    })

    it('keeps what the save refused in view while the scan it started runs', async () => {
      let added = false
      let started = false
      // The server's view of a running scan still carries the last finished one.
      const running = (): DependencyScanView => ({ ...runningHere(), last: done().last })
      const posted: unknown[] = []
      route({
        'GET /api/projects/4/dependency-scan': () => (started ? running() : done()),
        'POST /api/projects/4/dependency-scan': (init) => {
          posted.push(JSON.parse(String(init?.body)))
          started = true
          return { ok: true, accepted: 'started', replaced: false, view: running() }
        },
        'POST /api/projects/4/dependency-scan/save': () => {
          added = true
          return {
            ok: true,
            nodes: [
              { repo: 'example/core', role: 'read', outcome: 'written' },
              {
                repo: 'example/psa',
                role: 'write',
                outcome: 'refused',
                errors: [{ field: 'role', reason: 'example/psa has no active forge binding' }],
              },
            ],
            pairs: null,
          }
        },
        'GET /api/projects/4/repository-set': () => setView(added ? ['example/core'] : []),
      })
      const w = mountDialog()
      await w.get('[data-test="open-dependency-scan"]').trigger('click')
      await flushPromises()
      await w.get('[data-repo="example/core"] [data-test="pick"] input').setValue(true)
      await w.get('[data-repo="example/psa"] [data-test="pick"] input').setValue(true)
      await w.get('[data-test="scan-save"]').trigger('click')
      await flushPromises()
      expect(posted).toHaveLength(1)
      expect(w.find('[data-test="scan-progress"]').exists()).toBe(true)
      expect(w.get('[data-test="scan-refused"]').text()).toContain('no active forge binding')
      w.unmount()
    })

    it('decides after its own running scan when a save changed the set meanwhile', async () => {
      vi.useFakeTimers()
      let phase: 'running' | 'idle' = 'running'
      let added = false
      // The running scan was asked for before the save: it records the set without example/core.
      const running = (): DependencyScanView => ({ ...runningHere(), last: done().last })
      const posted = scanRoutes(() => (phase === 'running' ? running() : done()), {
        'POST /api/projects/4/dependency-scan/save': () => {
          added = true
          return { ok: true, nodes: [{ repo: 'example/core', role: 'read', outcome: 'written' }] }
        },
        'GET /api/projects/4/repository-set': () => setView(added ? ['example/core'] : []),
      })
      const w = mountDialog()
      await w.get('[data-test="open-dependency-scan"]').trigger('click')
      await flushPromises()
      await w.get('[data-repo="example/core"] [data-test="pick"] input').setValue(true)
      await w.get('[data-test="scan-save"]').trigger('click')
      await flushPromises()
      await vi.advanceTimersByTimeAsync(1600)
      expect(posted).toEqual([])
      phase = 'idle'
      await vi.advanceTimersByTimeAsync(1600)
      expect(posted).toEqual([
        { line: '7.10', roots: ['example/pca', 'example/bom', 'example/core'] },
      ])
      w.unmount()
    })

    it('starts nothing when GitLab is not configured', async () => {
      const posted = scanRoutes(() => idle({ configured: false }))
      const w = mountDialog()
      await w.get('[data-test="open-dependency-scan"]').trigger('click')
      await flushPromises()
      expect(posted).toEqual([])
      expect(w.find('[data-test="scan-not-configured"]').exists()).toBe(true)
    })

    it('shows a failed scan of the same set instead of running it again', async () => {
      const failed = (): DependencyScanView =>
        idle({
          last: {
            ...done().last!,
            outcome: 'failed',
            result: undefined,
            error: 'gitlab unreachable',
          },
        })
      const posted = scanRoutes(failed)
      const w = mountDialog()
      await w.get('[data-test="open-dependency-scan"]').trigger('click')
      await flushPromises()
      expect(posted).toEqual([])
      expect(w.get('[data-test="scan-failed"]').text()).toContain('gitlab unreachable')
    })

    it('reads the default line when the line of the last scan is gone', async () => {
      let reads = 0
      const gone = (): DependencyScanView => {
        const v = done(['example/pca'])
        v.last = { ...v.last!, request: { ...v.last!.request, line: '6.0' } }
        return v
      }
      const posted = scanRoutes(() => (reads++ === 0 ? gone() : runningHere()))
      const w = mountDialog()
      await w.get('[data-test="open-dependency-scan"]').trigger('click')
      await flushPromises()
      expect(posted).toEqual([{ line: 'default', roots: ['example/pca', 'example/bom'] }])
      w.unmount()
    })

    it('says it is starting while its own start is asked, and offers no second start', async () => {
      const post = held<unknown>()
      const posted: unknown[] = []
      route({
        'GET /api/projects/4/dependency-scan': () => idle(),
        'POST /api/projects/4/dependency-scan': (init) => {
          posted.push(JSON.parse(String(init?.body)))
          return post.promise
        },
      })
      const w = mountDialog()
      await w.get('[data-test="open-dependency-scan"]').trigger('click')
      await flushPromises()
      expect(posted).toHaveLength(1)
      expect(w.get('[data-test="scan-empty"]').text()).toBe('dependencyScan.starting')
      expect(w.get('[data-test="scan-start"]').attributes('disabled')).toBeDefined()
      post.answer({ ok: true, view: idle() })
      await flushPromises()
      w.unmount()
    })

    it('says the start failed instead of inviting a first scan', async () => {
      route({
        'GET /api/projects/4/dependency-scan': () => idle(),
        'POST /api/projects/4/dependency-scan': () => new Refusal(500, { message: 'boom' }),
      })
      const w = mountDialog()
      await w.get('[data-test="open-dependency-scan"]').trigger('click')
      await flushPromises()
      expect(w.get('[data-test="scan-empty"]').text()).toBe('dependencyScan.autoStartFailed')
      expect(message.error).toHaveBeenCalledWith('dependencyScan.startFailed: boom')
    })

    it('says the slot is taken when the server refuses the start as busy (409)', async () => {
      route({
        'GET /api/projects/4/dependency-scan': () => done(),
        'POST /api/projects/4/dependency-scan': () =>
          new Refusal(409, { message: 'scan: another project scan is waiting' }),
      })
      const w = mountDialog()
      await w.get('[data-test="open-dependency-scan"]').trigger('click')
      await flushPromises()
      await w.get('[data-test="scan-start"]').trigger('click')
      await flushPromises()
      expect(message.error).toHaveBeenCalledWith('dependencyScan.startBusy')
      expect(w.find('[data-test="scan-error"]').exists()).toBe(false)
    })

    it('starts once when "Scan again" is clicked while the opening read is in flight', async () => {
      const store = useDependencyScanStore()
      // The dialog was open before: the store still holds a scan of an older set.
      store.projectId = 4
      store.view = done(['example/pca'])
      const read = held<DependencyScanView>()
      const post = held<unknown>()
      const posted: unknown[] = []
      route({
        'GET /api/projects/4/dependency-scan': () => read.promise,
        'POST /api/projects/4/dependency-scan': (init) => {
          posted.push(JSON.parse(String(init?.body)))
          return post.promise
        },
      })
      const w = mountDialog()
      await w.get('[data-test="open-dependency-scan"]').trigger('click')
      await w.get('[data-test="scan-start"]').trigger('click')
      read.answer(done(['example/pca']))
      await flushPromises()
      expect(posted).toHaveLength(1)
      post.answer({ ok: true, view: runningHere() })
      await flushPromises()
      expect(posted).toHaveLength(1)
      w.unmount()
    })

    it('lets nothing land after it is unmounted with a save in flight', async () => {
      const save = held<unknown>()
      let added = false
      const posted = scanRoutes(() => done(), {
        'POST /api/projects/4/dependency-scan/save': () => save.promise,
        'GET /api/projects/4/repository-set': () => setView(added ? ['example/core'] : []),
      })
      const w = mountDialog()
      await w.get('[data-test="open-dependency-scan"]').trigger('click')
      await flushPromises()
      await w.get('[data-repo="example/core"] [data-test="pick"] input').setValue(true)
      await w.get('[data-test="scan-save"]').trigger('click')
      const calls = fetchMock.mock.calls.length
      w.unmount()
      added = true
      save.answer({ ok: true, nodes: [{ repo: 'example/core', role: 'read', outcome: 'written' }] })
      await flushPromises()
      expect(fetchMock.mock.calls.length).toBe(calls)
      expect(posted).toEqual([])
    })

    it('starts nothing after a save that added no repository', async () => {
      const posted = scanRoutes(() => done(), {
        'POST /api/projects/4/dependency-scan/save': () => ({
          ok: true,
          nodes: [{ repo: 'example/pca', role: 'write', outcome: 'unchanged' }],
          pairs: { ok: true, generation: 3 },
        }),
        'GET /api/projects/4/repository-set': () => setView(),
      })
      const w = mountDialog()
      await w.get('[data-test="open-dependency-scan"]').trigger('click')
      await flushPromises()
      await w.get('[data-test="scan-save"]').trigger('click')
      await flushPromises()
      expect(posted).toEqual([])
    })

    it('keeps the ticks of the previous result for the repositories the new one still offers', async () => {
      route({ 'GET /api/projects/4/dependency-scan': () => done() })
      const w = mountDialog()
      await w.get('[data-test="open-dependency-scan"]').trigger('click')
      await flushPromises()
      await w.get('[data-repo="example/core"] [data-test="pick"] input').setValue(true)
      await w.get('[data-repo="example/psa"] [data-test="pick"] input').setValue(true)
      await w.get('[data-repo="example/psa"] select.role').setValue('write')
      // The next scan finishes: example/core is no longer found, example/new is.
      const next = done()
      next.last = {
        ...next.last!,
        finishedAt: '2026-11-04T10:05:00.000Z',
        result: {
          ...result,
          tree: {
            ...result.tree,
            nodes: [
              node('example/pca', null),
              node('Example/PSA', 'example/pca'),
              node('example/new', 'example/pca'),
            ],
            edges: [],
          },
        },
      }
      useDependencyScanStore().view = next
      await flushPromises()
      const ticked = (repo: string) =>
        (w.get(`[data-repo="${repo}"] [data-test="pick"] input`).element as HTMLInputElement)
          .checked
      expect(['example/pca', 'Example/PSA', 'example/new'].map(ticked)).toEqual([true, true, false])
      expect(w.find('[data-repo="example/core"]').exists()).toBe(false)
      expect(
        (w.get('[data-repo="Example/PSA"] select.role').element as HTMLSelectElement).value,
      ).toBe('write')
    })
  })

  it('shows the progress of a running scan, polls it, and cancels it', async () => {
    vi.useFakeTimers()
    let reads = 0
    route({
      'GET /api/projects/4/dependency-scan': () => {
        reads++
        return idle({
          state: 'running',
          running: {
            projectId: 4,
            request: { projectId: 4, line: 'default', roots: ['example/pca'] },
            progress: { phase: 'index', done: 3, total: 12 },
          },
        })
      },
      'POST /api/projects/4/dependency-scan/cancel': () => ({
        ok: true,
        cancelled: true,
        droppedPending: false,
      }),
    })
    const w = mountDialog()
    await w.get('[data-test="open-dependency-scan"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-test="scan-progress"]').text()).toContain('dependencyScan.phase.index 3 12')
    await vi.advanceTimersByTimeAsync(1600)
    expect(reads).toBe(2)
    await w.get('[data-test="scan-cancel"]').trigger('click')
    await flushPromises()
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/projects/4/dependency-scan/cancel',
      expect.objectContaining({ method: 'POST' }),
    )
    expect(message.success).toHaveBeenCalledWith('dependencyScan.cancelled')
  })

  it('says when another project holds the scan slot, and offers no start', async () => {
    vi.useFakeTimers()
    route({
      'GET /api/projects/4/dependency-scan': () =>
        idle({ state: 'running', running: { projectId: 9 } }),
    })
    const w = mountDialog()
    await w.get('[data-test="open-dependency-scan"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-test="scan-busy"]').text()).toContain('9')
    expect(w.get('[data-test="scan-start"]').attributes('disabled')).toBeDefined()
    expect(w.find('[data-test="scan-progress"]').exists()).toBe(false)
    w.unmount()
  })

  it('lists the repositories with members ticked, edges as evidence and externals folded away', async () => {
    route({ 'GET /api/projects/4/dependency-scan': () => done() })
    const w = mountDialog()
    await w.get('[data-test="open-dependency-scan"]').trigger('click')
    await flushPromises()
    const ticked = (repo: string) =>
      (w.get(`[data-repo="${repo}"] [data-test="pick"] input`).element as HTMLInputElement).checked
    expect(['example/pca', 'example/core', 'example/psa'].map(ticked)).toEqual([true, false, false])
    const core = w.get('[data-repo="example/core"]')
    expect(core.text()).toContain('dependencyScan.kind.parent')
    expect(core.text()).toContain('x:core')
    expect(core.text()).toContain('dependencyScan.inFile pom.xml')
    // Externals are folded under their repository, never rows of their own.
    expect(core.get('[data-test="externals"] summary').text()).toBe('dependencyScan.externals 1')
    expect(core.get('[data-test="externals"]').text()).toContain('com.x:jackson')
    expect(w.find('[data-repo="com.x:jackson"]').exists()).toBe(false)
    // A member stays ticked: a save never removes it.
    expect(
      w.get('[data-repo="example/pca"] [data-test="pick"] input').attributes('disabled'),
    ).toBeDefined()
    expect(w.get('[data-test="scan-summary"]').text()).toContain('dependencyScan.summary 3 2')
  })

  it('names the namespaces it listed when no GitLab group is set', async () => {
    const view = done()
    view.last!.result!.index = {
      ...result.index,
      roots: ['jane.doe'],
      rootsFrom: 'namespaces',
    }
    route({ 'GET /api/projects/4/dependency-scan': () => view })
    const w = mountDialog()
    await w.get('[data-test="open-dependency-scan"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-test="scan-index"]').text()).toContain('dependencyScan.indexNamespaces')
    expect(w.get('[data-test="scan-index"]').text()).toContain('jane.doe')
    expect(w.find('[data-test="scan-index-gaps"]').exists()).toBe(false)
  })

  it('warns about a namespace it could not list, and does not name it as read', async () => {
    const view = done()
    view.last!.result!.index = {
      ...result.index,
      roots: ['jane.doe', 'ghost'],
      rootsFrom: 'namespaces',
      failedGroups: [{ group: 'ghost', reason: 'not-found' }],
    }
    route({ 'GET /api/projects/4/dependency-scan': () => view })
    const w = mountDialog()
    await w.get('[data-test="open-dependency-scan"]').trigger('click')
    await flushPromises()
    expect(w.get('[data-test="scan-index"]').text()).not.toContain('ghost')
    expect(w.get('[data-test="scan-failed-roots"]').text()).toContain('ghost (not-found)')
  })

  // Addendum 2026-11-05 "entering many repositories", E5: the list keeps its tree order and shows
  // each row's namespace as a muted prefix before the name.
  it('keeps the tree order and shows each namespace as a prefix before the name', async () => {
    route({ 'GET /api/projects/4/dependency-scan': () => done() })
    const w = mountDialog()
    await w.get('[data-test="open-dependency-scan"]').trigger('click')
    await flushPromises()
    const rows = w.findAll('[data-test="scan-list"] > li')
    expect(rows.map((r) => r.attributes('data-repo'))).toEqual([
      'example/pca',
      'example/core',
      'example/psa',
    ])
    const core = w.get('[data-repo="example/core"]')
    expect(core.get('[data-test="repo-namespace"]').text()).toBe('example/')
    expect(core.get('[data-test="repo-name"]').text()).toBe('core')
    // The path still reads as one, with no space between namespace and name.
    expect(core.get('.dscan__repo').text()).toBe('example/core')
  })

  it('shows no namespace prefix for a path without a slash', async () => {
    const view = done()
    // A copy: `result` is shared by every test.
    view.last = {
      ...view.last!,
      result: {
        ...result,
        tree: {
          ...result.tree,
          nodes: [node('example/pca', null), node('standalone', 'example/pca')],
          edges: [],
        },
      },
    }
    route({ 'GET /api/projects/4/dependency-scan': () => view })
    const w = mountDialog()
    await w.get('[data-test="open-dependency-scan"]').trigger('click')
    await flushPromises()
    const row = w.get('[data-repo="standalone"]')
    expect(row.find('[data-test="repo-namespace"]').exists()).toBe(false)
    expect(row.get('[data-test="repo-name"]').text()).toBe('standalone')
  })

  // Addendum 2026-11-05, E3: a member's role comes from the set; a role changed on the page while
  // the dialog keeps its ticks is not reverted by the next save.
  it('takes a member role changed in the set instead of the one its tick showed', async () => {
    route({ 'GET /api/projects/4/dependency-scan': () => done() })
    const w = mountDialog()
    await w.get('[data-test="open-dependency-scan"]').trigger('click')
    await flushPromises()
    const role = () =>
      (w.get('[data-repo="example/pca"] select.role').element as HTMLSelectElement).value
    expect(role()).toBe('write')
    const changed = setView()
    changed.set.repositories[0] = { ...changed.set.repositories[0], role: 'read' }
    useProjectsStore().repositorySet = changed
    await flushPromises()
    expect(role()).toBe('read')
  })

  it('keeps a role the admin changed in the dialog when a new scan finishes', async () => {
    route({ 'GET /api/projects/4/dependency-scan': () => done() })
    const w = mountDialog()
    await w.get('[data-test="open-dependency-scan"]').trigger('click')
    await flushPromises()
    await w.get('[data-repo="example/pca"] select.role').setValue('read')
    const next = done()
    next.last = { ...next.last!, finishedAt: '2026-11-04T10:09:00.000Z' }
    useDependencyScanStore().view = next
    await flushPromises()
    expect(
      (w.get('[data-repo="example/pca"] select.role').element as HTMLSelectElement).value,
    ).toBe('read')
  })

  it('keeps the ticks when a poll brings the same finished scan again', async () => {
    route({ 'GET /api/projects/4/dependency-scan': () => done() })
    const w = mountDialog()
    await w.get('[data-test="open-dependency-scan"]').trigger('click')
    await flushPromises()
    await w.get('[data-repo="example/core"] [data-test="pick"] input').setValue(true)
    useDependencyScanStore().view = done()
    await flushPromises()
    const core = w.get('[data-repo="example/core"] [data-test="pick"] input')
    expect((core.element as HTMLInputElement).checked).toBe(true)
  })

  it('saves the ticked repositories with their roles and the edges between them', async () => {
    const saved: unknown[] = []
    route({
      'GET /api/projects/4/dependency-scan': () => done(),
      'POST /api/projects/4/dependency-scan/save': (init) => {
        saved.push(JSON.parse(String(init?.body)))
        return {
          ok: true,
          nodes: [
            { repo: 'example/pca', role: 'write', outcome: 'unchanged' },
            {
              repo: 'example/core',
              role: 'write',
              outcome: 'refused',
              errors: [{ field: 'role', reason: 'example/core has no active forge binding' }],
            },
          ],
          pairs: { ok: true, generation: 12 },
        }
      },
      'GET /api/projects/4/repository-set': () => setView(),
    })
    const w = mountDialog()
    await w.get('[data-test="open-dependency-scan"]').trigger('click')
    await flushPromises()
    await w.get('[data-repo="example/core"] [data-test="pick"] input').setValue(true)
    await w.get('[data-repo="example/core"] select.role').setValue('write')
    await w.get('[data-test="scan-save"]').trigger('click')
    await flushPromises()
    expect(saved).toEqual([
      {
        nodes: [
          { repo: 'example/pca', role: 'write' },
          { repo: 'example/core', role: 'write' },
        ],
        edges: [{ consumer: 'example/pca', provider: 'example/core' }],
      },
    ])
    expect(w.get('[data-test="scan-refused"]').text()).toContain('no active forge binding')
    expect(message.success).toHaveBeenCalled()
  })

  // Addendum 2026-11-05 "entering many repositories", E6: one action ticks every offered row of a
  // chosen namespace, only rows the scan found, without asking the server.
  it('ticks every offered row of the chosen namespace, and only those', async () => {
    const view = done()
    view.last = {
      ...view.last!,
      result: {
        ...result,
        tree: {
          ...result.tree,
          nodes: [...result.tree.nodes, node('other/lib', 'example/core')],
        },
      },
    }
    route({ 'GET /api/projects/4/dependency-scan': () => view })
    const w = mountDialog()
    await w.get('[data-test="open-dependency-scan"]').trigger('click')
    await flushPromises()
    const calls = fetchMock.mock.calls.length
    const options = w.findAll('[data-test="scan-namespace"] option').map((o) => o.text())
    expect(options).toEqual(['example', 'other'])
    await w.get('[data-test="scan-namespace"]').setValue('example')
    await w.get('[data-test="scan-tick-namespace"]').trigger('click')
    const ticked = (repo: string) =>
      (w.get(`[data-repo="${repo}"] [data-test="pick"] input`).element as HTMLInputElement).checked
    expect(['example/pca', 'example/core', 'example/psa', 'other/lib'].map(ticked)).toEqual([
      true,
      true,
      true,
      false,
    ])
    expect(
      (w.get('[data-repo="example/core"] select.role').element as HTMLSelectElement).value,
    ).toBe('read')
    expect(fetchMock.mock.calls.length).toBe(calls)
  })

  // Addendum 2026-11-05, E6: an action on a row ticks every offered row that depends on it, direct
  // or transitive behind one switch, computed from the scan's edges without asking the server.
  it('ticks the rows that depend on a row, direct by default and transitive behind the switch', async () => {
    const view = done()
    view.last = {
      ...view.last!,
      result: {
        ...result,
        tree: {
          ...result.tree,
          nodes: [...result.tree.nodes, node('other/app', 'example/pca')],
          edges: [
            ...result.tree.edges,
            {
              consumer: 'other/app',
              provider: 'example/core',
              kind: 'dependency',
              evidence: [{ path: 'pom.xml', section: 'dependencies', coordinate: 'x:core' }],
            },
          ],
        },
      },
    }
    route({ 'GET /api/projects/4/dependency-scan': () => view })
    const w = mountDialog()
    await w.get('[data-test="open-dependency-scan"]').trigger('click')
    await flushPromises()
    const calls = fetchMock.mock.calls.length
    const ticked = (repo: string) =>
      (w.get(`[data-repo="${repo}"] [data-test="pick"] input`).element as HTMLInputElement).checked
    // A row nobody offered depends on has no such action.
    expect(w.find('[data-repo="other/app"] [data-test="tick-dependants"]').exists()).toBe(false)
    await w.get('[data-repo="example/psa"] [data-test="tick-dependants"]').trigger('click')
    expect(['example/core', 'other/app', 'example/psa'].map(ticked)).toEqual([true, false, false])
    expect(
      (w.get('[data-repo="example/core"] select.role').element as HTMLSelectElement).value,
    ).toBe('read')
    await w.get('[data-test="scan-dependants-transitive"] input').setValue(true)
    await w.get('[data-repo="example/psa"] [data-test="tick-dependants"]').trigger('click')
    expect(['example/core', 'other/app', 'example/psa'].map(ticked)).toEqual([true, true, false])
    expect(fetchMock.mock.calls.length).toBe(calls)
  })

  it('names the dependants button by its visible text and its repository', async () => {
    route({ 'GET /api/projects/4/dependency-scan': () => done() })
    const w = mountDialog()
    await w.get('[data-test="open-dependency-scan"]').trigger('click')
    await flushPromises()
    const button = w.get('[data-repo="example/psa"] [data-test="tick-dependants"]')
    expect(button.attributes('aria-label')).toBe('dependencyScan.tickDependantsOf 1 example/psa')
    expect(button.text()).toBe('dependencyScan.tickDependants 1')
  })

  it('clears the chosen namespace once it is no longer offered', async () => {
    const view = done()
    view.last = {
      ...view.last!,
      result: {
        ...result,
        tree: { ...result.tree, nodes: [...result.tree.nodes, node('other/lib', 'example/core')] },
      },
    }
    route({ 'GET /api/projects/4/dependency-scan': () => view })
    const w = mountDialog()
    await w.get('[data-test="open-dependency-scan"]').trigger('click')
    await flushPromises()
    await w.get('[data-test="scan-namespace"]').setValue('other')
    expect(w.get('[data-test="scan-tick-namespace"]').attributes('disabled')).toBeUndefined()
    // other/lib joins the set (a save): the namespace has nothing left to offer.
    useProjectsStore().repositorySet = setView(['other/lib'])
    await flushPromises()
    expect(w.findAll('[data-test="scan-namespace"] option').map((o) => o.text())).toEqual([
      'example',
    ])
    expect(w.get('[data-test="scan-tick-namespace"]').attributes('disabled')).toBeDefined()
  })

  it('saves no edges when the admin turns them off', async () => {
    const saved: { edges: unknown[] }[] = []
    route({
      'GET /api/projects/4/dependency-scan': () => done(),
      'POST /api/projects/4/dependency-scan/save': (init) => {
        saved.push(JSON.parse(String(init?.body)))
        return { ok: true, nodes: [], pairs: null }
      },
      'GET /api/projects/4/repository-set': () => setView(),
    })
    const w = mountDialog()
    await w.get('[data-test="open-dependency-scan"]').trigger('click')
    await flushPromises()
    await w.get('[data-repo="example/core"] [data-test="pick"] input').setValue(true)
    await w.get('[data-test="scan-save-edges"] input').setValue(false)
    await w.get('[data-test="scan-save"]').trigger('click')
    await flushPromises()
    expect(saved[0].edges).toEqual([])
  })
})
