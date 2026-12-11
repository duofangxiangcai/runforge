import { BadRequestException, ForbiddenException, UnauthorizedException } from '@nestjs/common'
import { UsersController } from './users.controller'
import { UsersService } from './users.service'
import { AuditStore } from '../core/audit/audit.store'
import { AuthService } from '../core/governance/auth.service'
import { GovernanceService } from '../core/governance/governance.service'
import { ADMIN_ROLE, VIEWER_ROLE } from '../core/governance/demo-accounts'

// In-process stand-in for a pg Pool emulating the `users` table, scoped to the SQL the controller
// path actually reaches (bootstrap DDL + reconcile, list, insert, update, archive). Kept separate
// from users.service.spec's fake on purpose: this one has to honour `archived_at`, because the
// controller's contract is "archive hides the row from the list", not "a row vanishes".
function makeFakePool() {
  const rows: {
    id: number
    name: string
    email: string
    role: string
    archived_at: string | null
  }[] = []
  let nextId = 1
  return {
    rows,
    async query(sql: string, params: unknown[] = []) {
      const s = sql.trim().toLowerCase()
      if (s.startsWith('create table')) return { rows: [], rowCount: 0 }
      if (s.startsWith('create unique index')) return { rows: [], rowCount: 0 }
      if (s.startsWith('alter table')) return { rows: [], rowCount: 0 }
      if (s.startsWith('delete from users') && s.includes('where email in')) {
        return { rows: [], rowCount: 0 }
      }
      if (s.startsWith('select 1 from users where email')) {
        const [email] = params as [string]
        const hit = rows.filter((u) => u.email === email)
        return { rows: hit.map(() => ({ '?column?': 1 })), rowCount: hit.length }
      }
      if (s.startsWith('insert into users')) {
        const [name, email, role] = params as string[]
        const row = { id: nextId++, name, email, role, archived_at: null }
        rows.push(row)
        return { rows: [row], rowCount: 1 }
      }
      if (s.startsWith('select id')) {
        const live = rows.filter((u) => u.archived_at === null)
        return { rows: [...live], rowCount: live.length }
      }
      if (s.startsWith('update users set archived_at')) {
        const [id] = params as [number]
        const row = rows.find((u) => u.id === id && u.archived_at === null)
        if (!row) return { rows: [], rowCount: 0 }
        row.archived_at = new Date('2026-08-27T00:00:00.000Z').toISOString()
        return { rows: [{ email: row.email }], rowCount: 1 }
      }
      if (s.startsWith('update users')) {
        const [name, email, role, id] = params as [string, string, string, number]
        const row = rows.find((u) => u.id === id)
        if (!row) return { rows: [], rowCount: 0 }
        Object.assign(row, { name, email, role })
        return { rows: [row], rowCount: 1 }
      }
      throw new Error(`unexpected query: ${sql}`)
    },
  }
}

const ADMIN_TOKEN = 'Bearer t-admin'
const VIEWER_TOKEN = 'Bearer t-viewer'

async function makeController() {
  const audit = new AuditStore()
  const gov = new GovernanceService(audit)
  const auth = new AuthService()
  auth.register('t-admin', { username: 'admin', role: ADMIN_ROLE, side: 'DE' })
  auth.register('t-viewer', { username: 'wang', role: VIEWER_ROLE, side: 'CN' })

  const pool = makeFakePool()
  const users = new UsersService(
    pool as never,
    { revokeSessionsOfMember: () => Promise.resolve() } as never,
  )
  await users.onModuleInit()
  await users.onApplicationBootstrap()

  const controller = new UsersController(users, auth, gov)
  controller.onModuleInit()
  return { controller, audit, pool }
}

const newUser = { name: 'Grace Hopper', email: 'grace@de.example.com', role: 'DE Developer' }

