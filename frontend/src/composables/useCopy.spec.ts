import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { writeClipboard } from './useCopy'

function setClipboard(value: unknown) {
  Object.defineProperty(navigator, 'clipboard', { value, configurable: true })
}

beforeEach(() => vi.clearAllMocks())
afterEach(() => setClipboard(undefined))

describe('writeClipboard', () => {
  it('writes the text through the Clipboard API', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined)
    setClipboard({ writeText })
    expect(await writeClipboard('https://wb/pipeline/runs/7')).toBe(true)
    expect(writeText).toHaveBeenCalledWith('https://wb/pipeline/runs/7')
  })

  it('is false outside a secure context with no copy command to fall back on', async () => {
    setClipboard(undefined)
    expect(await writeClipboard('x')).toBe(false)
  })

  it('falls back to the copy command where the Clipboard API is missing (plain http)', async () => {
    setClipboard(undefined)
    const exec = vi.fn().mockReturnValue(true)
    Object.defineProperty(document, 'execCommand', { value: exec, configurable: true })
    try {
      expect(await writeClipboard('report')).toBe(true)
      expect(exec).toHaveBeenCalledWith('copy')
      expect(document.querySelector('textarea')).toBeNull()
    } finally {
      Reflect.deleteProperty(document, 'execCommand')
    }
  })

  it('is false when the browser refuses the write', async () => {
    setClipboard({ writeText: vi.fn().mockRejectedValue(new Error('denied')) })
    expect(await writeClipboard('x')).toBe(false)
  })
})
