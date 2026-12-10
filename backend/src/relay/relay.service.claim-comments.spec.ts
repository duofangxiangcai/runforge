import { BadRequestException } from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import type { FrappeDoc, ListDocsOptions } from '../core/connectors/frappe'
import { GovernanceService } from '../core/governance/governance.service'
import type { Identity } from '../core/governance/identity'
import { RelayService } from './relay.service'

const SWEEP: Identity = { username: 'workflow-sweep-bot', role: 'system' }

// The two lean comment calls the deployment claim stands on (workflow/adapter/ticket-claims.ts).
// Lean on purpose: no ticket re-read, no title translation (a model call on a cache miss).
function make(opts: { failList?: boolean } = {}) {
  const reads: Array<{
    dt: string
    filters?: Record<string, unknown>
    fields?: string[]
    options?: ListDocsOptions
  }> = []
  const created: Array<{ dt: string; doc: FrappeDoc }> = []
  const getDocs: string[] = []
  const client = {
    listDocs: async (
      dt: string,
      filters?: Record<string, unknown>,
      fields?: string[],
      options?: ListDocsOptions,
    ) => {
      reads.push({ dt, filters, fields, options })
      if (opts.failList) throw new Error('ERPNext 503')
      return [
        {
          name: 'c-1',
          content: '<p>[aiwb-claim host-a/default] taken</p>',
          creation: '2026-10-14 09:00:00',
        },
        { name: 'c-2', content: 'Looks good', creation: '2026-10-14 09:05:00' },
      ]
    },
    createDoc: async (dt: string, doc: FrappeDoc) => {
      created.push({ dt, doc })
      return { name: 'c-3', ...doc }
    },
    getDoc: async (dt: string, name: string) => {
      getDocs.push(`${dt}:${name}`)
      return { name }
    },
    whoAmI: async () => 'workflow-sweep-bot@de.example.com',
  }
  const audit = new AuditStore()
  // RelayModule registers its write actions at bootstrap; this test has no module, so it does too.
  const gov = new GovernanceService(audit)
  gov.registerWrite('relay.thread.post')
  const svc = new RelayService(
    { forIdentity: async () => client } as never,
    gov,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
  )
  return { svc, reads, created, getDocs, audit }
}

describe('RelayService claim comments', () => {
  it("reads one ticket's comments as plain text, oldest first", async () => {
    const { svc, reads } = make()
    const rows = await svc.readCommentTexts(SWEEP, '119')
    expect(rows).toEqual([
      { id: 'c-1', text: '[aiwb-claim host-a/default] taken', at: '2026-10-14 09:00:00' },
      { id: 'c-2', text: 'Looks good', at: '2026-10-14 09:05:00' },
    ])
    expect(reads[0]).toEqual({
      dt: 'HD Ticket Comment',
      filters: { reference_ticket: '119' },
      fields: ['name', 'content', 'creation'],
      options: { orderBy: 'creation asc' },
    })
  })

  // Unlike the activity read behind a ticket's page, a failure must reach the caller: an empty list
  // would read as "nobody claimed this ticket".
  it('lets a failed read reach the caller', async () => {
    const { svc } = make({ failList: true })
    await expect(svc.readCommentTexts(SWEEP, '119')).rejects.toThrow('ERPNext 503')
  })

  it('posts a comment with its author and nothing else, audited as a thread post', async () => {
    const { svc, created, getDocs, audit } = make()
    await svc.postPlainComment(SWEEP, '119', '[aiwb-claim host-a/default] taken')
    expect(created).toEqual([
      {
        dt: 'HD Ticket Comment',
        doc: {
          reference_ticket: '119',
          content: '[aiwb-claim host-a/default] taken',
          commented_by: 'workflow-sweep-bot@de.example.com',
        },
      },
    ])
    expect(getDocs).toEqual([])
    expect(audit.list()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ action: 'relay.thread.post', target: '119', outcome: 'ok' }),
      ]),
    )
  })

  it('refuses Chinese prose like every other ticket write', async () => {
    const { svc, created } = make()
    await expect(svc.postPlainComment(SWEEP, '119', '\u6d4b\u8bd5')).rejects.toBeInstanceOf(
      BadRequestException,
    )
    expect(created).toEqual([])
  })
})
