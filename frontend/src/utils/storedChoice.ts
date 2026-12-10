// A person's display choices (theme, time zone) live in localStorage, so they survive a reload on this
// device. Storage can be unavailable (a locked-down or private browser); the choice then simply lasts
// for this page load, which is why neither helper throws.

/** The stored value, if it is one of `choices`; null when absent, unknown or unreadable. */
export function readStoredChoice<T extends string>(key: string, choices: readonly T[]): T | null {
  try {
    const stored = localStorage.getItem(key)
    return (choices as readonly (string | null)[]).includes(stored) ? (stored as T) : null
  } catch (err) {
    console.warn(`Could not read the stored choice "${key}"; using the default`, err)
    return null
  }
}

export function writeStoredChoice(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch (err) {
    console.warn(`Could not store the choice "${key}"; it lasts until the page reloads`, err)
  }
}
