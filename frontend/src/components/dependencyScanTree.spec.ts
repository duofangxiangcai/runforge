import { describe, expect, it } from 'vitest'
import type { ScanNode, ScanResult } from '@/stores/dependencyScan'
import {
  carrySelection,
  dependantsIndex,
  edgesToSave,
  initialSelection,
  nodesToSave,
  offeredDependants,
  offeredNamespaces,
  scanRows,
  tickDependants,
  tickNamespace,
} from './dependencyScanTree'

const node = (
  project: string,
  treeParent: string | null,
  over: Partial<ScanNode> = {},
): ScanNode => ({
  project,
  root: treeParent === null,
  depth: treeParent === null ? 0 : 1,
  treeParent,
  expanded: true,
  outcome: 'ok',
  manifests: ['pom.xml'],
  produces: [],
  scm: [],
  externals: [],
  externalsTruncated: false,
  unresolved: [],
  ...over,
})

const ev = (path: string, coordinate: string) => ({ path, section: 'dependencies', coordinate })

function result(): ScanResult {
  return {
    projectId: 1,
    line: 'default',
    roots: [{ project: 'example/pca', refFrom: 'line', ref: 'version/7.10', outcome: 'ok' }],
    index: { listing: 'ok', listed: 4, unchanged: 0, read: 4, failed: [], truncated: false },
    indexedProjects: 4,
    tree: {
      nodes: [
        node('example/pca', null),
        node('example/core', 'example/pca', {
          externals: [{ kind: 'dependency', ...ev('pom.xml', 'com.fasterxml:jackson') }],
        }),
        node('example/psa', 'example/pca'),
      ],
      edges: [
        {
          consumer: 'example/core',
          provider: 'example/psa',
          kind: 'dependency',
          evidence: [ev('pom.xml', 'x:psa')],
        },
        {
          consumer: 'example/pca',
          provider: 'example/core',
          kind: 'parent',
          evidence: [ev('pom.xml', 'x:core')],
        },
        {
          consumer: 'example/pca',
          provider: 'example/psa',
          kind: 'dependency',
          evidence: [ev('svc/pom.xml', 'x:psa')],
        },
        {
          consumer: 'example/pca',
          provider: 'example/psa',
          kind: 'bom',
          evidence: [ev('pom.xml', 'x:psa-bom')],
        },
      ],
      truncated: { depth: false, nodes: false },
    },
  }
}

describe('scanRows', () => {
  it('lists each repository once, under the one that first led to it, with its edges', () => {
    const rows = scanRows(result())
    expect(rows.map((r) => [r.project, r.depth])).toEqual([
      ['example/pca', 0],
      ['example/core', 1],
      ['example/psa', 1],
    ])
    expect(rows[0].incoming).toEqual([])
    expect(rows[2].incoming.map((e) => e.kind)).toEqual(['dependency', 'bom'])
    expect(rows[2].alsoUsedBy).toEqual(['example/core'])
  })

  // External or unknown coordinates are no repository the project could hold: they stay with the
  // repository that names them and never become rows.
  it('keeps the external coordinates with their repository instead of listing them as rows', () => {
    const rows = scanRows(result())
    expect(rows.map((r) => r.externals.map((x) => x.coordinate))).toEqual([
      [],
      ['com.fasterxml:jackson'],
      [],
    ])
    expect(rows.some((r) => r.project.includes('jackson'))).toBe(false)
    expect(rows.map((r) => r.externalsMore)).toEqual([false, false, false])
  })

  it('carries the ref a start repository was read at', () => {
    const [root, core] = scanRows(result())
    expect(root.root).toEqual(expect.objectContaining({ ref: 'version/7.10', refFrom: 'line' }))
    expect(core.root).toBeUndefined()
  })
})

describe('the selection', () => {
  it('starts with the project members the scan found, with their roles', () => {
    expect(
      initialSelection(
        [
          { repo: 'Example/pca', role: 'write' },
          { repo: 'example/elsewhere', role: 'read' },
        ],
        result(),
      ),
    ).toEqual({ 'example/pca': 'write' })
  })

  // Addendum 2026-11-05, E3: a newly finished scan, or a changed set, keeps what the admin ticked
  // in the dialog. A member's role comes from the set, unless the admin changed it in the dialog.
  describe('carried to a new scan or a changed set', () => {
    const write = (repo: string) => ({ repo, role: 'write' as const })
    const read = (repo: string) => ({ repo, role: 'read' as const })

    it('takes a member role from the set when the tick only showed the role it had', () => {
      // The role was changed on the page: the tick showed the old one and must not revert it.
      expect(
        carrySelection(
          { 'example/pca': 'write' },
          [write('example/pca')],
          [read('example/pca')],
          result(),
        ),
      ).toEqual({ 'example/pca': 'read' })
    })

    it('keeps a role the admin changed in the dialog for a member', () => {
      expect(
        carrySelection(
          { 'example/pca': 'read' },
          [write('example/pca')],
          [write('example/pca')],
          result(),
        ),
      ).toEqual({ 'example/pca': 'read' })
    })

    it('keeps the ticks of repositories that are no member, by name, role included', () => {
      expect(
        carrySelection(
          { 'example/pca': 'write', 'example/psa': 'write', 'example/gone': 'read' },
          [write('example/pca')],
          [write('Example/PCA')],
          result(),
        ),
      ).toEqual({ 'example/pca': 'write', 'example/psa': 'write' })
    })

    it('drops the tick of a repository that left the set when the tick only showed its role', () => {
      expect(
        carrySelection({ 'example/core': 'read' }, [read('example/core')], [], result()),
      ).toEqual({})
    })

    it('starts with the members the scan found when nothing was ticked before', () => {
      expect(carrySelection({}, [], [write('example/pca'), read('example/x')], result())).toEqual({
        'example/pca': 'write',
      })
    })
  })

  it('saves the edges between repositories in the project after the save, one per pair', () => {
    const selected = { 'example/psa': 'read' as const }
    expect(edgesToSave(result(), selected, [{ repo: 'example/pca' }])).toEqual([
      { consumer: 'example/pca', provider: 'example/psa' },
    ])
    expect(
      edgesToSave(result(), { ...selected, 'example/core': 'write' }, [{ repo: 'example/pca' }]),
    ).toHaveLength(3)
  })

  it('writes every ticked repository with its role, in tree order', () => {
    expect(nodesToSave(result(), { 'example/psa': 'read', 'example/core': 'write' })).toEqual([
      { repo: 'example/core', role: 'write' },
      { repo: 'example/psa', role: 'read' },
    ])
  })
})

