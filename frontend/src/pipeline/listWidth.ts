// The width of the ticket page's list column, which the reader drags (or moves with the arrow keys
// on the handle). Kept in the browser per viewer: it is a matter of taste and screen, not of the
// ticket data, and a page without it simply starts at the default.

export const LIST_MIN = 320
export const LIST_MAX = 760
export const LIST_DEFAULT = 580
// The details never get narrower than this, so the widest list depends on the window.
export const DETAIL_MIN = 440

const KEY = 'aiwb.pipelineTickets.listWidth'

/** The widest the list may be beside details of at least DETAIL_MIN in `available` pixels. */
export function maxListWidth(available: number): number {
  return Math.max(LIST_MIN, Math.min(LIST_MAX, available - DETAIL_MIN))
}

export function clampListWidth(width: number, available: number): number {
  if (!Number.isFinite(width)) return LIST_DEFAULT
  return Math.round(Math.max(LIST_MIN, Math.min(maxListWidth(available), width)))
}

/** The width this browser kept, or the default; storage that cannot be read reads as nothing kept. */
export function readListWidth(storage: Pick<Storage, 'getItem'> | null): number {
  try {
    const raw = Number(storage?.getItem(KEY))
    return raw > 0 ? raw : LIST_DEFAULT
  } catch {
    return LIST_DEFAULT
  }
}

/** Keep the width for the next visit; a browser that refuses storage keeps nothing, silently. */
export function saveListWidth(storage: Pick<Storage, 'setItem'> | null, width: number): void {
  try {
    storage?.setItem(KEY, String(Math.round(width)))
  } catch {
    // A private window or blocked site data: the width lasts for this visit only.
  }
}
