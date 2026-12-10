import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { GitCliProbe, isSafeGlob } from './git-probe'

function git(cwd: string, args: string[], date?: string) {
  execFileSync('git', ['-c', 'user.email=a@b.c', '-c', 'user.name=t', ...args], {
    cwd,
    env: {
      ...process.env,
      ...(date ? { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : {}),
    },
    stdio: 'ignore',
  })
}

describe('GitCliProbe', () => {
  let root: string
  const probe = new GitCliProbe()

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'freshness-probe-'))
    git(root, ['init', '-q', '-b', 'main'])
    mkdirSync(join(root, 'src', 'deep'), { recursive: true })
    mkdirSync(join(root, 'docs'))
    writeFileSync(join(root, 'src', 'a.ts'), '1\n')
    writeFileSync(join(root, 'src', 'deep', 'b.ts'), '1\n')
    writeFileSync(join(root, 'docs', 'x.md'), '1\n')
    git(root, ['add', '-A'])
    git(root, ['commit', '-q', '-m', 'one'], '2026-01-01T00:00:00Z')
    writeFileSync(join(root, 'src', 'deep', 'b.ts'), '1\n2\n')
    git(root, ['commit', '-q', '-am', 'two'], '2026-03-01T00:00:00Z')
  })

  afterAll(() => rmSync(root, { recursive: true, force: true }))

  it('lists the tracked files a glob matches, recursively', async () => {
    expect((await probe.filesMatching(root, 'src/**')).sort()).toEqual([
      'src/a.ts',
      'src/deep/b.ts',
    ])
    expect(await probe.filesMatching(root, 'docs/*.md')).toEqual(['docs/x.md'])
  })

  it('answers an empty list, not an error, when nothing matches', async () => {
    expect(await probe.filesMatching(root, 'nope/**')).toEqual([])
  })

  it('counts the commits that touched the glob after an instant', async () => {
    expect(await probe.commitsSince(root, 'src/**', '2026-02-01T00:00:00Z')).toBe(1)
    expect(await probe.commitsSince(root, 'docs/**', '2026-02-01T00:00:00Z')).toBe(0)
    expect(await probe.commitsSince(root, 'src/**', '2025-12-01T00:00:00Z')).toBe(2)
  })

  it('rejects, rather than answering empty, when git cannot answer', async () => {
    await expect(probe.filesMatching(tmpdir(), 'src/**')).rejects.toThrow()
    await expect(probe.filesMatching(root, '../x')).rejects.toThrow()
  })

  it('rejects, rather than reporting every file absent, on a checkout with no commit', async () => {
    const unborn = mkdtempSync(join(tmpdir(), 'freshness-unborn-'))
    try {
      git(unborn, ['init', '-q', '-b', 'main'])
      writeFileSync(join(unborn, 'a.ts'), '1\n')
      git(unborn, ['add', '-A'])
      await expect(probe.filesMatching(unborn, '*.ts')).rejects.toThrow(/no commit/)
    } finally {
      rmSync(unborn, { recursive: true, force: true })
    }
  })

  it('rejects an instant that is not a date', async () => {
    await expect(probe.commitsSince(root, 'src/**', '--all')).rejects.toThrow(/not a date/)
  })
})

describe('isSafeGlob', () => {
  it.each(['src/**', 'docs/*.md', 'a/b/c.ts'])('accepts %s', (glob) => {
    expect(isSafeGlob(glob)).toBe(true)
  })

  it.each(['', '../x', 'a/../b', '/etc/passwd', 'a\0b', ':(top)x'])('refuses %j', (glob) => {
    expect(isSafeGlob(glob)).toBe(false)
  })
})
