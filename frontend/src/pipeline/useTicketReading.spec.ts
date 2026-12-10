import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { nextTick, ref } from 'vue'

function translate(k: string, params?: Record<string, unknown>): string {
  return params ? `${k} ${Object.values(params).join(' ')}` : k
}
const { store, message } = await vi.hoisted(async () => {
  const { reactive } = await import('vue')
  return {
    store: reactive({
      translations: {} as Record<string, unknown>,
      translate: vi.fn(),
    }),
    message: { error: vi.fn() },
  }
})
vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, ElMessage: Object.assign(vi.fn(), message) }
})
vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({ t: translate, locale: 'en' }),
  ElMessage: message,
}))
vi.mock('@/stores/relay', () => ({ useRelayStore: () => store }))

import type { Lang, RelayTicket, TicketTranslation } from '@/relay/contract'
import { useTicketReading } from './useTicketReading'

function ticket(over: Partial<RelayTicket> = {}): RelayTicket {
  return {
    id: 'DECN-7',
    source: 'erpnext',
    title: { en: 'Export crashes', de: '', zh: '' },
    description: '<p>It crashes.</p>',
    direction: 'DE→CN',
    ticketType: 'Bug',
    status: 'Open',
    creator: '',
    requirementRef: '',
    repo: '',
    attachedDiagram: '',
    attachments: [],
    assignees: [],
    thread: [],
    comments: [],
    activity: [],
    linkedMrs: [],
    modified: '',
    modifiedUtc: '',
    ...over,
  }
}

function rendering(lang: Lang): TicketTranslation {
  return {
    lang,
    title: `title ${lang}`,
    description: `description ${lang}`,
    comments: { c1: lang },
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  store.translations = {}
  store.translate.mockImplementation(async (id: string, lang: Lang) => {
    store.translations[id] = rendering(lang)
  })
})

describe('useTicketReading', () => {
  it('reads the ticket as stored until a language is picked', () => {
    const reading = useTicketReading(ref(ticket()))
    expect(reading.readLang.value).toBe('en')
    expect(reading.translation.value).toBeNull()
    expect(reading.readingOnly.value).toBe(false)
  })

  it('fetches the picked language and shows it', async () => {
    const reading = useTicketReading(ref(ticket()))
    await reading.pick('de')
    expect(store.translate).toHaveBeenCalledWith('DECN-7', 'de')
    expect(reading.readLang.value).toBe('de')
    expect(reading.translation.value?.title).toBe('title de')
  })

  it('shows the language picked last, whichever answer comes back last', async () => {
    let finishDe!: () => void
    store.translate.mockImplementationOnce(
      (id: string, lang: Lang) =>
        new Promise<void>((r) => {
          finishDe = () => {
            store.translations[id] = rendering(lang)
            r()
          }
        }),
    )
    const reading = useTicketReading(ref(ticket()))
    const de = reading.pick('de')
    await reading.pick('zh')
    finishDe()
    await de
    expect(reading.readLang.value).toBe('zh')
    expect(reading.translation.value).toBeNull()
  })

  it('takes nothing from the server for the stored English', async () => {
    const reading = useTicketReading(ref(ticket()))
    await reading.pick('en')
    expect(store.translate).not.toHaveBeenCalled()
  })

  it('makes a Chinese reading read-only: there is nowhere to save Chinese', async () => {
    const reading = useTicketReading(ref(ticket()))
    await reading.pick('zh')
    expect(reading.readingOnly.value).toBe(true)
  })

  it('stays on the stored text and says why when the translation fails', async () => {
    store.translate.mockRejectedValueOnce(new Error('No model'))
    const reading = useTicketReading(ref(ticket()))
    await reading.pick('de')
    expect(reading.readLang.value).toBe('en')
    expect(reading.translation.value).toBeNull()
    expect(message.error).toHaveBeenCalledWith('No model')
  })

  it('translates again when a write replaces the ticket and drops the rendering', async () => {
    const tk = ref(ticket())
    const reading = useTicketReading(tk)
    await reading.pick('de')
    store.translations = {}
    tk.value = ticket({ status: 'In Dev' })
    await nextTick()
    await flushPromises()
    expect(store.translate).toHaveBeenCalledTimes(2)
    expect(reading.translation.value?.title).toBe('title de')
  })

  it('leaves an untranslated ticket alone when it is replaced', async () => {
    const tk = ref(ticket())
    useTicketReading(tk)
    tk.value = ticket({ status: 'In Dev' })
    await nextTick()
    expect(store.translate).not.toHaveBeenCalled()
  })
})
