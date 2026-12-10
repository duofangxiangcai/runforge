import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({
    t: (k: string, p?: Record<string, unknown>) => (p ? `${k} ${JSON.stringify(p)}` : k),
    locale: 'en',
  }),
}))

vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ token: 'session-admin', isAdmin: true }),
}))

import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ProjectCopyDialog from './ProjectCopyDialog.vue'
import type { Project } from '@/stores/projects'

// Addendum 2026-11-05 "entering many repositories", E7: the dialog that copies a project.

const SOURCE: Project = {
  id: 3,
  key: 'alpha',
  name: 'Alpha',
  description: '',
  status: 'active',
  createdAt: '',
  createdBy: 'admin',
}

// Ui's form dialog closes after a submit unless the handler answers false.
const stubs = {
  ElDialog: {
    props: ['modelValue', 'formValue', 'onSubmit', 'title'],
    emits: ['update:modelValue'],
    template: `<div v-if="modelValue" data-test="form-dialog">
      <h4 data-test="title">{{ title }}</h4>
      <slot />
      <button data-test="submit" @click="submit" />
    </div>`,
    methods: {
      async submit(this: {
        onSubmit: (v: unknown) => unknown
        formValue: unknown
        $emit: (e: string, v: boolean) => void
      }) {
        if ((await this.onSubmit(this.formValue)) !== false) this.$emit('update:modelValue', false)
      },
    },
  },
  ElFormItem: { template: '<div><slot /></div>' },
  ElInput: {
    props: ['modelValue'],
    template:
      '<input v-bind="$attrs" :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  },
}

function stubFetch(handler: (url: string, init?: RequestInit) => { ok: boolean; body: unknown }) {
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    const r = handler(url, init)
    return {
      ok: r.ok,
      status: r.ok ? 200 : 409,
      text: async () => JSON.stringify(r.body),
    }
  })
  vi.stubGlobal('fetch', fn)
  return fn
}

const copied = { ...SOURCE, id: 9, key: 'alpha-2', name: 'Alpha two' }

async function opened() {
  const w = mount(ProjectCopyDialog, { global: { stubs } })
  ;(w.vm as unknown as { open: (p: Project) => void }).open(SOURCE)
  await flushPromises()
  return w
}

const key = (w: Awaited<ReturnType<typeof opened>>) => w.find('[data-test="copy-key"]')
const name = (w: Awaited<ReturnType<typeof opened>>) => w.find('[data-test="copy-name"]')

describe('ProjectCopyDialog', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.restoreAllMocks()
  })

  it('opens for a source with an empty key, a derived name, and says what the copy takes', async () => {
    const w = await opened()
    expect(w.find('[data-test="title"]').text()).toBe('projects.copy.title {"name":"Alpha"}')
    expect((key(w).element as HTMLInputElement).value).toBe('')
    expect((name(w).element as HTMLInputElement).value).toBe(
      'projects.copy.defaultName {"name":"Alpha"}',
    )
    expect(w.find('[data-test="copy-lead"]').text()).toBe('projects.copy.lead')
    expect(w.find('[data-test="copy-refusal"]').exists()).toBe(false)
  })

  it('copies under the trimmed key and name, emits the copy and closes', async () => {
    const fetchMock = stubFetch((_url, init) => ({
      ok: true,
      body: init?.method === 'POST' ? copied : [SOURCE, copied],
    }))
    const w = await opened()
    await key(w).setValue(' alpha-2 ')
    await name(w).setValue(' Alpha two ')
    await w.find('[data-test="submit"]').trigger('click')
    await flushPromises()
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/projects/3/copy')
    expect(JSON.parse(String(init?.body))).toEqual({ key: 'alpha-2', name: 'Alpha two' })
    expect(w.emitted('copied')).toEqual([[copied]])
    expect(w.find('[data-test="copy-dialog"]').exists()).toBe(false)
  })

  it('shows a refusal inside the dialog and stays open', async () => {
    stubFetch(() => ({ ok: false, body: { message: 'Project key already exists: alpha' } }))
    const w = await opened()
    await key(w).setValue('alpha')
    await w.find('[data-test="submit"]').trigger('click')
    await flushPromises()
    const refusal = w.find('[data-test="copy-refusal"]')
    expect(refusal.attributes('role')).toBe('alert')
    expect(refusal.text()).toContain('Project key already exists: alpha')
    expect(w.find('[data-test="copy-dialog"]').exists()).toBe(true)
    expect(w.emitted('copied')).toBeUndefined()
  })

  it('refuses a blank key or name without asking the server', async () => {
    const fetchMock = stubFetch(() => ({ ok: true, body: copied }))
    const w = await opened()
    await w.find('[data-test="submit"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-test="copy-refusal"]').text()).toContain('projects.copy.required')
    await key(w).setValue('alpha-2')
    await name(w).setValue('  ')
    await w.find('[data-test="submit"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-test="copy-refusal"]').text()).toContain('projects.copy.required')
    expect(fetchMock).not.toHaveBeenCalled()
    expect(w.find('[data-test="copy-dialog"]').exists()).toBe(true)
  })

  it('drops an answer that arrives after the dialog was opened again for another source', async () => {
    let answer: () => void = () => {}
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        const reply = (body: unknown) => ({
          ok: true,
          status: 200,
          text: async () => JSON.stringify(body),
        })
        return init?.method === 'POST'
          ? new Promise((r) => (answer = () => r(reply(copied))))
          : Promise.resolve(reply([SOURCE, copied]))
      }),
    )
    const w = await opened()
    await key(w).setValue('alpha-2')
    await w.find('[data-test="submit"]').trigger('click')
    ;(w.vm as unknown as { open: (p: Project) => void }).open({ ...SOURCE, name: 'Beta' })
    answer()
    await flushPromises()
    expect(w.emitted('copied')).toBeUndefined()
    expect(w.find('[data-test="copy-dialog"]').exists()).toBe(true)
    expect(w.find('[data-test="title"]').text()).toBe('projects.copy.title {"name":"Beta"}')
  })

  it('opens fresh again: the earlier key and refusal are gone', async () => {
    stubFetch(() => ({ ok: false, body: { message: 'taken' } }))
    const w = await opened()
    await key(w).setValue('alpha')
    await w.find('[data-test="submit"]').trigger('click')
    await flushPromises()
    ;(w.vm as unknown as { open: (p: Project) => void }).open({ ...SOURCE, name: 'Beta' })
    await flushPromises()
    expect((key(w).element as HTMLInputElement).value).toBe('')
    expect((name(w).element as HTMLInputElement).value).toBe(
      'projects.copy.defaultName {"name":"Beta"}',
    )
    expect(w.find('[data-test="copy-refusal"]').exists()).toBe(false)
  })
})
