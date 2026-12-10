import { computed } from 'vue'
import { useI18n } from '@/i18n/composable'
import { useSettingsStore } from '@/stores/settings'
import {
  defaultZoneForLocale,
  formatDate,
  formatDateTime,
  formatTime,
  type TimeZone,
} from '@/utils/datetime'

export function useTimeFormat() {
  const settings = useSettingsStore()
  const i18n = useI18n()
  const locale = computed(() => String(i18n.locale))
  const timezone = computed<TimeZone>(
    () => settings.explicitTimezone ?? defaultZoneForLocale(locale.value),
  )
  return {
    timezone,
    dateTime: (iso: string) => formatDateTime(iso, timezone.value, locale.value),
    time: (iso: string) => formatTime(iso, timezone.value, locale.value),
    date: (iso: string) => formatDate(iso, timezone.value, locale.value),
  }
}
