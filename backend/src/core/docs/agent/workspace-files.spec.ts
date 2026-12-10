import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { NodeWorkspaceFiles, WorkspacePathError, workspaceFile } from './workspace-files'

describe('workspaceFile', () => {
  it('resolves a page inside the root', () => {
    expect(workspaceFile('/chain', 'guidelines/node.md')).toBe(
      resolve('/chain', 'guidelines/node.md'),
    )
  })

  it('refuses a path that climbs above the root', () => {
    expect(() => workspaceFile('/chain', '../other/node.md')).toThrow(WorkspacePathError)
  })

  it('refuses a path that climbs out and back in under a sibling that starts the same', () => {
    expect(() => workspaceFile('/chain', '../chain-two/node.md')).toThrow(WorkspacePathError)
  })

  it('refuses an absolute path', () => {
    expect(() => workspaceFile('/chain', resolve('/etc/passwd'))).toThrow(WorkspacePathError)
  })

  it('refuses the root itself, which is a directory and never a page', () => {
    expect(() => workspaceFile('/chain', '.')).toThrow(WorkspacePathError)
  })

  // MEASURED against the compiled tree before this guard existed:
  //   workspaceFile(root, '.git/hooks/pre-push') -> <root>\.git\hooks\pre-push
  //   workspaceFile(root, '.git/config')         -> <root>\.git\config
  //   workspaceFile(root, '../escape.md')        -> REFUSED
  // The path of a draft piece is the MODEL's, so those two were a model writing a hook and a
  // repository config into the clone, invisibly: git never puts `.git/` into a diff.
  it.each(['.git/hooks/pre-push', '.git/config'])('refuses %s', (path) => {
    expect(() => workspaceFile('/chain', path)).toThrow(WorkspacePathError)
  })

  it('refuses every spelling of .git a filesystem here would still open', () => {
    for (const path of [
      '.GIT/config',
      '.Git/hooks/pre-push',
      '.git./config',
      '.git /config',
      'git~1/config',
      '.git::$INDEX_ALLOCATION/config',
      // At any depth, and through a backslash as well: `resolve` reads one as a separator on
      // Windows, so a guard that only split on `/` would let this through on the platform where it
      // matters most.
      'guidelines/.git/config',
      'guidelines\\.git\\config',
      'a/b/.git',
    ]) {
      expect(() => workspaceFile('/chain', path)).toThrow(WorkspacePathError)
    }
  })

  it('says which path it refused and why, rather than only that it refused', () => {
    expect(() => workspaceFile('/chain', '.git/config')).toThrow(/\.git\/config/)
    expect(() => workspaceFile('/chain', '.git/config')).toThrow(/never appears in a diff/)
  })

  it('still resolves a page whose name merely starts with .git', () => {
    expect(workspaceFile('/chain', '.gitignore')).toBe(resolve('/chain', '.gitignore'))
  })

  it('does not refuse a workspace root that itself sits under a .git directory', () => {
    // The check is on the path the model WROTE, not on the resolved name, so a server that keeps
    // its workspaces somewhere unfortunate stays usable.
    expect(workspaceFile('/srv/.git/ws', 'memory.md')).toBe(resolve('/srv/.git/ws', 'memory.md'))
  })
})

describe('NodeWorkspaceFiles', () => {
  let root = ''

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'wp405-workspace-files-'))
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  it('writes a page under a directory that is not there yet, reads it and removes it', async () => {
    const files = new NodeWorkspaceFiles()
    await files.write(root, 'guidelines/node.md', '# Node\n')
    expect(await files.read(root, 'guidelines/node.md')).toBe('# Node\n')
    await files.remove(root, 'guidelines/node.md')
    expect(await files.read(root, 'guidelines/node.md')).toBeNull()
  })

  it('removes a page that is already gone without failing', async () => {
    await expect(new NodeWorkspaceFiles().remove(root, 'never-there.md')).resolves.toBeUndefined()
  })

  it('refuses a read outside the root instead of reporting a missing page', async () => {
    // The guard raises before the read, so it cannot be caught as ENOENT and turned into `null`.
    await expect(new NodeWorkspaceFiles().read(root, '../outside.md')).rejects.toThrow(
      WorkspacePathError,
    )
  })

  it('writes nothing into the clone own .git directory', async () => {
    // The last lock of the three on this door, asserted where a real write would happen: the two
    // above it are a parse and a resolve, and this is the one that would have put the file there.
    const files = new NodeWorkspaceFiles()
    await expect(files.write(root, '.git/hooks/pre-push', '#!/bin/sh\n')).rejects.toThrow(
      WorkspacePathError,
    )
    await expect(files.write(root, '.git/config', '[core]\n')).rejects.toThrow(WorkspacePathError)
    expect(existsSync(join(root, '.git'))).toBe(false)
  })
})
