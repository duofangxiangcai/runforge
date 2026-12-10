import { describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'

function translate(k: string, params?: Record<string, unknown>): string {
  return params ? `${k} ${Object.values(params).join(' ')}` : k
}
vi.mock('@/i18n/composable', () => ({ useI18n: () => ({ t: translate, locale: 'en' }) }))

import type { Attachment } from '@/relay/contract'
import TicketFiles from './TicketFiles.vue'

function file(name: string, isImage: boolean): Attachment {
  return { name, fileName: `${name}.${isImage ? 'png' : 'log'}`, size: 2048, isImage, at: '' }
}

const FILES = [file('shot', true), file('trace', false)]

describe('TicketFiles', () => {
  it('holds a tile for an image before its thumbnail has arrived', () => {
    const w = mount(TicketFiles, { props: { files: FILES, previews: {} } })
    const tiles = w.findAll('[data-test="ticket-file-image"]')
    expect(tiles).toHaveLength(1)
    expect(tiles[0].find('.ticket-files__placeholder').exists()).toBe(true)
    expect(w.findComponent({ name: 'ElImage' }).exists()).toBe(false)
  })

  it('shows the thumbnail in the same tile once it is there', () => {
    const w = mount(TicketFiles, { props: { files: FILES, previews: { shot: 'blob:1' } } })
    const image = w.findComponent({ name: 'ElImage' })
    expect(image.props('src')).toBe('blob:1')
    expect(w.findAll('[data-test="ticket-file-image"]')).toHaveLength(1)
  })

  it('downloads any file by its name, an image included', async () => {
    const w = mount(TicketFiles, { props: { files: FILES, previews: {} } })
    const buttons = w.findAllComponents({ name: 'ElButton' })
    expect(buttons.map((b) => b.text())).toEqual(['shot.png', expect.stringContaining('trace.log')])
    await buttons[0].trigger('click')
    await buttons[1].trigger('click')
    expect(w.emitted('download')).toEqual([[FILES[0]], [FILES[1]]])
  })
})
