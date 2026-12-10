import { afterAll, describe, expect, it, vi } from 'vitest'
import { defineComponent } from 'vue'
import { mount } from '@vue/test-utils'

// Guards for the shared test infrastructure in `src/test/setup.ts` and `vitest.config.ts`.
// Each test defines its own throwaway host component.
/* eslint-disable vue/one-component-per-file */

describe('globally registered components in tests', () => {
  it('resolves an ElButton tag the spec did not stub, without a Vue warning', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const Page = defineComponent({
      template: '<el-button data-x="1"><span class="cell">row</span></el-button>',
    })
    const w = mount(Page)
    const warnings = warn.mock.calls.map((c) => String(c[0]))
    warn.mockRestore()
    expect(warnings.filter((m) => m.includes('Failed to resolve component'))).toEqual([])
    expect(w.find('.cell').text()).toBe('row')
  })

  it('still lets a spec override the stand-in with its own stub', () => {
    const Page = defineComponent({ template: '<WorkTable />' })
    const w = mount(Page, { global: { stubs: { WorkTable: { template: '<em>own</em>' } } } })
    expect(w.find('em').text()).toBe('own')
  })
})

describe('global stubs are restored between tests', () => {
  const original = globalThis.fetch
  afterAll(() => expect(globalThis.fetch).toBe(original))

  it('stubs fetch in one test', () => {
    vi.stubGlobal('fetch', vi.fn())
    expect(globalThis.fetch).not.toBe(original)
  })

  it('sees the real fetch again in the next test', () => {
    expect(globalThis.fetch).toBe(original)
  })
})

describe('browser storage is empty at the start of every test', () => {
  it('writes both storages in one test', () => {
    sessionStorage.setItem('aiwb.session', '{"token":"t"}')
    localStorage.setItem('k', 'v')
  })

  it('finds both empty in the next test', () => {
    expect(sessionStorage.length).toBe(0)
    expect(localStorage.length).toBe(0)
  })
})
