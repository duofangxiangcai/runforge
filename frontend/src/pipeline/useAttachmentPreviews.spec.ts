import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { defineComponent, h, nextTick, ref, type Ref } from 'vue'
import { mount } from '@vue/test-utils'

const { store } = await vi.hoisted(async () => ({
  store: { downloadAttachment: vi.fn() },
}))
vi.mock('@/stores/relay', () => ({ useRelayStore: () => store }))

import type { Attachment, RelayTicket } from '@/relay/contract'
import { useAttachmentPreviews } from './useAttachmentPreviews'

function file(name: string, isImage = true): Attachment {
  return { name, fileName: `${name}.png`, size: 10, isImage, at: '' }
}

function ticket(over: Partial<RelayTicket> = {}): RelayTicket {
  return {
    id: 'DECN-7',
    source: 'erpnext',
    title: { en: '', de: '', zh: '' },
    description: '',
    direction: 'DE→CN',
    ticketType: 'Bug',
    status: 'Open',
    creator: '',
    requirementRef: '',
    repo: '',
    attachedDiagram: '',
    attachments: [],
    assignees: [],
    thread: [],
    comments: [],
    activity: [],
    linkedMrs: [],
    modified: '',
    modifiedUtc: '',
    ...over,
  }
}

// The composable registers an unmount hook, so it runs inside a component.
function host(tk: Ref<RelayTicket>) {
  let previews!: Ref<Record<string, string>>
  const w = mount(
    defineComponent({
      setup() {
        previews = useAttachmentPreviews(tk)
        return () => h('div')
      },
    }),
  )
  return { w, previews: () => previews.value }
}

let seq = 0
beforeEach(() => {
  seq = 0
  store.downloadAttachment.mockReset()
  store.downloadAttachment.mockResolvedValue(new Blob(['x']))
  URL.createObjectURL = vi.fn(() => `blob:${++seq}`)
  URL.revokeObjectURL = vi.fn()
})
afterEach(() => vi.restoreAllMocks())

describe('useAttachmentPreviews', () => {
  it('fetches the images of the ticket and of its comments, and nothing else', async () => {
    const tk = ref(
      ticket({
        attachments: [file('a'), file('doc', false)],
        comments: [
          {
            id: 'c1',
            author: '',
            authorName: '',
            text: '',
            at: '',
            pinned: false,
            attachments: [file('b')],
          },
        ],
      }),
    )
    const { previews } = host(tk)
    await flushPromises()
    expect(store.downloadAttachment.mock.calls).toEqual([
      ['DECN-7', 'a'],
      ['DECN-7', 'b'],
    ])
    expect(previews()).toEqual({ a: 'blob:1', b: 'blob:2' })
  })

  it('fetches an image that arrives later once, keeping the ones it holds', async () => {
    const tk = ref(ticket({ attachments: [file('a')] }))
    const { previews } = host(tk)
    await flushPromises()
    tk.value = ticket({ attachments: [file('a'), file('b')] })
    await nextTick()
    await flushPromises()
    expect(store.downloadAttachment).toHaveBeenCalledTimes(2)
    expect(previews()).toEqual({ a: 'blob:1', b: 'blob:2' })
  })

  it('leaves out an image that will not load', async () => {
    store.downloadAttachment.mockRejectedValueOnce(new Error('403'))
    const tk = ref(ticket({ attachments: [file('a'), file('b')] }))
    const { previews } = host(tk)
    await flushPromises()
    expect(previews()).toEqual({ b: 'blob:1' })
  })

  it('gives the object URLs back when the ticket closes', async () => {
    const tk = ref(ticket({ attachments: [file('a')] }))
    const { w } = host(tk)
    await flushPromises()
    w.unmount()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:1')
  })

  it('keeps no URL that arrives after the ticket closed', async () => {
    let resolve!: (b: Blob) => void
    store.downloadAttachment.mockReturnValueOnce(new Promise<Blob>((r) => (resolve = r)))
    const tk = ref(ticket({ attachments: [file('a')] }))
    const { w } = host(tk)
    w.unmount()
    resolve(new Blob(['x']))
    await flushPromises()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
  })
})
