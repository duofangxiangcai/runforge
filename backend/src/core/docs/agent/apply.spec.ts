import { applyChangeSet, ChangeSetApplyError } from './apply'
import type { WorkspaceFilesPort } from './workspace-files'

const ROOT = '/workspaces/chain-1'

// The port against a map, which is what makes every case here a statement about `applyChangeSet`
// and about nothing on disk. The key carries the root, so a call that dropped it would miss.
const inMemory = (
  root: string,
  initial: Record<string, string> = {},
): { map: Map<string, string>; files: WorkspaceFilesPort } => {
  const map = new Map<string, string>(
    Object.entries(initial).map(([path, content]) => [`${root}/${path}`, content]),
  )
  const files: WorkspaceFilesPort = {
    read: (at, path) => Promise.resolve(map.get(`${at}/${path}`) ?? null),
    write: (at, path, content) => {
      map.set(`${at}/${path}`, content)
      return Promise.resolve()
    },
    remove: (at, path) => {
      map.delete(`${at}/${path}`)
      return Promise.resolve()
    },
  }
  return { map, files }
}

describe('applyChangeSet', () => {
  it('writes a new page', async () => {
    const { map, files } = inMemory(ROOT)
    const applied = await applyChangeSet(
      ROOT,
      { pieces: [{ kind: 'write', path: 'guidelines/node.md', content: '# Node\n' }] },
      files,
    )
    expect(applied).toEqual([{ path: 'guidelines/node.md', kind: 'written' }])
    expect(map.get(`${ROOT}/guidelines/node.md`)).toBe('# Node\n')
  })

  it('replaces the whole content of a page that is already there', async () => {
    const { map, files } = inMemory(ROOT, { 'a.md': 'old\n' })
    await applyChangeSet(
      ROOT,
      { pieces: [{ kind: 'write', path: 'a.md', content: 'new\n' }] },
      files,
    )
    expect(map.get(`${ROOT}/a.md`)).toBe('new\n')
  })

  it('drops the named lines and leaves the rest of the page', async () => {
    const { map, files } = inMemory(ROOT, { 'a.md': '# Node\nthe stale sentence\nthe kept one\n' })
    const applied = await applyChangeSet(
      ROOT,
      { pieces: [{ kind: 'remove', path: 'a.md', lines: ['the stale sentence'] }] },
      files,
    )
    expect(applied).toEqual([{ path: 'a.md', kind: 'written' }])
    expect(map.get(`${ROOT}/a.md`)).toBe('# Node\nthe kept one\n')
  })

  it('drops one occurrence per named line, never every occurrence', async () => {
    // An empty line and a table rule appear many times. Removing every match would delete text
    // nobody named, and the ramifications report the user read named lines, not patterns.
    const { map, files } = inMemory(ROOT, { 'a.md': 'x\nsame\nkept\nsame\n' })
    await applyChangeSet(
      ROOT,
      { pieces: [{ kind: 'remove', path: 'a.md', lines: ['same'] }] },
      files,
    )
    expect(map.get(`${ROOT}/a.md`)).toBe('x\nkept\nsame\n')
  })

  it('deletes a page whose last line the removal takes', async () => {
    const { map, files } = inMemory(ROOT, { 'a.md': 'only line\n' })
    const applied = await applyChangeSet(
      ROOT,
      { pieces: [{ kind: 'remove', path: 'a.md', lines: ['only line'] }] },
      files,
    )
    expect(applied).toEqual([{ path: 'a.md', kind: 'deleted' }])
    expect(map.has(`${ROOT}/a.md`)).toBe(false)
  })

  it('refuses a removal naming a page the workspace does not hold', async () => {
    const { files } = inMemory(ROOT)
    await expect(
      applyChangeSet(ROOT, { pieces: [{ kind: 'remove', path: 'gone.md', lines: ['x'] }] }, files),
    ).rejects.toThrow(ChangeSetApplyError)
  })

  it('refuses a removal naming a line the page does not carry', async () => {
    const { map, files } = inMemory(ROOT, { 'a.md': 'kept\n' })
    await expect(
      applyChangeSet(ROOT, { pieces: [{ kind: 'remove', path: 'a.md', lines: ['never'] }] }, files),
    ).rejects.toThrow(ChangeSetApplyError)
    expect(map.get(`${ROOT}/a.md`)).toBe('kept\n')
  })

  it('applies two pieces that name one page in order', async () => {
    const { map, files } = inMemory(ROOT, { 'a.md': 'one\ntwo\n' })
    await applyChangeSet(
      ROOT,
      {
        pieces: [
          { kind: 'remove', path: 'a.md', lines: ['one'] },
          { kind: 'write', path: 'a.md', content: 'rewritten\n' },
        ],
      },
      files,
    )
    expect(map.get(`${ROOT}/a.md`)).toBe('rewritten\n')
  })
})