// Addendum 2026-11-05 "entering many repositories", E6: in the scan dialog a namespace action ticks
// every offered row of that namespace (a member is no offer), and only rows the scan found.
describe('namespace ticks', () => {
  function wide(): ScanResult {
    const r = result()
    r.tree.nodes.push(node('other/lib', 'example/core'), node('Example/Extra', 'example/core'))
    return r
  }
  const members = [{ repo: 'example/pca', role: 'write' as const }]

  it('offers the namespaces of the rows that are no member, each once, sorted', () => {
    expect(offeredNamespaces(scanRows(wide()), members)).toEqual(['example', 'other'])
    expect(
      offeredNamespaces(scanRows(result()), [
        ...members,
        { repo: 'Example/core' },
        { repo: 'example/psa' },
      ]),
    ).toEqual([])
  })

  it('ticks every offered row of the namespace as read, keeps a tick it finds, and nothing else', () => {
    const rows = scanRows(wide())
    const selected = { 'example/pca': 'write' as const, 'example/psa': 'write' as const }
    expect(tickNamespace(rows, members, selected, 'Example')).toEqual({
      'example/pca': 'write',
      'example/psa': 'write',
      'example/core': 'read',
      'example/extra': 'read',
    })
    expect(tickNamespace(rows, members, {}, 'nowhere')).toEqual({})
  })
})

// Addendum 2026-11-05, E6: tick every offered row that depends on a chosen row, computed from the
// scan's edges alone. app -> svc -> lib <-> util (lib and util use each other), app -> util.
describe('dependant ticks', () => {
  const edge = (consumer: string, provider: string) => ({
    consumer,
    provider,
    kind: 'dependency' as const,
    evidence: [ev('pom.xml', `x:${provider}`)],
  })
  function chain(): ScanResult {
    const r = result()
    r.roots = [{ project: 'example/app', refFrom: 'line', ref: 'main', outcome: 'ok' }]
    r.tree.nodes = [
      node('example/app', null),
      node('example/svc', 'example/app'),
      node('example/util', 'example/app'),
      node('Example/Lib', 'example/svc', { depth: 2 }),
    ]
    r.tree.edges = [
      edge('example/app', 'example/svc'),
      edge('example/app', 'example/util'),
      edge('example/svc', 'Example/Lib'),
      edge('Example/Lib', 'example/util'),
      edge('example/util', 'Example/Lib'),
      // A consumer the scan did not place as a row (cut by its cap) is never ticked.
      edge('example/unplaced', 'example/util'),
    ]
    return r
  }
  const members = [{ repo: 'Example/app', role: 'write' as const }]

  it('offers the direct dependants of a row that are rows and no member', () => {
    expect(offeredDependants(chain(), members, 'example/util', false)).toEqual(['Example/Lib'])
    expect(offeredDependants(chain(), members, 'example/svc', false)).toEqual([])
    expect(offeredDependants(chain(), [], 'example/svc', false)).toEqual(['example/app'])
  })

  it('offers the dependants of dependants behind the transitive switch, and stops at a cycle', () => {
    expect(offeredDependants(chain(), members, 'Example/UTIL', true)).toEqual([
      'Example/Lib',
      'example/svc',
    ])
    expect(offeredDependants(chain(), [], 'example/util', true)).toEqual([
      'example/app',
      'Example/Lib',
      'example/svc',
    ])
  })

  it('answers every row from one index, the same as one row at a time', () => {
    const index = dependantsIndex(chain(), members)
    for (const transitive of [false, true]) {
      for (const n of chain().tree.nodes) {
        expect(index(n.project, transitive)).toEqual(
          offeredDependants(chain(), members, n.project, transitive),
        )
      }
    }
    expect(index('example/util', true)).toEqual(['Example/Lib', 'example/svc'])
  })

  it('ticks them as read, keeps a tick it finds, and touches nothing else', () => {
    const selected = { 'example/svc': 'write' as const }
    expect(tickDependants(chain(), members, selected, 'example/util', false)).toEqual({
      'example/svc': 'write',
      'example/lib': 'read',
    })
    expect(tickDependants(chain(), members, selected, 'example/util', true)).toEqual({
      'example/svc': 'write',
      'example/lib': 'read',
    })
    expect(tickDependants(chain(), members, {}, 'example/app', true)).toEqual({})
  })
})
