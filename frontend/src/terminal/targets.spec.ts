import { describe, expect, it } from 'vitest'
import { HostKeyMismatchError, SessionLimitError } from './contract'
import { addTab, closeTab, makeTab, patchTab, statusForError, tabTitle } from './targets'
import { fallbackT } from './translate'

describe('tab reducers', () => {
  it('titles a mock tab vs a profile tab', () => {
    expect(tabTitle('mock', undefined, fallbackT)).toBe(fallbackT('terminal.tab.mock'))
    expect(tabTitle('prof-1', 'Build 01', fallbackT)).toBe('Build 01')
    expect(tabTitle('prof-1', undefined, fallbackT)).toBe(fallbackT('terminal.tab.server'))
  })

  it('adds and patches tabs immutably', () => {
    let tabs = addTab([], makeTab('t1', 'mock'))
    expect(tabs).toHaveLength(1)
    expect(tabs[0].status).toBe('idle')
    tabs = patchTab(tabs, 't1', { status: 'connected', sessionId: 's1' })
    expect(tabs[0].status).toBe('connected')
    expect(tabs[0].sessionId).toBe('s1')
  })

  it('closes the active tab and picks the left neighbour as active', () => {
    const tabs = [makeTab('a', 'mock'), makeTab('b', 'mock'), makeTab('c', 'mock')]
    const r = closeTab(tabs, 'b', 'b')
    expect(r.tabs.map((t) => t.id)).toEqual(['a', 'c'])
    expect(r.nextActive).toBe('a')
  })

  it('closing the last tab leaves no active tab', () => {
    const r = closeTab([makeTab('only', 'mock')], 'only', 'only')
    expect(r.tabs).toHaveLength(0)
    expect(r.nextActive).toBe('')
  })

  it('closing a background tab keeps the active tab', () => {
    const tabs = [makeTab('a', 'mock'), makeTab('b', 'mock'), makeTab('c', 'mock')]
    const r = closeTab(tabs, 'c', 'a')
    expect(r.tabs.map((t) => t.id)).toEqual(['a', 'b'])
    expect(r.nextActive).toBe('a')
  })

  // A double close or a stale id closes nothing, so nothing should move.
  it('closing an id that is not open changes nothing', () => {
    const tabs = [makeTab('a', 'mock'), makeTab('b', 'mock')]
    const r = closeTab(tabs, 'gone', 'b')
    expect(r.tabs).toBe(tabs)
    expect(r.nextActive).toBe('b')
  })
})

describe('statusForError', () => {
  it('maps a host-key mismatch to the refusal status', () => {
    expect(statusForError(new HostKeyMismatchError('bad key')).status).toBe('host-key-mismatch')
  })
  it('maps a session-limit error to over-limit', () => {
    expect(statusForError(new SessionLimitError('too many')).status).toBe('over-limit')
  })
  it('maps anything else to a generic error', () => {
    expect(statusForError(new Error('boom')).status).toBe('error')
  })
  it('falls back to a readable message when the error message is empty', () => {
    expect(statusForError(new Error(''), fallbackT).message).toBe(
      fallbackT('terminal.connectionFailed'),
    )
  })
})
