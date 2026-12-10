// Connect in a small window. The popup opens on this app's own start page
// (views/ConnectorStartView.vue: the system's logo and one button); the page that asked keeps the
// session, asks for the chain and, when the person clicks, sends the popup to the system's
// authorization page. Wherever the popup lands back on this origin, it tells its opener and closes
// (`endConnectPopup`, from the router guard), so the page that asked never moves.

/** The start page the popup opens on, `?connector=<id>`; a public route. */
export const POPUP_START_PATH = '/connectors/start'

/** Where a popup flow returns to (the chain's `returnTo`); a public route. */
export const POPUP_DONE_PATH = '/connectors/done'

/** Popup to opener: the flow ended (done, failed or abandoned on this origin). */
export const POPUP_DONE_MESSAGE = 'connector-oauth-done'

/** Popup to opener: the person clicked the button, go to the authorization page. */
export const POPUP_GO_MESSAGE = 'connector-oauth-go'

// Marks this window as a Connect popup. sessionStorage belongs to the window and its origin, so the
// mark survives the way through the system and the identity provider and is back when the popup is.
const POPUP_MARK = 'connector.popup'

const POLL_MS = 500

/**
 * Opens the popup on the start page. It must run inside the click handler, before any await: a
 * browser only lets a page open a window in direct answer to a click. Null when it was blocked.
 */
export function openConnectPopup(connector: string): Window | null {
  const url = `${POPUP_START_PATH}?connector=${encodeURIComponent(connector)}`
  try {
    return window.open(url, 'connector-oauth', 'popup,width=520,height=640') ?? null
  } catch {
    return null
  }
}

/** On the start page: this window is a Connect popup from here on. */
export function markConnectPopup(): void {
  try {
    sessionStorage.setItem(POPUP_MARK, '1')
  } catch {
    // Without storage the done page still ends the flow; only a stray landing would not.
  }
}

/** Asks the opener to start the authorization (the start page's button). False without one. */
export function requestConnectGo(): boolean {
  const opener = window.opener as Window | null
  if (!opener) return false
  opener.postMessage({ type: POPUP_GO_MESSAGE }, window.location.origin)
  return true
}

/**
 * In a marked popup that is back on this origin: tells the opener and closes. True when it did, so
 * the caller stops the navigation. Anything else (the main window, a popup without opener) is false.
 */
export function endConnectPopup(): boolean {
  let marked = false
  try {
    marked = sessionStorage.getItem(POPUP_MARK) === '1'
  } catch {
    marked = false
  }
  const opener = window.opener as Window | null
  if (!marked || !opener) return false
  try {
    sessionStorage.removeItem(POPUP_MARK)
  } catch {
    // The window closes anyway.
  }
  opener.postMessage({ type: POPUP_DONE_MESSAGE }, window.location.origin)
  window.close()
  return true
}

export interface PopupHandlers {
  /** The flow ended: the done message came, or the person closed the popup. Called once. */
  onDone: () => void
  /** The person clicked the start page's button. */
  onGo: () => void
}

/**
 * Listens to the popup until it ends and returns a stop function. Only a message from this origin
 * and from this popup counts.
 */
export function watchPopup(popup: Window, handlers: PopupHandlers): () => void {
  let stopped = false
  const stop = (): void => {
    if (stopped) return
    stopped = true
    window.removeEventListener('message', onMessage)
    clearInterval(timer)
  }
  const finish = (): void => {
    if (stopped) return
    stop()
    handlers.onDone()
  }
  function onMessage(e: MessageEvent): void {
    if (e.origin !== window.location.origin || e.source !== popup) return
    const type = (e.data as { type?: unknown } | null)?.type
    if (type === POPUP_DONE_MESSAGE) finish()
    else if (type === POPUP_GO_MESSAGE && !stopped) handlers.onGo()
  }
  window.addEventListener('message', onMessage)
  const timer = setInterval(() => {
    if (popup.closed) finish()
  }, POLL_MS)
  return stop
}