// F-01: every one of these four routes was reachable with no Authorization header at all, and left
// no audit record. Each test below fails against that version of the controller.
describe('UsersController — authentication (F-01)', () => {
  it('rejects a list read with no Authorization header', async () => {
    const { controller } = await makeController()
    await expect(controller.findAll(undefined)).rejects.toBeInstanceOf(UnauthorizedException)
  })

  it('rejects a create with no Authorization header', async () => {
    const { controller } = await makeController()
    await expect(controller.create(newUser, undefined)).rejects.toBeInstanceOf(
      UnauthorizedException,
    )
  })

  // The regression this family-1a review caught directly: `create` used to validate the body
  // BEFORE `adminForWrite`, so an unauthenticated caller with a malformed body got the 400
  // `parseBody` produces instead of the 401 every other write here answers with. The auth check
  // must run first regardless of whether the body is well-formed.
  it('answers 401, not 400, for a create with no Authorization header and a malformed body', async () => {
    const { controller } = await makeController()
    // `email` missing entirely — genuinely malformed under UserInputSchema's presence check (see
    // its comment in users.controller.ts for why the check is presence, not type).
    await expect(
      controller.create({ name: 'x', role: 'y' } as never, undefined),
    ).rejects.toBeInstanceOf(UnauthorizedException)
  })

  it('rejects an update with no Authorization header', async () => {
    const { controller } = await makeController()
    await expect(controller.update(1, newUser, undefined)).rejects.toBeInstanceOf(
      UnauthorizedException,
    )
  })

  it('rejects an archive with no Authorization header', async () => {
    const { controller } = await makeController()
    await expect(controller.remove(1, undefined)).rejects.toBeInstanceOf(UnauthorizedException)
  })

  it('rejects an unknown token', async () => {
    const { controller } = await makeController()
    await expect(controller.findAll('Bearer nope')).rejects.toBeInstanceOf(UnauthorizedException)
  })
})

// The roster is the member picker behind ProjectsView, so any authenticated principal may READ it;
// only an Admin may change it. That split is the contract — a Viewer being able to write would be
// the privilege bug this finding is about.
describe('UsersController — authorisation (F-01)', () => {
  it('lets any authenticated principal read the roster', async () => {
    const { controller } = await makeController()
    const list = await controller.findAll(VIEWER_TOKEN)
    expect(list.length).toBeGreaterThan(0)
  })

  it('refuses a create from a non-Admin', async () => {
    const { controller } = await makeController()
    await expect(controller.create(newUser, VIEWER_TOKEN)).rejects.toBeInstanceOf(
      ForbiddenException,
    )
  })

  it('refuses an update from a non-Admin', async () => {
    const { controller } = await makeController()
    await expect(controller.update(1, newUser, VIEWER_TOKEN)).rejects.toBeInstanceOf(
      ForbiddenException,
    )
  })

  it('refuses an archive from a non-Admin', async () => {
    const { controller } = await makeController()
    await expect(controller.remove(1, VIEWER_TOKEN)).rejects.toBeInstanceOf(ForbiddenException)
  })

  it('lets an Admin create', async () => {
    const { controller } = await makeController()
    const created = await controller.create(newUser, ADMIN_TOKEN)
    expect(created.name).toBe('Grace Hopper')
  })

  // Regression for the schema's presence-not-type decision (see UserInputSchema's comment): the
  // real `pg` driver stringifies a non-string parameter today rather than throwing
  // (node_modules/pg/lib/utils.js `prepareValue`), so a present-but-wrong-typed field must still be
  // accepted here, not 400'd — rejecting it would tighten a contract this handler honours today.
  // The fake pool above doesn't replicate pg's own stringification, so this only asserts the 200 —
  // that a schema requiring `role: string` would instead answer 400 is the regression this guards.
  it('accepts a non-string role rather than rejecting it', async () => {
    const { controller } = await makeController()
    await expect(
      controller.create(
        { name: 'Ada', email: 'ada@de.example.com', role: 5 as never },
        ADMIN_TOKEN,
      ),
    ).resolves.toMatchObject({ name: 'Ada', email: 'ada@de.example.com' })
  })

  // `update` binds the same three columns as `create`. A partial body used to reach the SQL with
  // `undefined` fields, which the `not null` columns reject as a raw 500.
  it('answers 400 for an update whose body is missing a field', async () => {
    const { controller, pool } = await makeController()
    const before = pool.rows.find((u) => u.id === 1)
    await expect(controller.update(1, { name: 'x' } as never, ADMIN_TOKEN)).rejects.toBeInstanceOf(
      BadRequestException,
    )
    expect(pool.rows.find((u) => u.id === 1)).toEqual(before)
  })
})

