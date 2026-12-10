import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  POPUP_DONE_MESSAGE,
  POPUP_GO_MESSAGE,
  endConnectPopup,
  markConnectPopup,
  openConnectPopup,
  requestConnectGo,
  watchPopup,
} from './popup'

const setOpener = (value: unknown) =>
  Object.defineProperty(window, 'opener', { value, configurable: true })

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  sessionStorage.clear()
  setOpener(null)
})

const message = (data: unknown, origin = window.location.origin, source: Window = window) =>
  window.dispatchEvent(new MessageEvent('message', { data, origin, source }))

const handlers = () => ({ onDone: vi.fn(), onGo: vi.fn() })

describe('openConnectPopup', () => {
  it('opens the start page of the connector in a named popup', () => {
    const open = vi.spyOn(window, 'open').mockReturnValue(window)
    expect(openConnectPopup('erpnext')).toBe(window)
    expect(open).toHaveBeenCalledWith(
      '/connectors/start?connector=erpnext',
      'connector-oauth',
      expect.stringContaining('popup'),
    )
  })

  it('is null when the browser blocks it or throws', () => {
    vi.spyOn(window, 'open').mockReturnValue(null)
    expect(openConnectPopup('erpnext')).toBeNull()
    vi.spyOn(window, 'open').mockImplementation(() => {
      throw new Error('blocked')
    })
    expect(openConnectPopup('erpnext')).toBeNull()
  })
})

describe('the popup side', () => {
  it('requestConnectGo asks the opener on this origin only, and is false without one', () => {
    expect(requestConnectGo()).toBe(false)
    const postMessage = vi.fn()
    setOpener({ postMessage })
    expect(requestConnectGo()).toBe(true)
    expect(postMessage).toHaveBeenCalledWith({ type: POPUP_GO_MESSAGE }, window.location.origin)
  })

  it('endConnectPopup tells the opener and closes a marked popup, once', () => {
    const postMessage = vi.fn()
    setOpener({ postMessage })
    const close = vi.spyOn(window, 'close').mockImplementation(() => undefined)
    markConnectPopup()
    expect(endConnectPopup()).toBe(true)
    expect(postMessage).toHaveBeenCalledWith({ type: POPUP_DONE_MESSAGE }, window.location.origin)
    expect(close).toHaveBeenCalledTimes(1)
    expect(endConnectPopup()).toBe(false)
  })

  it('endConnectPopup leaves an unmarked window or one without opener alone', () => {
    const close = vi.spyOn(window, 'close').mockImplementation(() => undefined)
    setOpener({ postMessage: vi.fn() })
    expect(endConnectPopup()).toBe(false)
    setOpener(null)
    markConnectPopup()
    expect(endConnectPopup()).toBe(false)
    expect(close).not.toHaveBeenCalled()
  })
})

describe('watchPopup', () => {
  it('ends once on the done message from this origin and this popup', () => {
    const h = handlers()
    watchPopup(window, h)
    message({ type: POPUP_DONE_MESSAGE })
    message({ type: POPUP_DONE_MESSAGE })
    expect(h.onDone).toHaveBeenCalledTimes(1)
  })

  it('passes the go message on until the flow ends', () => {
    const h = handlers()
    watchPopup(window, h)
    message({ type: POPUP_GO_MESSAGE })
    expect(h.onGo).toHaveBeenCalledTimes(1)
    message({ type: POPUP_DONE_MESSAGE })
    message({ type: POPUP_GO_MESSAGE })
    expect(h.onGo).toHaveBeenCalledTimes(1)
  })

  it('ignores another origin, another type, and another window', () => {
    const h = handlers()
    const stopOther = watchPopup({} as Window, h)
    message({ type: POPUP_DONE_MESSAGE }) // from `window`, not from that popup
    stopOther()
    const stop = watchPopup(window, h)
    message({ type: POPUP_DONE_MESSAGE }, 'https://evil.example')
    message({ type: POPUP_GO_MESSAGE }, 'https://evil.example')
    message({ type: 'something-else' })
    message(null)
    expect(h.onDone).not.toHaveBeenCalled()
    expect(h.onGo).not.toHaveBeenCalled()
    stop()
  })

  it('ends when the person closes the popup', () => {
    vi.useFakeTimers()
    const popup = { closed: false }
    const h = handlers()
    watchPopup(popup as Window, h)
    vi.advanceTimersByTime(1000)
    expect(h.onDone).not.toHaveBeenCalled()
    popup.closed = true
    vi.advanceTimersByTime(1200)
    expect(h.onDone).toHaveBeenCalledTimes(1)
  })

  it('a stopped watch never ends', () => {
    vi.useFakeTimers()
    const popup = { closed: false }
    const h = handlers()
    watchPopup(popup as Window, h)()
    popup.closed = true
    vi.advanceTimersByTime(1000)
    expect(h.onDone).not.toHaveBeenCalled()
  })
})
