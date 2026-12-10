import { Logger } from '@nestjs/common'
import { ErpnextTicketReads, type FrappeClient } from './erpnext-ticket-reads'

const quietLogger = () => {
  const logger = new Logger('test')
  jest.spyOn(logger, 'warn').mockImplementation(() => undefined)
  return logger
}

describe('ErpnextTicketReads.statusVocabulary', () => {
  // One failed read used to be cached as an empty set for the life of the process, so every later
  // transition silently kept the native mapping. A failure now answers "unknown" for that call only.
  it('reads again after a failed read instead of remembering the failure', async () => {
    const listDocs = jest
      .fn()
      .mockRejectedValueOnce(new Error('ERPNext 502'))
      .mockResolvedValueOnce([{ name: 'Accepted' }])
    const reads = new ErpnextTicketReads(quietLogger())
    const client = { listDocs } as unknown as FrappeClient

    expect((await reads.statusVocabulary(client)).size).toBe(0)
    expect([...(await reads.statusVocabulary(client))]).toEqual(['Accepted'])
    expect([...(await reads.statusVocabulary(client))]).toEqual(['Accepted'])
    expect(listDocs).toHaveBeenCalledTimes(2)
  })
})

describe('ErpnextTicketReads.repliesForDay', () => {
  it('filters the day server-side and reads only the tickets the replies point at', async () => {
    const listDocs = jest.fn(async (doctype: string) =>
      doctype === 'HD Ticket Comment'
        ? [
            {
              reference_ticket: 'HD-7',
              content: 'ok',
              commented_by: 'wang@de.example.com',
              creation: '2026-06-10 09:00:00',
            },
          ]
        : [{ name: 'HD-7', subject: 'Rounding rule' }],
    )
    const reads = new ErpnextTicketReads(quietLogger())

    const replies = await reads.repliesForDay(
      { listDocs } as unknown as FrappeClient,
      '2026-06-10',
      'Europe/Berlin',
    )

    expect(replies).toEqual([
      expect.objectContaining({ ticketId: 'HD-7', subject: 'Rounding rule' }),
    ])
    expect(listDocs.mock.calls[0]).toEqual([
      'HD Ticket Comment',
      undefined,
      ['reference_ticket', 'content', 'commented_by', 'creation'],
      {
        extraFilters: [
          ['creation', '>=', '2026-06-10'],
          ['creation', '<', '2026-06-11'],
        ],
      },
    ])
    expect(listDocs.mock.calls[1]).toEqual([
      'HD Ticket',
      undefined,
      ['name', 'subject'],
      { extraFilters: [['name', 'in', ['HD-7']]] },
    ])
  })

  it('answers empty for a day key that is not a date, without reading anything', async () => {
    const listDocs = jest.fn()
    const reads = new ErpnextTicketReads(quietLogger())
    expect(
      await reads.repliesForDay({ listDocs } as unknown as FrappeClient, 'yesterday', 'UTC'),
    ).toEqual([])
    expect(listDocs).not.toHaveBeenCalled()
  })
})
