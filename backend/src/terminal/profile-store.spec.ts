import type { ProfileInput } from './connection-profile'
import { InMemoryProfileStore } from './profile-store'

const NOW = '2026-06-09T00:00:00.000Z'
const DRAFT: ProfileInput = {
  label: 'Build',
  host: 'build01',
  port: 22,
  sshUser: 'ci',
  authMethod: 'key',
  authRef: 'ssh-build01',
  hostKeyPolicy: 'strict',
}

describe('InMemoryProfileStore', () => {
  it('hands out copies, so mutating a result does not reach stored state', async () => {
    const s = new InMemoryProfileStore()
    const created = await s.create('wang', DRAFT, NOW)
    created.host = 'evil'
    ;(await s.list('wang'))[0].host = 'evil'
    ;(await s.get('wang', created.id)).host = 'evil'
    expect((await s.get('wang', created.id)).host).toBe('build01')
  })

  it('stores only the profile fields and keeps id, owner and createdAt immutable', async () => {
    const s = new InMemoryProfileStore()
    const smuggled = { ...DRAFT, password: 'hunter2' } as ProfileInput
    const created = await s.create('wang', smuggled, NOW)
    expect(created).not.toHaveProperty('password')

    const hostile = { ...DRAFT, label: 'Renamed', owner: 'becker', id: 'x', createdAt: 'y' }
    const updated = await s.update('wang', created.id, hostile as ProfileInput, 'later')
    expect(updated).toMatchObject({ id: created.id, owner: 'wang', createdAt: NOW })
    expect(updated.label).toBe('Renamed')
    expect(await s.list('becker')).toHaveLength(0)
  })
})
