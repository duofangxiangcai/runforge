import { promises as fsp } from 'node:fs'
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { itPosix, symlinkDir } from '../testing/posix'
import { NodeKbFileSystem } from './plugin-kb-fs'

describe('NodeKbFileSystem', () => {
  let dir = ''
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'plugin-kb-fs-'))
    await mkdir(join(dir, 'projects', 'paradise'), { recursive: true })
    await mkdir(join(dir, 'projects', 'plugin'), { recursive: true })
    await writeFile(join(dir, 'projects', 'a.md'), '# A\nbody')
    await writeFile(join(dir, 'projects', 'paradise', 'b.md'), '# B')
    await writeFile(join(dir, 'projects', 'paradise', 'notes.txt'), 'ignored')
    await writeFile(join(dir, 'projects', 'plugin', 'skip.md'), '# skip')
  })
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('lists .md recursively, skips excludeDirs and non-md, tolerates a missing root', async () => {
    const fs = new NodeKbFileSystem()
    const found = await fs.listMarkdown(join(dir, 'projects'), ['plugin'])
    expect(found.sort()).toEqual(
      [join(dir, 'projects', 'a.md'), join(dir, 'projects', 'paradise', 'b.md')].sort(),
    )
    expect(await fs.listMarkdown(join(dir, 'does-not-exist'), [])).toEqual([])
    expect(await fs.readText(join(dir, 'projects', 'a.md'))).toBe('# A\nbody')
    expect(await fs.mtimeMs(join(dir, 'projects', 'a.md'))).toBeGreaterThan(0)
  })

  it('propagates a non-ENOENT readdir error instead of silently returning [] (2026-07-20 incident)', async () => {
    // A transient error (ESTALE/EIO/EACCES/ENOTCONN — a disk or network hiccup, e.g. right after the
    // remote host it's mounted from reboots) must NOT look identical to "this content root doesn't
    // exist": the ingestor's full-pull tombstone derivation treats an empty listing as authoritative
    // and deletes every live document at the source. Real incident: this exact swallow tombstoned 229
    // live pk documents when a stale mount hiccupped during a host reboot window.
    const stale = new Error('stale file handle') as NodeJS.ErrnoException
    stale.code = 'ESTALE'
    const spy = jest.spyOn(fsp, 'readdir').mockRejectedValueOnce(stale)
    const fs = new NodeKbFileSystem()
    await expect(fs.listMarkdown(join(dir, 'projects'), [])).rejects.toThrow('stale file handle')
    spy.mockRestore()
  })

  // readdir(withFileTypes) reports a symlink as neither isDirectory() nor isFile(), so both used to
  // be skipped with no diagnostic, and the ingestor's full-pull tombstone derivation then DELETES
  // documents that a real directory served until it was replaced by a link to one.
  // A directory link is made by `symlinkDir`, which Windows can create too; a FILE link has no
  // unprivileged Windows equivalent, so its case is a test of its own.
  it('follows a symlinked directory instead of dropping it', async () => {
    const linked = await mkdtemp(join(tmpdir(), 'plugin-kb-fs-link-'))
    try {
      await mkdir(join(linked, 'real'), { recursive: true })
      await writeFile(join(linked, 'real', 'shared.md'), '# shared')
      const root = join(linked, 'root')
      await mkdir(root)
      symlinkDir(join(linked, 'real'), join(root, 'linked-dir'))

      const found = await new NodeKbFileSystem().listMarkdown(root, [])
      expect(found).toEqual([join(root, 'linked-dir', 'shared.md')])
    } finally {
      await rm(linked, { recursive: true, force: true })
    }
  })

  itPosix('follows a symlinked .md file instead of dropping it', async () => {
    const linked = await mkdtemp(join(tmpdir(), 'plugin-kb-fs-link-'))
    try {
      await writeFile(join(linked, 'loose.md'), '# loose')
      const root = join(linked, 'root')
      await mkdir(root)
      await symlink(join(linked, 'loose.md'), join(root, 'linked.md'))

      const found = await new NodeKbFileSystem().listMarkdown(root, [])
      expect(found).toEqual([join(root, 'linked.md')])
    } finally {
      await rm(linked, { recursive: true, force: true })
    }
  })

  it('does not loop forever on a symlink cycle, and ignores a broken link', async () => {
    const cyclic = await mkdtemp(join(tmpdir(), 'plugin-kb-fs-cycle-'))
    try {
      await mkdir(join(cyclic, 'a'), { recursive: true })
      await writeFile(join(cyclic, 'a', 'x.md'), '# x')
      symlinkDir(cyclic, join(cyclic, 'a', 'up'))
      // A broken link points at nothing, so whether it was meant for a file or a directory is moot.
      symlinkDir(join(cyclic, 'nothing-here.md'), join(cyclic, 'a', 'dangling.md'))

      const found = await new NodeKbFileSystem().listMarkdown(cyclic, [])
      expect(found).toEqual([join(cyclic, 'a', 'x.md')])
    } finally {
      await rm(cyclic, { recursive: true, force: true })
    }
  })

  it('still skips a symlinked directory whose name is excluded', async () => {
    const ex = await mkdtemp(join(tmpdir(), 'plugin-kb-fs-excl-'))
    try {
      await mkdir(join(ex, 'real'), { recursive: true })
      await writeFile(join(ex, 'real', 'p.md'), '# p')
      const root = join(ex, 'root')
      await mkdir(root)
      symlinkDir(join(ex, 'real'), join(root, 'plugin'))
      expect(await new NodeKbFileSystem().listMarkdown(root, ['plugin'])).toEqual([])
    } finally {
      await rm(ex, { recursive: true, force: true })
    }
  })
})
