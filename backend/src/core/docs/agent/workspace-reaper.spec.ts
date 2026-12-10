import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { NodeWorkspaceFiles, WorkspacePathError } from './workspace-files'
import {
  chainWorkspaceDir,
  DEFAULT_WORKSPACE_MAX_AGE_MS,
  MIN_WORKSPACE_MAX_AGE_MS,
  newestMtimeMs,
  reapWorkspaces,
  workspaceMaxAgeMsOf,
} from './workspace-reaper'

// A real temp directory of this test's own throughout, never the configured root of any deployment:
// every case here ends in an `rm` with `recursive`, and the one thing a test of a reaper must not do
// is prove it works on somebody's disk.

// `node:fs/promises` is replaced by itself with ONE function wrapped, and only so that a single case
// can make a removal fail. `jest.spyOn` cannot do it: the exports of a builtin module are
// non-configurable under Node 22, so the spy raises `Cannot redefine property: rm`. Everything else
// is the real module, this file included: the setup below writes real files and the cleanup removes
// them.
const realFs = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises')
jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof import('node:fs/promises')>('node:fs/promises')
  return { ...actual, rm: jest.fn(actual.rm) }
})
const rmMock = rm as unknown as jest.Mock

const CHAIN_A = '0f3a9c21-7d44-4f2e-9a1b-2c6e5d8f0011'
const CHAIN_B = '7b2d4e60-1a58-4c39-8e77-93af02c15dd2'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR

describe('workspaceMaxAgeMsOf', () => {
  it('takes a configured number of milliseconds', () => {
    expect(workspaceMaxAgeMsOf(String(3 * DAY))).toBe(3 * DAY)
  })

  it('falls back to the named default for anything that is not a positive number', () => {
    for (const raw of [undefined, '', 'forever', '-1', '0', 'NaN']) {
      expect(workspaceMaxAgeMsOf(raw)).toBe(DEFAULT_WORKSPACE_MAX_AGE_MS)
    }
  })

  // A positive number small enough to collect a clone between two model calls is the one
  // misconfiguration that destroys work rather than merely wasting disk, so it is floored rather
  // than honoured. `'1e-9'` and `'.5'` both parse as positive.
  it('floors a positive value that would collect a clone mid-flight', () => {
    for (const raw of ['1e-9', '.5', '1000', String(MIN_WORKSPACE_MAX_AGE_MS - 1)]) {
      expect(workspaceMaxAgeMsOf(raw)).toBe(MIN_WORKSPACE_MAX_AGE_MS)
    }
  })

  it('is above the ceiling of one model call, so thinking is not mistaken for silence', () => {
    expect(MIN_WORKSPACE_MAX_AGE_MS).toBeGreaterThan(600_000)
  })

  // The default has to stay above the run TTL's default: below it, this pass would collect the
  // clone of a draft that a person is still being given a day to authorize.
  it('defaults above the day the sweep gives an abandoned run', () => {
    expect(DEFAULT_WORKSPACE_MAX_AGE_MS).toBeGreaterThan(DAY)
  })
})

describe('chainWorkspaceDir', () => {
  it('resolves a chain workspace under the root', () => {
    expect(chainWorkspaceDir('/srv/ws', CHAIN_A)).toBe(resolve('/srv/ws', CHAIN_A))
  })

  it('refuses a name that climbs above the root', () => {
    expect(() => chainWorkspaceDir('/srv/ws', '..')).toThrow(WorkspacePathError)
    expect(() => chainWorkspaceDir('/srv/ws', `../${CHAIN_A}`)).toThrow(/leaves the workspace root/)
  })

  it('refuses an absolute path, which resolve would otherwise answer with unchanged', () => {
    expect(() => chainWorkspaceDir('/srv/ws', resolve('/etc'))).toThrow(/leaves the workspace root/)
  })

  // `chain-1` and `chain-1-two` are siblings, and a bare `startsWith(base)` would read the second
  // as being inside the first.
  it('refuses a sibling root whose name merely begins the same', () => {
    expect(() => chainWorkspaceDir('/srv/ws', `../ws-two/${CHAIN_A}`)).toThrow(
      /leaves the workspace root/,
    )
  })

  it('refuses a name that is not a chain id, and says whose it is not', () => {
    for (const name of ['README.md', 'backups', 'chain-1', '.git', CHAIN_A.slice(0, -1)]) {
      expect(() => chainWorkspaceDir('/srv/ws', name)).toThrow(WorkspacePathError)
    }
    expect(() => chainWorkspaceDir('/srv/ws', 'backups')).toThrow(/is not a chain id/)
  })
})

