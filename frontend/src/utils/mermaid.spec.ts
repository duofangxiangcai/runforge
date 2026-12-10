import { describe, expect, it, vi, beforeEach } from 'vitest'

const render = vi.fn()
vi.mock('mermaid', () => ({ default: { initialize: vi.fn(), render } }))

import { renderMermaid } from './mermaid'

describe('renderMermaid', () => {
  beforeEach(() => render.mockReset())

  it('never hands mermaid the same id twice, whatever id the caller passes', async () => {
    render.mockResolvedValue({ svg: '<svg />' })
    await renderMermaid('kb-mermaid', 'graph TD')
    await renderMermaid('kb-mermaid', 'graph TD')
    const [first, second] = render.mock.calls.map((c) => c[0] as string)
    expect(first).not.toBe(second)
    expect(first.startsWith('kb-mermaid-')).toBe(true)
  })

  it('removes the temporary nodes a failed render leaves in the body, then rethrows', async () => {
    render.mockImplementationOnce(async (id: string) => {
      for (const leftover of [id, `d${id}`]) {
        const el = document.createElement('div')
        el.id = leftover
        document.body.appendChild(el)
      }
      throw new Error('Parse error on line 1')
    })
    await expect(renderMermaid('kb-mermaid', 'graph ??')).rejects.toThrow('Parse error')
    expect(document.body.children).toHaveLength(0)
  })
})
