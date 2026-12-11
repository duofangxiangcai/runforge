import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

function translate(k: string, params?: Record<string, unknown>): string {
  return params ? `${k} ${Object.values(params).join(' ')}` : k
}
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
  useI18n: () => ({ t: translate, locale: 'en' }),
  ElMessage: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}))

const { store } = vi.hoisted(() => ({ store: { postThread: vi.fn() } }))
vi.mock('@/stores/relay', () => ({ useRelayStore: () => store }))
vi.mock('@/stores/auth', () => ({
  useAuthStore: () => ({ currentUser: { username: 'wang', side: 'CN' } }),
}))

import type {
  RelayTicket,
  TicketActivity,
  TicketComment,
  TicketTranslation,
} from '@/relay/contract'
import TicketDeskComments from './TicketDeskComments.vue'

function comment(over: Partial<TicketComment>): TicketComment {
  return {
    id: 'c1',
    author: 'bob@example.com',
    authorName: 'B. Example',
    text: 'Ready for CN.',
    at: '2026-06-07 09:00:41',
    pinned: false,
    attachments: [],
    ...over,
  }
}

function change(over: Partial<TicketActivity> = {}): TicketActivity {
  return {
    id: 'a1',
    actor: 'Administrator',
    actorName: 'Administrator',
    action: 'set status to In Dev',
    at: '2026-06-07 10:00:00',
    bySystem: true,
    ...over,
  }
}

function ticket(comments: TicketComment[], activity: TicketActivity[] = []): RelayTicket {
  return { id: 'DECN-7', comments, activity } as unknown as RelayTicket
}

function mountComments(
  tk: RelayTicket,
  over: { translation?: TicketTranslation | null; loading?: boolean } = {},
) {
  return mount(TicketDeskComments, {
    props: { ticket: tk, loading: false, previews: {}, ...over },
    global: { stubs: { DraftTranslate: true } },
  })
}

const draft = (w: ReturnType<typeof mount>) =>
  w
    .findAllComponents({ name: 'ElInput' })
    .find((c) => c.find('[data-test="desk-comment-draft"]').exists())!

const picker = (w: ReturnType<typeof mount>) => w.findComponent({ name: 'ElUpload' })

beforeEach(() => {
  vi.clearAllMocks()
  store.postThread.mockResolvedValue({ ticket: {}, failedAttachments: [] })
})

