import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { readStoredChoice, writeStoredChoice } from '@/utils/storedChoice'

/** What the person chose. `system` follows the operating system's light/dark setting. */
export type ThemePreference = 'light' | 'dark' | 'system'
/** What is on screen. */
export type Theme = 'light' | 'dark'

// The boot script in index.html repeats both literals: it applies the saved theme before the bundle
// loads, so a dark-mode user never sees a light first frame. theme.spec.ts runs it against the store.
export const THEME_STORAGE_KEY = 'workbench.theme'
/** The class on <html> that switches every token in styles/theme.css to its dark value. */
export const DARK_CLASS = 'dark'

const PREFERENCES: readonly ThemePreference[] = ['light', 'dark', 'system']

// Light until the person picks otherwise, `system` included: the pages are being reworked for the
// dark theme one at a time, and one not reworked yet should not turn dark on anyone unasked.
const DEFAULT_PREFERENCE: ThemePreference = 'light'

function applyTheme(theme: Theme) {
  const root = document.documentElement
  root.classList.toggle(DARK_CLASS, theme === 'dark')
  // Native controls (scrollbars, date pickers, autofill) follow this, not the class.
  root.style.colorScheme = theme
}

export const useThemeStore = defineStore('theme', () => {
  const preference = ref<ThemePreference>(
    readStoredChoice(THEME_STORAGE_KEY, PREFERENCES) ?? DEFAULT_PREFERENCE,
  )

  // jsdom and very old browsers have no matchMedia; for them `system` means light.
  const query =
    typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)')
      : null
  const systemDark = ref(query?.matches ?? false)
  // Neither listener is removed: the store lives as long as the page does.
  query?.addEventListener('change', (e) => {
    systemDark.value = e.matches
  })
  // A choice made in another tab of the app reaches this one through the shared storage key.
  window.addEventListener('storage', (e) => {
    if (e.key === THEME_STORAGE_KEY && PREFERENCES.includes(e.newValue as ThemePreference)) {
      preference.value = e.newValue as ThemePreference
    }
  })

  const theme = computed<Theme>(() => {
    if (preference.value !== 'system') return preference.value
    return systemDark.value ? 'dark' : 'light'
  })

  function setPreference(next: ThemePreference) {
    if (!PREFERENCES.includes(next)) return
    preference.value = next
    writeStoredChoice(THEME_STORAGE_KEY, next)
  }

  /** The one-click switch in the top bar: always lands on an explicit choice, never on `system`. */
  function toggle() {
    setPreference(theme.value === 'dark' ? 'light' : 'dark')
  }

  watch(theme, applyTheme, { immediate: true })

  return { preference, theme, setPreference, toggle }
})
