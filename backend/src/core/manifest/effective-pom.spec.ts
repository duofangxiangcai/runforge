import { FIXTURE_REPOS, fixturePom } from './__fixtures__/poms'
import {
  effectivePom,
  interpolate,
  MAX_PARENT_DEPTH,
  parentChain,
  type LocatedPom,
} from './effective-pom'
import type { PomModel } from './pom'

const located: LocatedPom[] = Object.entries(FIXTURE_REPOS).flatMap(([project, paths]) =>
  paths.map((path) => ({ project, path, pom: fixturePom(project, path) })),
)

const groupOf = (p: PomModel) => p.groupId ?? p.parent?.groupId
const byCoordinate = (list: LocatedPom[]) => (groupId: string, artifactId: string) =>
  list.find((l) => groupOf(l.pom) === groupId && l.pom.artifactId === artifactId)

const at = (project: string, path = 'pom.xml') =>
  located.find((l) => l.project === project && l.path === path)!

const pom = (xml: string): PomModel => ({
  artifactId: 'x',
  packaging: 'jar',
  modules: [],
  properties: Object.assign(Object.create(null) as Record<string, string>, {}),
  dependencies: [],
  managedDependencies: [],
  ...(JSON.parse(xml) as Partial<PomModel>),
})

describe('interpolate', () => {
  const props: Record<string, string> = {
    a: '1',
    b: '${a}.2',
    self: '${self}',
    x: '${y}',
    y: '${x}',
    wide: '${b}${b}${b}${b}${b}${b}${b}${b}',
  }
  const lookup = (key: string) => props[key]

  it('resolves nested references and reports what it cannot', () => {
    expect(interpolate('v${b}-${missing}', lookup)).toEqual({
      value: 'v1.2-${missing}',
      unresolved: ['missing'],
    })
  })

  it('stops at a cycle instead of looping', () => {
    expect(interpolate('${self}', lookup).unresolved).toEqual(['self'])
    expect(interpolate('${x}', lookup)).toEqual({ value: '${x}', unresolved: ['x'] })
  })

  it('stops at the depth guard on a long chain', () => {
    const chain: Record<string, string> = {}
    for (let i = 0; i < 40; i++) chain[`p${i}`] = `\${p${i + 1}}`
    chain.p40 = 'end'
    const out = interpolate('${p0}', (k) => chain[k])
    expect(out.value).not.toBe('end')
    expect(out.unresolved.length).toBe(1)
  })

  it('bounds the total expansion of a reference that fans out', () => {
    const fan: Record<string, string> = {}
    for (let i = 0; i < 12; i++) fan[`f${i}`] = `\${f${i + 1}}\${f${i + 1}}`
    fan.f12 = 'z'
    const out = interpolate('${f0}', (k) => fan[k])
    expect(out.value.length).toBeLessThan(5_000)
    expect(out.unresolved.length).toBeGreaterThan(0)
  })

  it('leaves a string without references untouched', () => {
    expect(interpolate('plain', lookup)).toEqual({ value: 'plain', unresolved: [] })
  })
})