describe('TicketDeskComments', () => {
  it('lists the comments with author, time to the minute and text', () => {
    const w = mountComments(ticket([comment({}), comment({ id: 'c2', text: 'Done.' })]))
    const items = w.findAll('.desk-comment')
    expect(items).toHaveLength(2)
    expect(items[0].text()).toContain('B. Example')
    expect(items[0].text()).toContain('2026-06-07 09:00')
    expect(items[0].text()).not.toContain('09:00:41')
    expect(items[1].text()).toContain('Done.')
  })

  it('says there are none yet', () => {
    const w = mountComments(ticket([]))
    expect(w.find('[data-test="desk-comments-none"]').exists()).toBe(true)
  })

  it('draws the changes between the comments, in the order they happened', () => {
    const w = mountComments(
      ticket(
        [comment({}), comment({ id: 'c2', at: '2026-06-08 08:00:00' })],
        [change({ at: '2026-06-07 10:00:00' })],
      ),
    )
    const kinds = w.findAll('li').map((li) => li.attributes('data-test'))
    expect(kinds).toEqual(['desk-comment', 'desk-change', 'desk-comment'])
    const row = w.get('[data-test="desk-change"]')
    expect(row.text()).toContain('set status to In Dev')
    expect(row.text()).toContain('pipelineTickets.comments.automatic')
  })

  it('hides the changes when the reader turns them off', async () => {
    const w = mountComments(ticket([comment({})], [change()]))
    await w.findComponent({ name: 'ElSwitch' }).vm.$emit('update:modelValue', false)
    expect(w.findAll('[data-test="desk-change"]')).toHaveLength(0)
    expect(w.findAll('[data-test="desk-comment"]')).toHaveLength(1)
  })

  it('offers no switch on a ticket without changes', () => {
    expect(
      mountComments(ticket([comment({})]))
        .find('[data-test="desk-show-changes"]')
        .exists(),
    ).toBe(false)
  })

  it('reads a comment in the language the ticket is read in, and as written without one', () => {
    const w = mountComments(ticket([comment({}), comment({ id: 'c2', text: 'Neu.' })]), {
      translation: { lang: 'de', title: '', description: '', comments: { c1: 'Bereit für CN.' } },
    })
    const items = w.findAll('.desk-comment__text').map((p) => p.text())
    expect(items).toEqual(['Bereit für CN.', 'Neu.'])
  })

  it('posts what was written as the signed-in user and clears the box', async () => {
    const w = mountComments(ticket([]))
    await draft(w).vm.$emit('update:modelValue', '  Looks good.  ')
    await w.get('[data-test="desk-comment-post"]').trigger('click')
    await flushPromises()
    expect(store.postThread).toHaveBeenCalledWith(
      {
        id: 'DECN-7',
        side: 'CN',
        author: 'wang',
        source: 'user',
        lang: 'en',
        text: 'Looks good.',
      },
      [],
    )
    expect(draft(w).props('modelValue')).toBe('')
  })

  it('posts the picked files with the comment, without the one taken off', async () => {
    const w = mountComments(ticket([]))
    const a = new File(['a'], 'a.png')
    const b = new File(['b'], 'b.log')
    await picker(w).vm.$emit('change', { raw: a })
    await picker(w).vm.$emit('change', { raw: b })
    expect(w.findAll('[data-test="desk-comment-file"]')).toHaveLength(2)
    await w.findAllComponents({ name: 'ElTag' })[0].vm.$emit('close')
    await draft(w).vm.$emit('update:modelValue', 'Log attached.')
    await w.get('[data-test="desk-comment-post"]').trigger('click')
    await flushPromises()
    expect(store.postThread.mock.calls[0][1]).toEqual([b])
    expect(w.findAll('[data-test="desk-comment-file"]')).toHaveLength(0)
  })

  it('names the files that did not make it, the comment itself being posted', async () => {
    const { ElMessage } = await import('element-plus')
    store.postThread.mockResolvedValueOnce({
      ticket: {},
      failedAttachments: [{ fileName: 'big.zip' }],
    })
    const w = mountComments(ticket([]))
    await draft(w).vm.$emit('update:modelValue', 'See zip.')
    await w.get('[data-test="desk-comment-post"]').trigger('click')
    await flushPromises()
    expect(ElMessage.warning).toHaveBeenCalledWith('pipelineTickets.comments.filesFailed big.zip')
  })

  it('keeps the draft and says why when the post is refused', async () => {
    const { ElMessage } = await import('element-plus')
    store.postThread.mockRejectedValueOnce(new Error('refused'))
    const w = mountComments(ticket([]))
    await draft(w).vm.$emit('update:modelValue', 'Looks good.')
    await w.get('[data-test="desk-comment-post"]').trigger('click')
    await flushPromises()
    expect(ElMessage.error).toHaveBeenCalledWith('refused')
    expect(draft(w).props('modelValue')).toBe('Looks good.')
  })

  it('posts on Ctrl+Enter and not on a plain Enter', async () => {
    const w = mountComments(ticket([]))
    await draft(w).vm.$emit('update:modelValue', 'Line')
    await w.get('.desk-comments__composer').trigger('keydown', { key: 'Enter' })
    expect(store.postThread).not.toHaveBeenCalled()
    await w.get('.desk-comments__composer').trigger('keydown', { key: 'Enter', ctrlKey: true })
    expect(store.postThread).toHaveBeenCalledTimes(1)
  })
})
