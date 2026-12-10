import { HARNESS_ESCALATION_IDENTITY, HdTicketCommentAdapter } from './hd-ticket-comment.adapter'

// The adapter has no Frappe client of its own any more: every source's comment goes through
// `RelayService.postPlainComment`, the governed (audited) write, so the seam under test is the relay.
function make() {
  const postPlainComment = jest.fn().mockResolvedValue(undefined)
  return { postPlainComment, adapter: new HdTicketCommentAdapter({ postPlainComment } as never) }
}

describe('HdTicketCommentAdapter', () => {
  it.each(['HD-71', 'WB-7', 'AIWB-7'])('posts %s through the governed relay write', async (ref) => {
    const { adapter, postPlainComment } = make()
    await adapter.post({ targetSite: 'de', ticketRef: ref, comment: 'Which currency?' })
    expect(postPlainComment).toHaveBeenCalledWith(
      HARNESS_ESCALATION_IDENTITY,
      ref,
      'Which currency?',
    )
  })

  it('refuses a comment carrying a NUL byte before anything is written', async () => {
    const { adapter, postPlainComment } = make()
    await expect(
      adapter.post({ targetSite: 'de', ticketRef: 'HD-71', comment: 'bad\u0000text' }),
    ).rejects.toThrow(/NUL/)
    expect(postPlainComment).not.toHaveBeenCalled()
  })
})
