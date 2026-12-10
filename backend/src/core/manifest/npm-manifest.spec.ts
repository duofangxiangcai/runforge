import { readNpmManifest } from './npm-manifest'

describe('readNpmManifest', () => {
  it('reads name, version, workspaces and every dependency section with versions', () => {
    const out = readNpmManifest(
      JSON.stringify({
        name: '@workbench-demo/sampleapp-frontend',
        version: '7.10.0',
        workspaces: ['packages/ui', 'packages/*'],
        dependencies: { '@workbench-demo/ui-kit': '^3.2.0', rxjs: '~7.8.1' },
        devDependencies: { typescript: '5.6.2' },
        peerDependencies: { '@angular/core': '>=18' },
        optionalDependencies: { fsevents: '*' },
      }),
    )
    expect(out).toEqual({
      ok: true,
      value: {
        name: '@workbench-demo/sampleapp-frontend',
        version: '7.10.0',
        workspaces: ['packages/ui', 'packages/*'],
        dependencies: [
          { section: 'dependencies', name: '@workbench-demo/ui-kit', version: '^3.2.0' },
          { section: 'dependencies', name: 'rxjs', version: '~7.8.1' },
          { section: 'devDependencies', name: 'typescript', version: '5.6.2' },
          { section: 'peerDependencies', name: '@angular/core', version: '>=18' },
          { section: 'optionalDependencies', name: 'fsevents', version: '*' },
        ],
      },
    })
  })

  it('reads the object form of workspaces and skips what is not a string', () => {
    const out = readNpmManifest(
      JSON.stringify({
        workspaces: { packages: ['a', 7] },
        dependencies: { x: 1, y: '1.0.0' },
        devDependencies: ['not', 'an', 'object'],
      }),
    )
    expect(out).toEqual({
      ok: true,
      value: {
        workspaces: ['a'],
        dependencies: [{ section: 'dependencies', name: 'y', version: '1.0.0' }],
      },
    })
  })

  it('answers malformed for text that is not a JSON object', () => {
    expect(readNpmManifest('{')).toEqual({ ok: false, reason: 'malformed' })
    expect(readNpmManifest('[]')).toEqual({ ok: false, reason: 'malformed' })
    expect(readNpmManifest('null')).toEqual({ ok: false, reason: 'malformed' })
  })
})