describe('reapWorkspaces', () => {
  let root = ''

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'wp405-workspace-reaper-'))
  })

  afterEach(async () => {
    // `rm` is put back BEFORE the cleanup below uses it, or the one case that makes it fail would
    // leave its own temp directory on the disk of whoever ran the suite.
    rmMock.mockImplementation(realFs.rm)
    await rm(root, { recursive: true, force: true })
  })

  // A clone in miniature: a page in a subdirectory and a file under `.git`, because those are the
  // two places a live chain actually writes and neither of them touches the mtime of the directory
  // above it.
  const clone = async (name: string): Promise<string> => {
    const dir = join(root, name)
    await mkdir(join(dir, 'guidelines'), { recursive: true })
    await mkdir(join(dir, '.git'), { recursive: true })
    await writeFile(join(dir, 'guidelines', 'node.md'), '# Node\n')
    await writeFile(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    return dir
  }

  // Ages the whole tree, deepest first, so nothing is left newer than the directory above it.
  const age = async (dir: string, ms: number): Promise<void> => {
    const when = new Date(Date.now() - ms)
    for (const path of [
      join(dir, 'guidelines', 'node.md'),
      join(dir, '.git', 'HEAD'),
      join(dir, 'guidelines'),
      join(dir, '.git'),
      dir,
    ]) {
      await utimes(path, when, when)
    }
  }

  it('removes a workspace nothing has touched and keeps a fresh one beside it', async () => {
    const stale = await clone(CHAIN_A)
    const fresh = await clone(CHAIN_B)
    await age(stale, 3 * DAY)

    const outcome = await reapWorkspaces({ root, nowMs: Date.now(), maxAgeMs: 2 * DAY })

    expect(outcome.removed).toEqual([CHAIN_A])
    expect(outcome.kept).toBe(1)
    expect(outcome.failed).toEqual([])
    expect(existsSync(stale)).toBe(false)
    expect(existsSync(fresh)).toBe(true)
  })

  // The case the whole thing turns on. The clone is old and its top directory says so, but a page
  // was written into a subdirectory a minute ago, which on these filesystems leaves the top
  // directory's own mtime untouched. A pass reading only that mtime would delete the tree a live
  // chain is drafting in.
  it('keeps a workspace whose newest write is in a direct entry of the top', async () => {
    const busy = await clone(CHAIN_A)
    await age(busy, 3 * DAY)
    const now = new Date()
    await utimes(join(busy, 'guidelines'), now, now)

    const outcome = await reapWorkspaces({ root, nowMs: Date.now(), maxAgeMs: 2 * DAY })

    expect(outcome.removed).toEqual([])
    expect(outcome.kept).toBe(1)
    expect(existsSync(busy)).toBe(true)
  })

  it('keeps a workspace whose newest write is an in-place edit of a nested page', async () => {
    const busy = await clone(CHAIN_A)
    await mkdir(join(busy, 'docs', 'guide'), { recursive: true })
    await writeFile(join(busy, 'docs', 'guide', 'x.md'), 'v1\n')
    await age(busy, 3 * DAY)
    const old = new Date(Date.now() - 3 * DAY)
    for (const path of [
      join(busy, 'docs', 'guide', 'x.md'),
      join(busy, 'docs', 'guide'),
      join(busy, 'docs'),
      busy,
    ]) {
      await utimes(path, old, old)
    }

    await new NodeWorkspaceFiles().write(busy, 'docs/guide/x.md', 'v2\n')

    const outcome = await reapWorkspaces({ root, nowMs: Date.now(), maxAgeMs: 2 * DAY })

    expect(outcome.removed).toEqual([])
    expect(existsSync(busy)).toBe(true)
  })

  it('counts git own writes as activity, so a chain mid-command is not collected', async () => {
    const busy = await clone(CHAIN_A)
    await age(busy, 3 * DAY)
    const now = new Date()
    await utimes(join(busy, '.git', 'HEAD'), now, now)

    expect((await reapWorkspaces({ root, nowMs: Date.now(), maxAgeMs: 2 * DAY })).kept).toBe(1)
    expect(existsSync(busy)).toBe(true)
  })

  // The root is an operator's directory and this server does not own what else is in it. Anything
  // whose name is not a chain id is walked past and counted, however old it is.
  it('leaves everything that is not a chain workspace alone, however old', async () => {
    const stale = await clone(CHAIN_A)
    await age(stale, 3 * DAY)
    const keep = join(root, 'operator-backups')
    await mkdir(keep, { recursive: true })
    const readme = join(root, 'README.md')
    await writeFile(readme, 'do not delete\n')
    const when = new Date(Date.now() - 400 * DAY)
    await utimes(keep, when, when)
    await utimes(readme, when, when)

    const outcome = await reapWorkspaces({ root, nowMs: Date.now(), maxAgeMs: 2 * DAY })

    expect(outcome.removed).toEqual([CHAIN_A])
    expect(outcome.skipped).toBe(2)
    expect(existsSync(keep)).toBe(true)
    expect(existsSync(readme)).toBe(true)
  })

  // A file named like a chain id is not a chain workspace. It is the same `lstat(...).isDirectory()`
  // clause that refuses a symlink pointing out of the root, which is why it is asserted here: a real
  // symlink cannot be created in a test on Windows without elevation, and the branch can.
  it('leaves an entry that is named like a chain but is not a directory', async () => {
    const decoy = join(root, CHAIN_A)
    await writeFile(decoy, 'not a clone\n')
    const when = new Date(Date.now() - 400 * DAY)
    await utimes(decoy, when, when)

    const outcome = await reapWorkspaces({ root, nowMs: Date.now(), maxAgeMs: 2 * DAY })

    expect(outcome.removed).toEqual([])
    expect(outcome.skipped).toBe(1)
    expect(existsSync(decoy)).toBe(true)
  })

  it('answers an empty pass for a root no chain has created yet', async () => {
    const outcome = await reapWorkspaces({
      root: join(root, 'never-created'),
      nowMs: Date.now(),
      maxAgeMs: 2 * DAY,
    })
    expect(outcome).toEqual({ removed: [], kept: 0, skipped: 0, failed: [] })
  })

  // One clone an editor or a virus scanner is holding open must not starve the thirty behind it,
  // which is the same reason `sweepRuns` returns its failures rather than throwing them.
  it('reports a workspace it could not remove and collects the others anyway', async () => {
    const first = await clone(CHAIN_A)
    const second = await clone(CHAIN_B)
    await age(first, 3 * DAY)
    await age(second, 3 * DAY)
    rmMock.mockImplementation((path: string, options: never) =>
      String(path) === first
        ? Promise.reject(new Error('EBUSY: held open'))
        : realFs.rm(path, options),
    )

    const outcome = await reapWorkspaces({ root, nowMs: Date.now(), maxAgeMs: 2 * DAY })

    expect(outcome.removed).toEqual([CHAIN_B])
    expect(outcome.failed).toEqual([{ dir: CHAIN_A, detail: 'EBUSY: held open' }])
    expect(existsSync(first)).toBe(true)
    expect(existsSync(second)).toBe(false)
  })
})

