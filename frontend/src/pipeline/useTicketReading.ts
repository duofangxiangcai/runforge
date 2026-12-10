import { computed, ref, watch, type Ref } from 'vue'
import { ElMessage } from 'element-plus'
import { useI18n } from '@/i18n/composable'
import { LANGS, type Lang, type RelayTicket } from '@/relay/contract'
import { useRelayStore } from '@/stores/relay'
import { createRequestSequence } from '@/utils/asyncGuard'

// The language one ticket is read in. English is the stored text, so the common case costs no model
// call; German and Chinese are fetched on demand, and English again once another language was picked
// (a comment written in Chinese then reads in English).
//
// A translation is a snapshot: the store drops it whenever the ticket is written or read again. While
// the reader is in another language, a ticket that comes back replaced is translated again, so a
// status change does not knock the page back to the stored text. The server caches per piece of text,
// so only what changed costs a model call.
//
// Chinese is a reading language: a ticket is stored in English or German only, so nothing read in
// Chinese can be edited (`readingOnly`).
export function useTicketReading(ticket: Ref<RelayTicket>) {
  const store = useRelayStore()
  const { t } = useI18n()

  const readLang = ref<Lang>('en')
  // Whether what is read is a translation: the untouched ticket and one deliberately read in English
  // are the same language but not the same text.
  const translated = ref(false)
  const langOptions = LANGS.map((l) => ({ label: l.toUpperCase(), value: l }))

  // Only a rendering in the language picked: a request still in flight for another one, or one taken
  // before a write, is not what the reader asked for.
  const translation = computed(() => {
    const held = translated.value ? store.translations[ticket.value.id] : undefined
    return held?.lang === readLang.value ? held : null
  })
  const seq = createRequestSequence()
  const readingOnly = computed(() => translated.value && readLang.value === 'zh')

  async function pick(lang: Lang): Promise<void> {
    const before = readLang.value
    readLang.value = lang
    const token = seq.begin()
    if (lang === 'en' && !translated.value) return
    if (store.translations[ticket.value.id]?.lang === lang) {
      translated.value = true
      return
    }
    try {
      await store.translate(ticket.value.id, lang)
      if (!seq.isCurrent(token)) return
      translated.value = true
    } catch (e) {
      if (!seq.isCurrent(token)) return
      // The stored text, plainly, rather than a page claiming a language it does not show.
      readLang.value = translated.value ? before : 'en'
      ElMessage.error(e instanceof Error ? e.message : t('pipelineTickets.read.failed'))
    }
  }

  // Silent: whatever replaced the ticket has succeeded, and a failed re-read only means the page reads
  // as stored until the language is picked again.
  async function refresh(): Promise<void> {
    if (!translated.value || store.translations[ticket.value.id]?.lang === readLang.value) return
    const token = seq.begin()
    try {
      await store.translate(ticket.value.id, readLang.value)
    } catch {
      if (!seq.isCurrent(token)) return
      translated.value = false
      readLang.value = 'en'
    }
  }

  watch(ticket, () => void refresh())

  return { readLang, langOptions, translation, readingOnly, pick }
}
