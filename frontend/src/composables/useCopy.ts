/**
 * Writes `text` to the clipboard; false when nothing took it. The Clipboard API is missing outside a
 * secure context (a plain-http deployment such as a lab cluster) and `writeText` can be refused (no
 * focus, a denied permission); both fall back to the legacy copy command on a hidden textarea.
 */
export async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // refused: the legacy path below may still work
  }
  // ponytail: execCommand is deprecated, but it is the only copy a plain-http page has.
  if (typeof document.execCommand !== 'function') return false
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.appendChild(area)
  area.select()
  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    area.remove()
  }
}