describe('newestMtimeMs', () => {
  let root = ''

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'wp405-newest-mtime-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('answers the newest write among the directory and its direct entries', async () => {
    await mkdir(join(root, 'a', 'b'), { recursive: true })
    const old = new Date(Date.now() - 10 * DAY)
    for (const p of [join(root, 'a', 'b'), join(root, 'a'), root]) await utimes(p, old, old)

    expect(Date.now() - (await newestMtimeMs(root))).toBeGreaterThan(9 * DAY)

    const now = new Date()
    await utimes(join(root, 'a'), now, now)
    expect(Date.now() - (await newestMtimeMs(root))).toBeLessThan(HOUR)
  })

  it('does not recurse: a write two levels down is not seen', async () => {
    await mkdir(join(root, 'a', 'b'), { recursive: true })
    await writeFile(join(root, 'a', 'b', 'deep.md'), 'deep\n')
    const old = new Date(Date.now() - 10 * DAY)
    for (const p of [join(root, 'a', 'b'), join(root, 'a'), root]) await utimes(p, old, old)
    const now = new Date()
    await utimes(join(root, 'a', 'b', 'deep.md'), now, now)

    expect(Date.now() - (await newestMtimeMs(root))).toBeGreaterThan(9 * DAY)
  })

  it('raises for a directory that is not there, rather than answering an age', async () => {
    await expect(newestMtimeMs(join(root, 'gone'))).rejects.toThrow()
  })
})
