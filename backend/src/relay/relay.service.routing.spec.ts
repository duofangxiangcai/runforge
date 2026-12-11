import { BadRequestException } from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import type { FrappeDoc } from '../core/connectors/frappe'
import { GovernanceService } from '../core/governance/governance.service'
import type { Identity } from '../core/governance/identity'
import { isInternalTicketId } from './internal/internal-config'
import { RelayService } from './relay.service'
import type { TicketProjectCatalog } from './ticket-routing'

// A refusal, whether the call throws at once (a shape check) or rejects (a stored ticket, a project).
async function refusal(call: () => Promise<unknown>): Promise<Error> {
  try {
    await call()
  } catch (err) {
    return err as Error
  }
  throw new Error('the call was not refused')
}

const WANG: Identity = { username: 'wang', role: 'CN Developer', side: 'CN' }
const CREATE = { title: { de: '', en: 'A', zh: '' }, ticketType: 'Bug' }

// The server-side checks of a ticket's routing (design record 2026-11-04, §5.1): a repository or a
// workbench project with its line, never both, the project one this deployment takes tickets for,
// and all three locked once the ticket leaves Open. Every source passes through them.
function setup(opts: { catalog?: TicketProjectCatalog | null; internal?: unknown } = {}) {
  const tickets = new Map<string, FrappeDoc>()
  let seq = 0
  const writes: { kind: string; doc: FrappeDoc }[] = []
  const client = {
    getDoc: jest.fn(async (_dt: string, name: string) => {
      const d = tickets.get(String(name))
      if (!d) throw new Error('not found')
      return d
    }),
    listDocs: jest.fn(async () => []),
    createDoc: jest.fn(async (_dt: string, doc: FrappeDoc) => {
      writes.push({ kind: 'create', doc })
      const created = { ...doc, name: ++seq, status: 'Open', modified: 'm0' }
      tickets.set(String(created.name), created)
      return created
    }),
    updateDoc: jest.fn(async (_dt: string, name: string, patch: FrappeDoc) => {
      writes.push({ kind: 'update', doc: patch })
      const next = { ...tickets.get(String(name)), ...patch, modified: 'm1' }
      tickets.set(String(name), next)
      return next
    }),
    whoAmI: async () => 'wang@de.example.com',
    getTicketActivities: async () => ({ comments: [], history: [] }),
  }
  const gov = new GovernanceService(new AuditStore())
  gov.registerWrite('relay.ticket.create', 'relay.ticket.update')
  const titles = {
    translate: async (s: string) => ({ de: s, en: s, zh: s }),
    cached: async () => new Map(),
  }
  const svc = new RelayService(
    { configured: true, timeZone: 'UTC', forIdentity: async () => client } as never,
    gov,
    titles as never,
    {} as never,
    {} as never,
    { available: () => true } as never,
    {} as never,
    {} as never,
    null,
    (opts.internal ?? null) as never,
    opts.catalog === undefined ? null : opts.catalog,
  )
  return { svc, tickets, writes, client }
}

const catalog: TicketProjectCatalog = {
  find: async (key) =>
    key === 'WEB'
      ? {
          key: 'WEB',
          name: 'Web',
          intake: true,
          lines: [
            { line: 'default', label: 'default' },
            { line: 'v5', label: 'v5' },
          ],
        }
      : key === 'ONE'
        ? { key: 'ONE', name: 'One', intake: true, lines: [{ line: 'default', label: 'default' }] }
        : null,
}

