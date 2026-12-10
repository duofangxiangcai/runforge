import type { DocsSourceConfig, IndexKind } from '../docs/docs.types'

// One docs source for `DocsService`, with its git checkout replaced by jest mocks: the index lives at
// path `i`, `files` holds every other readable path, and anything else fails the way a missing file
// in a real checkout does (ENOENT). Shared by the service's own spec and the use-case specs that
// claim a scenario at the same seam, so the two cannot drift into different ideas of a source.
export interface StubSource {
  id: string
  cfg: DocsSourceConfig
  repo: {
    ensure: jest.Mock<Promise<undefined>, []>
    pull: jest.Mock<Promise<undefined>, []>
    sha: jest.Mock<Promise<string>, []>
    readFile: jest.Mock<Promise<string>, [string]>
  }
}

export function stubSource(
  id: string,
  index: string,
  files: Record<string, string> = {},
  kind: IndexKind = 'markdown-index',
): StubSource {
  const cfg: DocsSourceConfig = {
    id,
    label: `${id} label`,
    remote: `https://git.test/${id}.git`,
    indexPath: 'i',
    kind,
  }
  const repo = {
    ensure: jest.fn(async () => undefined),
    pull: jest.fn(async () => undefined),
    sha: jest.fn(async () => `sha-${id}`),
    readFile: jest.fn(async (p: string) => {
      if (p === 'i') {
        return index
      }
      if (p in files) {
        return files[p]
      }
      const err = new Error(
        `ENOENT: no such file or directory, open '/var/lib/workbench-demo/docs/${id}/${p}'`,
      )
      ;(err as NodeJS.ErrnoException).code = 'ENOENT'
      throw err
    }),
  }
  return { id, cfg, repo }
}
