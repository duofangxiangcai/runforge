import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('element-plus', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return {
    ...actual,
    ElMessage: Object.assign(vi.fn(), {
      success: vi.fn(),
      error: vi.fn(),
      warning: vi.fn(),
      info: vi.fn(),
    }),
    ElMessageBox: { confirm: vi.fn(), alert: vi.fn(), prompt: vi.fn() },
  }
})
vi.mock('@/i18n/composable', () => ({
  useI18n: () => ({ t: (k: string) => k }),
  ElMessage: { success: vi.fn(), error: vi.fn() },
}))

import { ElMessage } from 'element-plus'
import { useCopy } from './useCopy'

function setClipboard(value: unknown) {
  Object.defineProperty(navigator, 'clipboard', { value, configurable: true })
}

beforeEach(() => vi.clearAllMocks())
afterEach(() => setClipboard(undefined))

describe('useCopy', () => {
  it('copies the text and says so with the given key', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    setClipboard({ writeText })
    expect(await useCopy().copy('https://wb/pipeline/runs/7', 'runPage.linkCopied')).toBe(true)
    expect(writeText).toHaveBeenCalledWith('https://wb/pipeline/runs/7')
    expect(ElMessage.success).toHaveBeenCalledWith('runPage.linkCopied')
  })

  it('says the clipboard is unavailable outside a secure context', async () => {
    setClipboard(undefined)
    expect(await useCopy().copy('x')).toBe(false)
    expect(ElMessage.error).toHaveBeenCalledWith('common.clipboardUnavailable')
    expect(ElMessage.success).not.toHaveBeenCalled()
  })

  it('falls back to the copy command where the Clipboard API is missing (plain http)', async () => {
    setClipboard(undefined)
    const exec = vi.fn().mockReturnValue(true)
    Object.defineProperty(document, 'execCommand', { value: exec, configurable: true })
    try {
      expect(await useCopy().copy('report', 'diagnostics.copied')).toBe(true)
      expect(exec).toHaveBeenCalledWith('copy')
      expect(ElMessage.success).toHaveBeenCalledWith('diagnostics.copied')
      expect(document.querySelector('textarea')).toBeNull()
    } finally {
      Reflect.deleteProperty(document, 'execCommand')
    }
  })

  it('says so when the browser refuses the write', async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error('denied')) })
    expect(await useCopy().copy('x')).toBe(false)
    expect(ElMessage.error).toHaveBeenCalledWith('common.clipboardUnavailable')
  })
})
