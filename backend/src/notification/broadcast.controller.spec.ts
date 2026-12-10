import { BadRequestException, ConflictException } from '@nestjs/common'
import { BroadcastController } from './broadcast.controller'

const ADMIN = { username: 'admin', role: 'Admin', side: 'DE' as const }

const USERS = [
  { id: 1, name: 'A. Ostmann', email: 'admin@de.example.com', role: 'Admin' },
  { id: 2, name: 'L. Wang', email: 'wang@de.example.com', role: 'CN Developer' },
  { id: 3, name: 'M. Becker', email: 'becker@de.example.com', role: 'DE Developer' },
]

function controller(
  opts: {
    identity?: typeof ADMIN
    groupRoles?: string[]
    publish?: jest.Mock
  } = {},
) {
  const identity = opts.identity ?? ADMIN
  const auth = { authenticate: jest.fn(() => identity) }
  const users = { findAll: jest.fn(async () => USERS) }
  const groupRoles = {
    list: jest.fn(async () =>
      (opts.groupRoles ?? ['Admin', 'CN Developer', 'DE Developer']).map((role) => ({
        groupPath: `/workbench-demo/${role}`,
        role,
        updatedAt: '2026-01-01T00:00:00.000Z',
        updatedBy: 'ops',
      })),
    ),
  }
  const publish = opts.publish ?? jest.fn(async () => true)
  const repo = { publish }
  const audit = { append: jest.fn() }

  const ctrl = new BroadcastController(
    auth as never,
    users as never,
    groupRoles as never,
    repo as never,
    audit as never,
  )
  return { ctrl, auth, users, groupRoles, repo, publish, audit }
}

const BODY = {
  audience: { kind: 'everyone' },
  title: 'Maintenance window',
  summary: 'The workbench will be briefly unavailable tonight.',
}

describe('BroadcastController', () => {
  it('accepts an announcement, reporting the resolved recipient count and a dedupe key', async () => {
    const { ctrl } = controller()
    const result = await ctrl.broadcast(BODY, 'demo-admin')

    expect(result.recipients).toBe(USERS.length)
    expect(result.dedupeKey).toMatch(/^announcement\.broadcast:/)
  })

  it('publishes one announcement.broadcast event addressed to the requested audience', async () => {
    const { ctrl, publish } = controller()
    await ctrl.broadcast(
      { audience: { kind: 'role', role: 'CN Developer' }, title: 'Notice', summary: 'Body text' },
      'demo-admin',
    )

    expect(publish).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'announcement.broadcast',
        audience: { kind: 'role', role: 'CN Developer' },
        subject: { title: 'Notice', summary: 'Body text' },
      }),
    )
  })

  it('refuses a role no group mapping grants with 400, and queues nothing', async () => {
    const { ctrl, publish } = controller({ groupRoles: ['Admin'] })

    await expect(
      ctrl.broadcast(
        { audience: { kind: 'role', role: 'Nonexistent Role' }, title: 'x', summary: 'y' },
        'demo-admin',
      ),
    ).rejects.toBeInstanceOf(BadRequestException)
    expect(publish).not.toHaveBeenCalled()
  })

  it('refuses an empty title or summary with 400', async () => {
    const { ctrl } = controller()
    await expect(
      ctrl.broadcast({ audience: { kind: 'everyone' }, title: '', summary: 'y' }, 'demo-admin'),
    ).rejects.toBeInstanceOf(BadRequestException)
    await expect(
      ctrl.broadcast({ audience: { kind: 'everyone' }, title: 'x', summary: '' }, 'demo-admin'),
    ).rejects.toBeInstanceOf(BadRequestException)
  })

  it('refuses a dedupe collision with 409, so a double-submitted form does not read as two announcements', async () => {
    const publish = jest.fn(async () => false)
    const { ctrl } = controller({ publish })

    await expect(ctrl.broadcast(BODY, 'demo-admin')).rejects.toBeInstanceOf(ConflictException)
  })

  it('appends an audit entry naming the actor, the audience and the announcement', async () => {
    const { ctrl, audit } = controller()
    const result = await ctrl.broadcast(
      { audience: { kind: 'role', role: 'DE Developer' }, title: 'Notice', summary: 'Body text' },
      'demo-admin',
    )

    expect(audit.append).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: 'admin',
        action: 'notification.broadcast.send',
        target: result.dedupeKey,
        outcome: 'ok',
        axis: 'connector',
        detail: expect.objectContaining({
          audience: { kind: 'role', role: 'DE Developer' },
          title: 'Notice',
          summary: 'Body text',
        }),
      }),
    )
  })
})