describe('parentChain', () => {
  it('walks the merged parent chain across repositories, nearest first', () => {
    const chain = parentChain(at('workbench-demo/sampleapp-pca', 'pca-service/pom.xml'), (parent) =>
      byCoordinate(located)(parent.groupId, parent.artifactId),
    )
    expect(chain.ancestors.map((a) => `${a.project}:${a.path}`)).toEqual([
      'workbench-demo/sampleapp-pca:pom.xml',
      'workbench-demo/sampleapp-core:pom.xml',
      'workbench-demo/platform-parent:pom.xml',
    ])
    // The last parent is no indexed project's: the chain ends there and names it.
    expect(chain.stop).toBe('external')
    expect(chain.external).toMatchObject({ artifactId: 'spring-boot-starter-parent' })
  })

  it('stops at a cycle', () => {
    const a: LocatedPom = {
      project: 'workbench-demo/a',
      path: 'pom.xml',
      pom: pom(
        '{"groupId":"g","artifactId":"a","parent":{"groupId":"g","artifactId":"b","version":"1"}}',
      ),
    }
    const b: LocatedPom = {
      project: 'workbench-demo/b',
      path: 'pom.xml',
      pom: pom(
        '{"groupId":"g","artifactId":"b","parent":{"groupId":"g","artifactId":"a","version":"1"}}',
      ),
    }
    const chain = parentChain(a, (p) => byCoordinate([a, b])(p.groupId, p.artifactId))
    expect(chain.ancestors.map((x) => x.project)).toEqual(['workbench-demo/b'])
    expect(chain.stop).toBe('cycle')
  })

  it('stops at the depth guard', () => {
    const list: LocatedPom[] = []
    for (let i = 0; i < MAX_PARENT_DEPTH + 5; i++) {
      list.push({
        project: `workbench-demo/p${i}`,
        path: 'pom.xml',
        pom: pom(
          JSON.stringify({
            groupId: 'g',
            artifactId: `p${i}`,
            parent: { groupId: 'g', artifactId: `p${i + 1}`, version: '1' },
          }),
        ),
      })
    }
    const chain = parentChain(list[0], (p) => byCoordinate(list)(p.groupId, p.artifactId))
    expect(chain.ancestors).toHaveLength(MAX_PARENT_DEPTH)
    expect(chain.stop).toBe('depth')
  })

  it('ends without a stop when the root pom has no parent', () => {
    const chain = parentChain(at('workbench-demo/psa-customer', 'client/pom.xml'), (p) =>
      byCoordinate(located)(p.groupId, p.artifactId),
    )
    expect(chain.ancestors.map((a) => a.path)).toEqual(['pom.xml'])
    expect(chain.stop).toBeUndefined()
  })
})

describe('effectivePom', () => {
  const ancestorsOf = (l: LocatedPom) =>
    parentChain(l, (p) => byCoordinate(located)(p.groupId, p.artifactId)).ancestors.map(
      (a) => a.pom,
    )

  it('pins versions through properties of the parent chain and an import BOM', () => {
    const core = at('workbench-demo/sampleapp-core')
    const eff = effectivePom(core.pom, ancestorsOf(core))
    expect(eff).toMatchObject({
      groupId: 'de.example.sampleapp',
      artifactId: 'sampleapp-core',
      version: '7.10.0-SNAPSHOT',
      parent: { groupId: 'de.example.platform', artifactId: 'platform-parent', version: '4.1.0' },
    })
    expect(eff.managed).toEqual([
      expect.objectContaining({
        groupId: 'de.example.platform',
        artifactId: 'platform-bom',
        version: '4.1.0',
        section: 'dependencyManagement',
        bom: true,
      }),
    ])
    const deps = Object.fromEntries(eff.dependencies.map((d) => [d.artifactId, d]))
    // No version written: the parent's managed entry gives it, through its own property.
    expect(deps['psa-customer-client']).toMatchObject({ version: '5.15.3', versionFrom: 'managed' })
    expect(deps['jackson-databind']).toMatchObject({ version: '${jackson.version}' })
    expect(deps['junit-jupiter'].version).toBeUndefined()
    expect(eff.unresolved).toEqual(['jackson.version'])
  })

  it('reads project.* in a module in the module context, with inherited coordinates', () => {
    const service = at('workbench-demo/sampleapp-pca', 'pca-service/pom.xml')
    const eff = effectivePom(service.pom, ancestorsOf(service))
    expect(eff).toMatchObject({ groupId: 'de.example.sampleapp', version: '7.10.0-SNAPSHOT' })
    expect(eff.dependencies.map((d) => `${d.groupId}:${d.artifactId}:${d.version}`)).toEqual([
      'de.example.sampleapp:pca-model:7.10.0-SNAPSHOT',
      'de.example.psa:psa-customer-client:5.15.3',
    ])
    expect(eff.unresolved).toEqual([])
  })

  it('lets the nearest pom win a property and keeps the parent version as written', () => {
    const parent = pom('{"groupId":"g","artifactId":"p","version":"1","properties":{"v":"parent"}}')
    const child = pom(
      '{"artifactId":"c","parent":{"groupId":"g","artifactId":"p","version":"1"},' +
        '"properties":{"v":"child"},"dependencies":[{"groupId":"g","artifactId":"d","version":"${v}"}]}',
    )
    const eff = effectivePom(child, [parent])
    expect(eff.dependencies[0].version).toBe('child')
    expect(eff.version).toBe('1')
    expect(eff.groupId).toBe('g')
  })
})