// The other half of F-01: the four operations left no trace while every other core entity is
// audited. These assert the audit record exists AND carries the acting principal.
describe('UsersController — audit emission (F-01)', () => {
  it('audits a create against the acting Admin', async () => {
    const { controller, audit } = await makeController()
    await controller.create(newUser, ADMIN_TOKEN)
    const record = audit.list().find((e) => e.action === 'users.create')
    expect(record).toMatchObject({ actor: 'admin', outcome: 'ok', target: 'grace@de.example.com' })
  })

  it('audits an update', async () => {
    const { controller, audit } = await makeController()
    await controller.update(1, { ...newUser, email: 'wang@de.example.com' }, ADMIN_TOKEN)
    expect(audit.list().some((e) => e.action === 'users.update' && e.outcome === 'ok')).toBe(true)
  })

  it('audits an archive', async () => {
    const { controller, audit } = await makeController()
    await controller.remove(1, ADMIN_TOKEN)
    expect(audit.list().some((e) => e.action === 'users.archive' && e.outcome === 'ok')).toBe(true)
  })

  // REQ-0040's second acceptance scenario: a rejected write "**shall** still produce a `denied`
  // audit record". The test directly below asserts only that no `ok` row appears, which a write
  // that vanished without any trace also satisfies — and without `denyWrite`, vanishing is what a
  // refusal does, because authorisation is decided before `govern()` runs and a refused write
  // never reaches the one thing that appends rows.
  it('records a refused write as denied, naming the caller who was refused', async () => {
    const { controller, audit } = await makeController()
    await expect(controller.create(newUser, VIEWER_TOKEN)).rejects.toBeInstanceOf(
      ForbiddenException,
    )
    const denied = audit.list().filter((e) => e.outcome === 'denied')
    expect(denied).toHaveLength(1)
    // Named, not anonymised. Someone holding a valid token probing an admin endpoint is precisely
    // what a compliance reviewer is looking for, and it is invisible in a log of successes.
    expect(denied[0]).toMatchObject({
      actor: 'wang',
      action: 'users.create',
      target: newUser.email,
    })
  })

  // The caller who never identified themselves still leaves a row. `anonymous` is a name for
  // "unidentified", not an empty column — a blank actor reads as data loss rather than as the fact.
  it('records an unauthenticated write as denied by an unidentified caller', async () => {
    const { controller, audit } = await makeController()
    await expect(controller.remove(7, undefined)).rejects.toBeInstanceOf(UnauthorizedException)
    expect(audit.list().filter((e) => e.outcome === 'denied')).toEqual([
      expect.objectContaining({ actor: 'anonymous', action: 'users.archive', target: '7' }),
    ])
  })

  it('records the refusal for all three writes, not just the one that was tested first', async () => {
    const { controller, audit } = await makeController()
    await expect(controller.create(newUser, undefined)).rejects.toThrow()
    await expect(controller.update(1, newUser, undefined)).rejects.toThrow()
    await expect(controller.remove(1, undefined)).rejects.toThrow()
    expect(audit.list().map((e) => e.action)).toEqual([
      'users.create',
      'users.update',
      'users.archive',
    ])
    expect(audit.list().every((e) => e.outcome === 'denied')).toBe(true)
  })

  // A refused READ is not a write anybody attempted, and the roster read is deliberately unaudited
  // (the log records who changed it, not who looked at it). Recording denied reads here would bury
  // the writes above under noise from every unauthenticated page load.
  it('leaves no audit row for a refused read', async () => {
    const { controller, audit } = await makeController()
    await expect(controller.findAll(undefined)).rejects.toThrow()
    expect(audit.list()).toEqual([])
  })

  it('records nothing as ok when the caller is refused', async () => {
    const { controller, audit } = await makeController()
    await expect(controller.create(newUser, VIEWER_TOKEN)).rejects.toBeInstanceOf(
      ForbiddenException,
    )
    expect(audit.list().some((e) => e.action === 'users.create' && e.outcome === 'ok')).toBe(false)
  })
})

// The governance envelope refuses destructive action names outright
// (`GovernanceService.registerWrite`, against its `DESTRUCTIVE_VERBS` word list), so retirement has
// to be a soft-cancel write. This is what makes the audit record for it possible at all.
describe('UsersController — retirement is a soft-cancel write', () => {
  it('registers users.archive as an allowed write, not a delete', async () => {
    const { controller } = await makeController()
    const gov = new GovernanceService(new AuditStore())
    expect(() => gov.registerWrite('users.archive')).not.toThrow()
    expect(controller).toBeDefined()
  })

  it('drops the archived row from the roster but keeps it in the table', async () => {
    const { controller, pool } = await makeController()
    const before = (await controller.findAll(ADMIN_TOKEN)).length
    await controller.remove(1, ADMIN_TOKEN)
    const after = await controller.findAll(ADMIN_TOKEN)
    expect(after).toHaveLength(before - 1)
    expect(after.some((u) => u.id === 1)).toBe(false)
    expect(pool.rows.find((r) => r.id === 1)?.archived_at).not.toBeNull()
  })
})