describe('RelayService, the routing of a ticket', () => {
  describe('create', () => {
    it('creates a repo-named ticket exactly as before, with no catalog asked', async () => {
      const find = jest.fn()
      const { svc, writes } = setup({ catalog: { find } })
      const t = await svc.create(WANG, { ...CREATE, repo: 'workbench-demo/a' })
      expect(t).toMatchObject({ repo: 'workbench-demo/a', project: '', line: '' })
      expect(writes[0].doc).toMatchObject({ custom_repo: 'workbench-demo/a' })
      expect(writes[0].doc).not.toHaveProperty('custom_project')
      expect(find).not.toHaveBeenCalled()
    })

    it('creates a project ticket with its line', async () => {
      const { svc, writes } = setup({ catalog })
      const t = await svc.create(WANG, { ...CREATE, project: 'WEB', line: 'v5' })
      expect(t).toMatchObject({ repo: '', project: 'WEB', line: 'v5' })
      expect(writes[0].doc).toMatchObject({ custom_project: 'WEB', custom_line: 'v5' })
    })

    it('refuses a ticket naming both, and writes nothing', async () => {
      const { svc, writes } = setup({ catalog })
      expect(
        await refusal(() =>
          svc.create(WANG, { ...CREATE, repo: 'workbench-demo/a', project: 'ONE' }),
        ),
      ).toBeInstanceOf(BadRequestException)
      expect(
        (
          await refusal(() =>
            svc.createWithAttachments(
              WANG,
              { ...CREATE, repo: 'workbench-demo/a', project: 'ONE' },
              [],
              [],
            ),
          )
        ).message,
      ).toMatch(/never both/)
      expect(writes).toEqual([])
    })

    it('refuses a project this deployment does not have, and a missing line where it needs one', async () => {
      const { svc, writes } = setup({ catalog })
      expect(
        (await refusal(() => svc.create(WANG, { ...CREATE, project: 'NOPE' }))).message,
      ).toMatch(/no active workbench project/)
      expect(
        (await refusal(() => svc.create(WANG, { ...CREATE, project: 'WEB' }))).message,
      ).toMatch(/more than one line/)
      expect(writes).toEqual([])
    })

    it('checks a create for another source too', async () => {
      const internal = { owns: isInternalTicketId, setOnWrite: () => undefined, create: jest.fn() }
      const { svc } = setup({ catalog, internal })
      expect(
        (
          await refusal(() =>
            svc.create(WANG, {
              ...CREATE,
              source: 'internal',
              repo: 'workbench-demo/a',
              project: 'ONE',
            }),
          )
        ).message,
      ).toMatch(/never both/)
      expect(internal.create).not.toHaveBeenCalled()
    })
  })

  describe('update', () => {
    it('lets an Open ticket move from a repository to a project', async () => {
      const { svc, tickets, writes } = setup({ catalog })
      tickets.set('7', { name: 7, subject: 's', status: 'Open', custom_repo: 'workbench-demo/a' })
      const t = await svc.update(WANG, { id: '7', patch: { repo: '', project: 'ONE' } })
      expect(t).toMatchObject({ repo: '', project: 'ONE' })
      expect(writes).toEqual([{ kind: 'update', doc: { custom_repo: '', custom_project: 'ONE' } }])
    })

    it('refuses a project beside the repository the ticket keeps', async () => {
      const { svc, tickets, writes } = setup({ catalog })
      tickets.set('7', { name: 7, subject: 's', status: 'Open', custom_repo: 'workbench-demo/a' })
      expect(
        (await refusal(() => svc.update(WANG, { id: '7', patch: { project: 'ONE' } }))).message,
      ).toMatch(/never both/)
      expect(writes).toEqual([])
    })

    it('refuses to re-route an accepted ticket, and writes nothing', async () => {
      const { svc, tickets, writes } = setup({ catalog })
      // `Replied` is the native status Start Dev sets; the relay reads it as In Dev.
      tickets.set('7', {
        name: 7,
        subject: 's',
        status: 'Replied',
        custom_repo: 'workbench-demo/a',
      })
      expect(
        (await refusal(() => svc.update(WANG, { id: '7', patch: { repo: 'workbench-demo/b' } })))
          .message,
      ).toMatch(/In Dev: its repo can no longer change/)
      tickets.set('8', { name: 8, subject: 's', status: 'Replied', custom_project: 'WEB' })
      expect(
        (await refusal(() => svc.update(WANG, { id: '8', patch: { line: 'v5' } }))).message,
      ).toMatch(/line/)
      expect(writes).toEqual([])
    })

    it('lets an accepted ticket save its other fields with the routing it has', async () => {
      const { svc, tickets, writes } = setup({ catalog })
      tickets.set('7', {
        name: 7,
        subject: 's',
        status: 'Replied',
        custom_repo: 'workbench-demo/a',
      })
      await svc.update(WANG, { id: '7', patch: { title: 'New', repo: 'workbench-demo/a' } })
      expect(writes[0].doc).toMatchObject({ subject: 'New' })
    })

    it('reads nothing extra for a patch without routing fields', async () => {
      const { svc, tickets, client } = setup({ catalog })
      tickets.set('7', {
        name: 7,
        subject: 's',
        status: 'Replied',
        custom_repo: 'workbench-demo/a',
      })
      await svc.update(WANG, { id: '7', patch: { title: 'New' } })
      // One read for the stale check inside the write, one for the full ticket afterwards: none more.
      expect(client.getDoc).toHaveBeenCalledTimes(1)
    })

    it('reads the routing of another source through that source', async () => {
      const internal = {
        owns: isInternalTicketId,
        setOnWrite: () => undefined,
        readRouting: jest.fn(async () => ({
          status: 'Accepted',
          repo: 'workbench-demo/a',
          project: '',
          line: '',
        })),
        update: jest.fn(),
      }
      const { svc } = setup({ catalog, internal })
      expect(
        (
          await refusal(() =>
            svc.update(WANG, { id: 'AIWB-3', patch: { repo: 'workbench-demo/b' } }),
          )
        ).message,
      ).toMatch(/Accepted/)
      expect(internal.readRouting).toHaveBeenCalledWith(WANG, 'AIWB-3')
      expect(internal.update).not.toHaveBeenCalled()
    })
  })
})
