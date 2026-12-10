import { setActivePinia, createPinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'
import bootHtml from '../../index.html?raw'
import { DARK_CLASS, THEME_STORAGE_KEY, useThemeStore } from './theme'

/** A controllable `prefers-color-scheme: dark` query; jsdom has no matchMedia of its own. */
function fakeSystemScheme(dark: boolean) {
  const listeners: ((e: { matches: boolean }) => void)[] = []
  const query = {
    matches: dark,
    addEventListener: (_: string, fn: (e: { matches: boolean }) => void) => listeners.push(fn),
  }
  vi.stubGlobal(
    'matchMedia',
    vi.fn(() => query),
  )
  return {
    change(next: boolean) {
      query.matches = next
      listeners.forEach((fn) => fn({ matches: next }))
    },
  }
}

const root = () => document.documentElement
const isDark = () => root().classList.contains(DARK_CLASS)

function resetDocument() {
  root().classList.remove(DARK_CLASS)
  root().style.colorScheme = ''
}

describe('theme store', () => {
  beforeEach(() => {
    localStorage.clear()
    resetDocument()
    setActivePinia(createPinia())
  })
  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
  })

  // Dark is a choice, not a default, until every page has been reworked for it.
  it('starts light when nothing is stored, even on a dark system', () => {
    fakeSystemScheme(true)
    const theme = useThemeStore()
    expect(theme.preference).toBe('light')
    expect(theme.theme).toBe('light')
  })

  it('follows the system scheme once the person picks "system"', () => {
    fakeSystemScheme(true)
    localStorage.setItem(THEME_STORAGE_KEY, 'system')
    expect(useThemeStore().theme).toBe('dark')
  })

  it('treats a system it cannot ask as light', () => {
    vi.stubGlobal('matchMedia', undefined)
    localStorage.setItem(THEME_STORAGE_KEY, 'system')
    expect(useThemeStore().theme).toBe('light')
  })

  it('hydrates a stored choice and ignores an unknown one', () => {
    fakeSystemScheme(false)
    localStorage.setItem(THEME_STORAGE_KEY, 'dark')
    expect(useThemeStore().theme).toBe('dark')

    setActivePinia(createPinia())
    localStorage.setItem(THEME_STORAGE_KEY, 'sepia')
    expect(useThemeStore().preference).toBe('light')
  })

  it('applies the theme to the document as soon as the store exists', () => {
    fakeSystemScheme(false)
    localStorage.setItem(THEME_STORAGE_KEY, 'dark')
    useThemeStore()
    expect(isDark()).toBe(true)
    expect(root().style.colorScheme).toBe('dark')
  })

  it('persists a choice and switches the document over', async () => {
    fakeSystemScheme(false)
    const theme = useThemeStore()
    theme.setPreference('dark')
    await nextTick()
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBe('dark')
    expect(isDark()).toBe(true)

    theme.setPreference('light')
    await nextTick()
    expect(isDark()).toBe(false)
    expect(root().style.colorScheme).toBe('light')
  })

  it('rejects a preference it does not know', () => {
    fakeSystemScheme(false)
    const theme = useThemeStore()
    theme.setPreference('sepia' as never)
    expect(theme.preference).toBe('light')
    expect(localStorage.getItem(THEME_STORAGE_KEY)).toBeNull()
  })

  it('toggles to the opposite of what is on screen, as an explicit choice', () => {
    fakeSystemScheme(true)
    localStorage.setItem(THEME_STORAGE_KEY, 'system')
    const theme = useThemeStore()
    theme.toggle()
    expect(theme.preference).toBe('light')
    theme.toggle()
    expect(theme.preference).toBe('dark')
  })

  it('tracks a system scheme change only while the preference is system', async () => {
    const system = fakeSystemScheme(false)
    localStorage.setItem(THEME_STORAGE_KEY, 'system')
    const theme = useThemeStore()
    system.change(true)
    await nextTick()
    expect(theme.theme).toBe('dark')
    expect(isDark()).toBe(true)

    theme.setPreference('light')
    system.change(false)
    system.change(true)
    expect(theme.theme).toBe('light')
  })

  // Another tab of the app changing the theme writes the shared storage key; this tab follows.
  it('follows a choice made in another tab', async () => {
    fakeSystemScheme(false)
    const theme = useThemeStore()
    window.dispatchEvent(new StorageEvent('storage', { key: THEME_STORAGE_KEY, newValue: 'dark' }))
    await nextTick()
    expect(theme.preference).toBe('dark')
    expect(isDark()).toBe(true)

    window.dispatchEvent(new StorageEvent('storage', { key: 'other', newValue: 'light' }))
    window.dispatchEvent(new StorageEvent('storage', { key: THEME_STORAGE_KEY, newValue: 'sepia' }))
    expect(theme.preference).toBe('dark')
  })

  it('keeps working when storage is unavailable', () => {
    fakeSystemScheme(false)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied')
    })
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied')
    })
    const theme = useThemeStore()
    expect(theme.preference).toBe('light')
    theme.setPreference('dark')
    expect(theme.theme).toBe('dark')
  })
})

// The boot script in index.html applies the saved theme before the bundle loads, so a dark-mode user
// never sees a light first frame. It cannot import the store, so it is run here on its own and has
// to reach the same verdict as the store for every stored value.
describe('index.html theme boot script', () => {
  const script = /<script>([\s\S]*?)<\/script>/.exec(bootHtml)?.[1] ?? ''
  const runBootScript = () => new Function(script)()

  beforeEach(() => {
    localStorage.clear()
    resetDocument()
  })
  afterEach(() => {
    vi.restoreAllMocks()
    localStorage.clear()
    resetDocument()
  })

  it('is there to run', () => {
    expect(script).toContain(THEME_STORAGE_KEY)
  })

  it.each([
    // stored, system dark, expected dark
    [null, true, false],
    ['light', true, false],
    ['dark', false, true],
    ['system', true, true],
    ['system', false, false],
    ['sepia', true, false],
  ])('stored %s with a dark system %s: dark is %s', (stored, systemDark, expected) => {
    fakeSystemScheme(systemDark)
    if (stored) localStorage.setItem(THEME_STORAGE_KEY, stored)
    runBootScript()
    expect(isDark()).toBe(expected)

    // The store, starting from the same storage, agrees.
    setActivePinia(createPinia())
    expect(useThemeStore().theme === 'dark').toBe(expected)
  })

  it('leaves the page light when storage is unavailable', () => {
    fakeSystemScheme(true)
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied')
    })
    expect(runBootScript).not.toThrow()
    expect(isDark()).toBe(false)
  })
})
