import { ElMessage } from 'element-plus'
import { useI18n } from '@/i18n/composable'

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

// Copies a text to the clipboard and says how that went: a failed copy used to be silent, with no
// toast and no copy, which reads as "copied".
export function useCopy() {
  const { t } = useI18n()

  /** Copies `text`; resolves true when it landed. `done` is the toast's key on success. */
  async function copy(text: string, done = 'workflow.copied'): Promise<boolean> {
    if (await writeClipboard(text)) {
      ElMessage.success(t(done))
      return true
    }
    ElMessage.error(t('common.clipboardUnavailable'))
    return false
  }

  return { copy }
}
