import { BadRequestException } from '@nestjs/common'
import {
  assertOneTarget,
  assertProjectRouting,
  assertRoutingShape,
  assertRoutingUnlocked,
  mergedRouting,
  routingPatchOf,
  touchesRouting,
  type TicketProjectCatalog,
} from './ticket-routing'

const NONE = { repo: '', project: '', line: '' }

// The ticket's routing fields (design record 2026-11-04, §5.1): a repository or a workbench project
// with its line, checked on every create and update, and locked once the ticket leaves Open.
describe('ticket routing', () => {
  describe('the patch', () => {
    it('takes the three strings a body names and nothing else', () => {
      expect(routingPatchOf({ repo: 'workbench-demo/a', title: 'x' })).toEqual({
        repo: 'workbench-demo/a',
      })
      expect(routingPatchOf({ project: 'WEB', line: 'v5' })).toEqual({ project: 'WEB', line: 'v5' })
      expect(touchesRouting({ title: 'x' })).toBe(false)
      expect(touchesRouting({ line: '' })).toBe(true)
    })

    it('reads only the fields the body itself names, never one its prototype carries', () => {
      const inherited = Object.create({ repo: 'workbench-demo/a' }) as Record<string, unknown>
      expect(touchesRouting(inherited)).toBe(false)
      expect(routingPatchOf(inherited)).toEqual({})
      const parsed = JSON.parse('{"__proto__": {"line": "v5"}, "project": "WEB"}')
      expect(routingPatchOf(parsed)).toEqual({ project: 'WEB' })
    })

    it('refuses a routing field that is not a string', () => {
      expect(() => routingPatchOf({ project: 4 })).toThrow(BadRequestException)
      expect(() => routingPatchOf({ line: null })).toThrow(/line must be a string/)
    })

    it('refuses a project key or line longer than the stored field', () => {
      expect(() => assertRoutingShape({ project: 'P'.repeat(141) })).toThrow(/project/)
      expect(() => assertRoutingShape({ line: 'l'.repeat(65) })).toThrow(/line/)
      expect(() => assertRoutingShape({ project: 'WEB', line: 'version/5.0' })).not.toThrow()
    })

    it('merges trimmed values over the stored ones', () => {
      expect(
        mergedRouting({ ...NONE, repo: 'workbench-demo/a' }, { repo: '', project: ' WEB ' }),
      ).toEqual({
        repo: '',
        project: 'WEB',
        line: '',
      })
    })
  })

  describe('one target', () => {
    it('refuses a ticket naming both a project and a repository', () => {
      expect(() => assertOneTarget({ repo: 'workbench-demo/a', project: 'WEB', line: '' })).toThrow(
        /a workbench project or a repository, never both/,
      )
    })

    it('refuses a line without a project', () => {
      expect(() => assertOneTarget({ repo: 'workbench-demo/a', project: '', line: 'v5' })).toThrow(
        /line needs a workbench project/,
      )
    })

    it('takes a repository alone, a project alone, or neither', () => {
      expect(() => assertOneTarget({ ...NONE, repo: 'workbench-demo/a' })).not.toThrow()
      expect(() => assertOneTarget({ ...NONE, project: 'WEB', line: 'v5' })).not.toThrow()
      expect(() => assertOneTarget(NONE)).not.toThrow()
    })
  })

  describe('the lifecycle lock', () => {
    const stored = { repo: 'workbench-demo/a', project: '', line: '' }

    it('lets an Open ticket change all three', () => {
      expect(() =>
        assertRoutingUnlocked('Open', stored, { repo: '', project: 'WEB' }),
      ).not.toThrow()
    })

    it.each(['Accepted', 'In Dev', 'In Review', 'Done', 'Cancelled'] as const)(
      'refuses a change of a %s ticket',
      (status) => {
        expect(() => assertRoutingUnlocked(status, stored, { repo: 'workbench-demo/b' })).toThrow(
          new RegExp(`${status}.*repo`),
        )
      },
    )

    it('lets an accepted ticket resend the values it has', () => {
      expect(() =>
        assertRoutingUnlocked('Accepted', stored, {
          repo: ' workbench-demo/a ',
          project: '',
          line: '',
        }),
      ).not.toThrow()
    })
  })

  describe('the project', () => {
    const catalog = (
      found: Awaited<ReturnType<TicketProjectCatalog['find']>>,
    ): TicketProjectCatalog => ({ find: jest.fn(async () => found) })

    it('asks nothing for a ticket without a project', async () => {
      const c = catalog(null)
      await assertProjectRouting(c, { ...NONE, repo: 'workbench-demo/a' })
      expect(c.find).not.toHaveBeenCalled()
    })

    it('refuses a key naming no active workbench project', async () => {
      await expect(assertProjectRouting(catalog(null), { ...NONE, project: 'X' })).rejects.toThrow(
        /no active workbench project "X"/,
      )
    })

    it('refuses a project whose intake is off', async () => {
      await expect(
        assertProjectRouting(
          catalog({
            key: 'WEB',
            name: 'Web',
            intake: false,
            lines: [{ line: 'default', label: 'default' }],
          }),
          {
            ...NONE,
            project: 'WEB',
          },
        ),
      ).rejects.toThrow(/intake is off/)
    })

    it('takes a one-line project without a line', async () => {
      await expect(
        assertProjectRouting(
          catalog({
            key: 'WEB',
            name: 'Web',
            intake: true,
            lines: [{ line: 'default', label: 'default' }],
          }),
          {
            ...NONE,
            project: 'WEB',
          },
        ),
      ).resolves.toBeUndefined()
    })

    it('requires a line when the project has more than one (D6)', async () => {
      await expect(
        assertProjectRouting(
          catalog({
            key: 'WEB',
            name: 'Web',
            intake: true,
            lines: [
              { line: 'default', label: 'default' },
              { line: 'v5', label: 'v5' },
            ],
          }),
          {
            ...NONE,
            project: 'WEB',
          },
        ),
      ).rejects.toThrow(/more than one line/)
    })

    it('refuses a line the project does not have', async () => {
      await expect(
        assertProjectRouting(
          catalog({
            key: 'WEB',
            name: 'Web',
            intake: true,
            lines: [
              { line: 'default', label: 'default' },
              { line: 'v5', label: 'v5' },
            ],
          }),
          {
            ...NONE,
            project: 'WEB',
            line: 'v6',
          },
        ),
      ).rejects.toThrow(/v6 is not a line of workbench project WEB/)
    })

    it('takes a line of the project', async () => {
      await expect(
        assertProjectRouting(
          catalog({
            key: 'WEB',
            name: 'Web',
            intake: true,
            lines: [
              { line: 'default', label: 'default' },
              { line: 'v5', label: 'v5' },
            ],
          }),
          {
            ...NONE,
            project: 'WEB',
            line: 'v5',
          },
        ),
      ).resolves.toBeUndefined()
    })

    it('checks the shape only where no catalog is wired', async () => {
      await expect(assertProjectRouting(null, { ...NONE, project: 'WEB' })).resolves.toBeUndefined()
    })
  })
})
