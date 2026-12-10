import type { TabTarget } from './contract'
import { fallbackT, type T } from './translate'

// The per-tab connection-target seam (DESIGN-0022 §Frontend "connection-target seam"). Each tab carries
// `{ target, status }`; selecting a target (Mock FS | a profile) does **not** change the xterm UI or the
// tab model — only what the session connects to. These are pure reducers over the tab list so the store
// stays thin and the logic is unit-testable in isolation.

export type TabStatus =
  | 'idle' // a tab with no session yet (target not connected)
  | 'connecting'
  | 'connected'
  | 'host-key-mismatch'
  | 'over-limit'
  | 'idle-closed' // closed by the idle timeout
  | 'error'
  | 'closed'

export interface TerminalTab {
  id: string
  title: string
  target: TabTarget
  status: TabStatus
  sessionId?: string
  message?: string // error / refusal detail shown in the tab body
}

// A human label for a tab, given its target. Mock FS tabs use the localized mock label; a profile
// tab reads its label (or the localized generic server label when the profile has no label).
export function tabTitle(target: TabTarget, profileLabel?: string, t: T = fallbackT): string {
  return target === 'mock' ? t('terminal.tab.mock') : (profileLabel ?? t('terminal.tab.server'))
}

export function makeTab(
  id: string,
  target: TabTarget,
  profileLabel?: string,
  t: T = fallbackT,
): TerminalTab {
  return { id, title: tabTitle(target, profileLabel, t), target, status: 'idle' }
}

export function addTab(tabs: TerminalTab[], tab: TerminalTab): TerminalTab[] {
  return [...tabs, tab]
}

// Remove a tab; returns the new list and the id that should become active. Closing the active tab
// moves to its left neighbour (or '' when none is left); closing another tab, or an id that is not
// open (a double close), leaves the active tab where it is.
export function closeTab(
  tabs: TerminalTab[],
  id: string,
  activeId: string,
): { tabs: TerminalTab[]; nextActive: string } {
  const index = tabs.findIndex((t) => t.id === id)
  if (index === -1) return { tabs, nextActive: activeId }
  const remaining = tabs.filter((t) => t.id !== id)
  if (id !== activeId) return { tabs: remaining, nextActive: activeId }
  if (remaining.length === 0) return { tabs: remaining, nextActive: '' }
  const neighbour = remaining[Math.max(0, index - 1)]
  return { tabs: remaining, nextActive: neighbour.id }
}

export function patchTab(
  tabs: TerminalTab[],
  id: string,
  // `id` and `target` are fixed for a tab's life: renaming breaks lookups, re-targeting a live session
  // contradicts the seam above.
  patch: Partial<Omit<TerminalTab, 'id' | 'target'>>,
): TerminalTab[] {
  return tabs.map((t) => (t.id === id ? { ...t, ...patch } : t))
}

// The status a tab takes from a session-open error (keeps the view's error mapping pure).
export function statusForError(
  error: unknown,
  t: T = fallbackT,
): { status: TabStatus; message: string } {
  const name = (error as { name?: string })?.name
  const message = (error as { message?: string })?.message || t('terminal.connectionFailed')
  if (name === 'HostKeyMismatchError') return { status: 'host-key-mismatch', message }
  if (name === 'SessionLimitError') return { status: 'over-limit', message }
  return { status: 'error', message }
}
