import { describe, expect, it, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const translateKey = (key: string, args?: Record<string, unknown>) =>
  args ? `${key}:${JSON.stringify(args)}` : key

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
  useI18n: () => ({ t: translateKey }),
  ElMessage: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}))

const DraftTranslate = (await import('./DraftTranslate.vue')).default
const { useRelayStore } = await import('@/stores/relay')

// The way in for an author who thinks in Chinese: type freely, press a language, read what came back,
// fix it, submit. What matters here is that the translation lands **in the boxes** — a rendering shown
// beside them would be one nobody had to look at before it was stored — and that every field travels
// in one call, so a title and its explanation cannot come back worded differently.
const stubs = {
  ElButton: {
    props: ['loading', 'disabled', 'size', 'type', 'title'],
    template: `<button :disabled="disabled"><slot /></button>`,
  },
  AppIcon: { props: ['name'], template: `<i />` },
  // The real dropdown renders its menu in a teleported overlay; the stub keeps the items in place so
  // a test can press one, and re-emits the item's command the way the library does.
  ElDropdown: {
    props: ['disabled'],
    emits: ['command'],
    template: `<div class="dropdown"><slot /><slot name="dropdown" /></div>`,
  },
  ElDropdownItem: {
    props: ['command', 'divided'],
    template: `<button class="dropdown-item" @click="$parent?.$emit('command', command)"><slot /></button>`,
  },
}

function mountControl(texts: Record<string, string>) {
  const wrapper = mount(DraftTranslate, {
    props: {
      texts,
      'onUpdate:texts': (next: Record<string, string>) => wrapper.setProps({ texts: next }),
    },
    global: { stubs, mocks: { $t: translateKey } },
  })
  return wrapper
}

describe('DraftTranslate', () => {
  let store: ReturnType<typeof useRelayStore>

  beforeEach(() => {
    setActivePinia(createPinia())
    store = useRelayStore()
    store.translateDraft = vi.fn(async (texts: Record<string, string>, lang: string) =>
      Object.fromEntries(Object.entries(texts).map(([k, v]) => [k, `${lang}:${v}`])),
    )
  })

  it('offers exactly the languages a ticket can be stored in', () => {
    const wrapper = mountControl({ comment: 'Η σύνδεση επιστρέφει 404' })
    expect(wrapper.find('.draft-translate__to--en').exists()).toBe(true)
    expect(wrapper.find('.draft-translate__to--de').exists()).toBe(true)
    expect(wrapper.findAll('.draft-translate__to')).toHaveLength(2)
  })

  it('puts the translation in the box, not beside it', async () => {
    const wrapper = mountControl({ comment: 'Η σύνδεση επιστρέφει 404' })
    await wrapper.find('.draft-translate__to--de').trigger('click')
    await Promise.resolve()

    expect(store.translateDraft).toHaveBeenCalledWith({ comment: 'Η σύνδεση επιστρέφει 404' }, 'de')
    expect(wrapper.emitted('update:texts')?.at(-1)).toEqual([
      { comment: 'de:Η σύνδεση επιστρέφει 404' },
    ])
  })

  // The create dialog's title and explanation are about the same thing. Two calls can render the same
  // term two ways, and a ticket whose heading and body disagree reads as two different asks.
  it('renders every field in one call', async () => {
    const wrapper = mountControl({
      'title.en': 'Η είσοδος δίνει 404',
      description: 'Συμβαίνει περιστασιακά',
    })
    await wrapper.find('.draft-translate__to--en').trigger('click')
    await Promise.resolve()

    expect(store.translateDraft).toHaveBeenCalledTimes(1)
    expect(wrapper.emitted('update:texts')?.at(-1)).toEqual([
      { 'title.en': 'en:Η είσοδος δίνει 404', description: 'en:Συμβαίνει περιστασιακά' },
    ])
  })

  // A field that was blank going in gets no answer back. Replacing the whole set with the reply would
  // silently drop it from the form.
  it('keeps a field the translator had nothing to say about', async () => {
    store.translateDraft = vi.fn(async () => ({ 'title.en': 'en:Η είσοδος δίνει 404' }))
    const wrapper = mountControl({ 'title.en': 'Η είσοδος δίνει 404', description: '' })
    await wrapper.find('.draft-translate__to--en').trigger('click')
    await Promise.resolve()

    expect(wrapper.emitted('update:texts')?.at(-1)).toEqual([
      { 'title.en': 'en:Η είσοδος δίνει 404', description: '' },
    ])
  })

  // A rendering the author dislikes is one press from being undone. Without this the only way back to
  // their own sentence is to retype it, and they have just watched it be replaced.
  it('puts the author’s own words back when the translation is undone', async () => {
    const wrapper = mountControl({ comment: 'Η σύνδεση επιστρέφει 404' })
    await wrapper.find('.draft-translate__to--en').trigger('click')
    await Promise.resolve()
    await wrapper.vm.$nextTick()

    await wrapper.find('.draft-translate__undo').trigger('click')
    expect(wrapper.emitted('update:texts')?.at(-1)).toEqual([
      { comment: 'Η σύνδεση επιστρέφει 404' },
    ])
  })

  // Undo restores "what was there before the translation". Once the author types over the result that
  // is no longer true, so the offer is withdrawn rather than left pointing at a stale string.
  it('withdraws the undo once the author types over the translation', async () => {
    const wrapper = mountControl({ comment: 'Η σύνδεση επιστρέφει 404' })
    await wrapper.find('.draft-translate__to--en').trigger('click')
    await Promise.resolve()
    await wrapper.vm.$nextTick()
    expect(wrapper.find('.draft-translate__undo').exists()).toBe(true)

    await wrapper.setProps({ texts: { comment: 'Login returns 404, rewritten by hand' } })
    expect(wrapper.find('.draft-translate__undo').exists()).toBe(false)
  })

  // It used to tint itself and change its tooltip while the boxes held Chinese. Where that refusal is
  // enforced — the reply's Send button, the create dialog's submit, the server — is unchanged; the
  // control itself is a quiet trigger that reads the same whatever language the draft is in.
  it('looks the same whatever language the draft is in', async () => {
    const wrapper = mountControl({ comment: 'Η σύνδεση επιστρέφει 404' })
    const before = wrapper.find('.draft-translate__trigger')
    expect(before.classes()).not.toContain('draft-translate__trigger--due')
    const title = before.attributes('title')

    await wrapper.setProps({ texts: { comment: 'Login returns 404' } })

    expect(wrapper.find('.draft-translate__trigger').attributes('title')).toBe(title)
  })

  it('cannot be pressed with nothing to translate', () => {
    const wrapper = mountControl({ comment: '   ' })
    expect(wrapper.find('.draft-translate__trigger').attributes('disabled')).toBeDefined()
  })

  // Nothing goes in the boxes when the model call fails: a half-applied translation leaves the author
  // looking at a mixture with no way to tell which half is theirs.
  it('leaves the draft alone when the translation fails', async () => {
    store.translateDraft = vi.fn(async () => {
      throw new Error('AI translation is not available')
    })
    const wrapper = mountControl({ comment: 'Η σύνδεση επιστρέφει 404' })
    await wrapper.find('.draft-translate__to--en').trigger('click')
    await Promise.resolve()

    expect(wrapper.emitted('update:texts')).toBeUndefined()
  })
})
