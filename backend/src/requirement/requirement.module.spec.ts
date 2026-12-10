import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { readWorkspaceOptions } from './requirement.module'

describe('readWorkspaceOptions', () => {
  it('defaults the root under the os tmp dir', () => {
    expect(readWorkspaceOptions({}).root).toBe(join(tmpdir(), 'example-requirement-workspaces'))
  })

  it('honours an explicit root', () => {
    expect(readWorkspaceOptions({ REQUIREMENT_WORKSPACE_ROOT: '/data/rq' }).root).toBe('/data/rq')
  })

  it('defaults the ttl to 24 hours', () => {
    expect(readWorkspaceOptions({}).ttlMs).toBe(24 * 60 * 60 * 1000)
  })

  it('reads the ttl in hours', () => {
    expect(readWorkspaceOptions({ REQUIREMENT_WORKSPACE_TTL_HOURS: '2' }).ttlMs).toBe(
      2 * 60 * 60 * 1000,
    )
  })

  // A misconfiguration must not turn into a "0 hour TTL" — that would wipe out everyone's workspace on the next tick.
  it('falls back to the default for a non-positive or unparseable ttl', () => {
    const day = 24 * 60 * 60 * 1000
    expect(readWorkspaceOptions({ REQUIREMENT_WORKSPACE_TTL_HOURS: '0' }).ttlMs).toBe(day)
    expect(readWorkspaceOptions({ REQUIREMENT_WORKSPACE_TTL_HOURS: '-1' }).ttlMs).toBe(day)
    expect(readWorkspaceOptions({ REQUIREMENT_WORKSPACE_TTL_HOURS: 'abc' }).ttlMs).toBe(day)
  })

  // `> 0` is not enough: these are all legal positive numbers, yet they parse to a sub-second TTL —
  // the next tick wipes out everyone's workspace, the same outcome as if it had been read as 0. The
  // more destructive the value, the blunter its guard should be.
  it('falls back to the default for a sub-second ttl', () => {
    const day = 24 * 60 * 60 * 1000
    expect(readWorkspaceOptions({ REQUIREMENT_WORKSPACE_TTL_HOURS: '1e-9' }).ttlMs).toBe(day)
    expect(readWorkspaceOptions({ REQUIREMENT_WORKSPACE_TTL_HOURS: '0.001' }).ttlMs).toBe(day)
    expect(readWorkspaceOptions({ REQUIREMENT_WORKSPACE_TTL_HOURS: '1e-300' }).ttlMs).toBe(day)
    // Values above the floor are accepted as-is: 6 minutes is a legal config, not a misconfiguration; so is `.5` (half an hour).
    expect(readWorkspaceOptions({ REQUIREMENT_WORKSPACE_TTL_HOURS: '0.1' }).ttlMs).toBe(6 * 60_000)
    expect(readWorkspaceOptions({ REQUIREMENT_WORKSPACE_TTL_HOURS: '.5' }).ttlMs).toBe(30 * 60_000)
  })

  it('defaults the per-session budget to 500 MB', () => {
    expect(readWorkspaceOptions({}).maxBytesPerSession).toBe(500 * 1024 * 1024)
  })
})
