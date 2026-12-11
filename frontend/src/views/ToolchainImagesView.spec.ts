import { beforeEach, describe, expect, it, vi } from 'vitest'

const { t } = vi.hoisted(() => ({
  t: (k: string, vals?: Record<string, unknown>) =>
    vals ? `${k} ${Object.values(vals).join(' ')}` : k,
}))
vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    ElMessage: Object.assign(vi.fn(), {
      success: vi.fn(),
      error: vi.fn(),
      warning: vi.fn(),
      info: vi.fn(),
    }),
    ElMessageBox: { confirm: vi.fn(), alert: vi.fn(), prompt: vi.fn() },
  }
})
vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({ t, locale: 'en' }),
  ElMessage: { success: vi.fn(), error: vi.fn() },
}))

const startToolchainRun = vi.fn()
const fetchToolchainRun = vi.fn()
vi.mock('@/workflow/toolchainApi', () => ({
  startToolchainRun: (...a: unknown[]) => startToolchainRun(...a),
  fetchToolchainRun: (...a: unknown[]) => fetchToolchainRun(...a),
}))

import { flushPromises, mount } from '@vue/test-utils'
import { createMemoryHistory, createRouter } from 'vue-router'
import ToolchainImagesView from './ToolchainImagesView.vue'

const stubs = {
  AppPage: { template: '<div><slot name="header" /><slot /></div>' },
  ElCard: { template: '<div><slot /></div>' },
  ElAlert: { props: ['title'], template: '<div>{{ title }}</div>' },
  ElFormItem: { template: '<div><slot /></div>' },
  ElEmpty: { template: '<div />' },
  ElInput: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<input :value="modelValue" @input="$emit(\'update:modelValue\', $event.target.value)" />',
  },
  ElButton: {
    props: ['disabled'],
    template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
  },
  PageHeader: { template: '<div />' },
  // The picker is its own component with its own spec; here it just sets the repository.
  TicketRepoPicker: {
    props: ['modelValue'],
    emits: ['update:modelValue'],
    template:
      '<button data-test="pick" @click="$emit(\'update:modelValue\', \'g/app\')">' +
      '{{ modelValue }}</button>',
  },
}

async function mountView(query = '/toolchain-images') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/toolchain-images', component: { template: '<div />' } },
      { path: '/pipeline/runs/:id', name: 'pipeline-run', component: { template: '<div />' } },
    ],
  })
  await router.push(query)
  const w = mount(ToolchainImagesView, { global: { plugins: [router], stubs } })
  await flushPromises()
  return w
}

describe('ToolchainImagesView', () => {
  beforeEach(() => {
    startToolchainRun.mockReset()
    fetchToolchainRun.mockReset().mockResolvedValue({ run: null, binding: null })
  })

  it('cannot submit before a repository is picked', async () => {
    const w = await mountView()
    expect(w.find('[data-test="toolchain-submit"]').attributes('disabled')).toBeDefined()
  })

  it('posts the picked repository, ref and request, and links the created run', async () => {
    startToolchainRun.mockResolvedValue({ runId: 'r-7', created: true })
    fetchToolchainRun.mockResolvedValue({
      run: { runId: 'r-7', station: 'triage', state: 'active', ended: false },
      binding: { unreadable: 'configRepo.read is not bound' },
    })
    const w = await mountView()
    await w.find('[data-test="pick"]').trigger('click')
    await w.find('[data-test="toolchain-stack"]').setValue('node')
    await w.find('[data-test="toolchain-packages"]').setValue('git, make')
    await w.find('[data-test="toolchain-submit"]').trigger('click')
    await flushPromises()
    expect(startToolchainRun).toHaveBeenCalledWith({
      subjectRepo: 'g/app',
      ref: 'main',
      request: { stack: 'node', packages: ['git', 'make'] },
    })
    expect(w.find('[data-test="toolchain-run-link"]').attributes('href')).toBe('/pipeline/runs/r-7')
    expect(w.text()).toContain('toolchain.created')
    expect(w.text()).toContain('toolchain.bindingUnreadable')
  })

  it('shows the existing run when one is already active', async () => {
    startToolchainRun.mockResolvedValue({ runId: 'r-5', created: false })
    const w = await mountView('/toolchain-images?repo=g/app')
    await w.find('[data-test="toolchain-submit"]').trigger('click')
    await flushPromises()
    expect(startToolchainRun).toHaveBeenCalledWith({ subjectRepo: 'g/app', ref: 'main' })
    expect(w.text()).toContain('toolchain.existing')
    expect(w.find('[data-test="toolchain-run-link"]').attributes('href')).toBe('/pipeline/runs/r-5')
  })

  it('shows the failure when the request is refused', async () => {
    startToolchainRun.mockRejectedValue(new Error('no'))
    const w = await mountView('/toolchain-images?repo=g/app')
    await w.find('[data-test="toolchain-submit"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-test="toolchain-error"]').exists()).toBe(true)
  })

  it('clears an earlier failure when the repository changes', async () => {
    startToolchainRun.mockRejectedValue(new Error('no'))
    const w = await mountView('/toolchain-images?repo=g/other')
    await w.find('[data-test="toolchain-submit"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-test="toolchain-error"]').exists()).toBe(true)
    await w.find('[data-test="pick"]').trigger('click')
    await flushPromises()
    expect(w.find('[data-test="toolchain-error"]').exists()).toBe(false)
  })
})
