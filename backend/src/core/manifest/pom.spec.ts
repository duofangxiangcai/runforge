import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { POM_MAX_BYTES, readPom } from './pom'

const fixture = (path: string): string =>
  readFileSync(join(__dirname, '__fixtures__', 'poms', path), 'utf8')

const ok = (xml: string) => {
  const out = readPom(xml)
  if (!out.ok) throw new Error(`expected a pom, got ${out.reason}`)
  return out.value
}

describe('readPom', () => {
  it('reads coordinates, parent, packaging, properties and scm of a parent pom', () => {
    const pom = ok(fixture('platform-parent/pom.xml'))
    expect(pom).toMatchObject({
      groupId: 'de.example.platform',
      artifactId: 'platform-parent',
      version: '4.1.0',
      packaging: 'pom',
      parent: {
        groupId: 'org.springframework.boot',
        artifactId: 'spring-boot-starter-parent',
        version: '3.3.4',
        relativePath: '',
      },
      properties: {
        'java.version': '17',
        'psa.client.version': '5.15.3',
        'platform.bom.version': '4.1.0',
      },
      modules: [],
      dependencies: [],
    })
    // The predefined XML entities are decoded; nothing else is expanded.
    expect(pom.scm).toEqual({
      url: 'https://git.example.invalid/workbench-demo/platform-parent?view=tree&ref=main',
      connection: 'scm:git:https://git.example.invalid/workbench-demo/platform-parent.git',
    })
    expect(pom.managedDependencies).toEqual([
      {
        groupId: 'de.example.psa',
        artifactId: 'psa-customer-client',
        version: '${psa.client.version}',
      },
    ])
  })

  it('keeps an import-scope BOM with its type and scope, uninterpolated', () => {
    const pom = ok(fixture('sampleapp-core/pom.xml'))
    expect(pom.version).toBe('${revision}')
    expect(pom.managedDependencies).toEqual([
      {
        groupId: 'de.example.platform',
        artifactId: 'platform-bom',
        version: '${platform.bom.version}',
        type: 'pom',
        scope: 'import',
      },
    ])
    expect(pom.dependencies.map((d) => `${d.groupId}:${d.artifactId}`)).toEqual([
      'de.example.psa:psa-customer-client',
      'com.fasterxml.jackson.core:jackson-databind',
      'org.junit.jupiter:junit-jupiter',
    ])
    expect(pom.dependencies[2].scope).toBe('test')
    expect(pom.packaging).toBe('jar')
  })

  it('reads the modules of an aggregator and leaves groupId to the parent', () => {
    const pom = ok(fixture('sampleapp-pca/pom.xml'))
    expect(pom.modules).toEqual(['pca-model', 'pca-service'])
    expect(pom.groupId).toBeUndefined()
    expect(pom.parent?.groupId).toBe('de.example.sampleapp')
  })

  it('reads a single dependency and a single module as a list', () => {
    const pom = ok(`<project><artifactId>a</artifactId>
      <modules><module>one</module></modules>
      <dependencies><dependency><groupId>g</groupId><artifactId>x</artifactId>
        <optional>true</optional></dependency></dependencies></project>`)
    expect(pom.modules).toEqual(['one'])
    expect(pom.dependencies).toEqual([{ groupId: 'g', artifactId: 'x', optional: true }])
  })

  it('skips a dependency without coordinates instead of inventing one', () => {
    const pom = ok(`<project><artifactId>a</artifactId><dependencies>
      <dependency><artifactId>x</artifactId></dependency>
      <dependency><groupId>g</groupId><artifactId>y</artifactId></dependency>
    </dependencies></project>`)
    expect(pom.dependencies).toEqual([{ groupId: 'g', artifactId: 'y' }])
  })

  it('refuses a DOCTYPE, so no entity can be declared, let alone expanded', () => {
    const xxe = `<?xml version="1.0"?>
      <!DOCTYPE project [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
      <project><artifactId>&xxe;</artifactId></project>`
    expect(readPom(xxe)).toEqual({ ok: false, reason: 'doctype' })
    const bomb = `<!DOCTYPE lolz [<!ENTITY lol "lol"><!ENTITY lol2 "&lol;&lol;">]>
      <project><artifactId>&lol2;</artifactId></project>`
    expect(readPom(bomb)).toEqual({ ok: false, reason: 'doctype' })
  })

  it('leaves an undeclared entity reference as text', () => {
    const pom = ok('<project><artifactId>a&unknown;b</artifactId></project>')
    expect(pom.artifactId).toBe('a&unknown;b')
  })

  it('answers malformed, not-a-pom and too-large as failures, not as empty poms', () => {
    expect(readPom('<project><artifactId>a</project>')).toEqual({ ok: false, reason: 'malformed' })
    expect(readPom('<settings><x>1</x></settings>')).toEqual({ ok: false, reason: 'not-a-pom' })
    expect(readPom('<project><groupId>g</groupId></project>')).toEqual({
      ok: false,
      reason: 'not-a-pom',
    })
    const big = `<project><artifactId>a</artifactId><!--${'x'.repeat(POM_MAX_BYTES)}--></project>`
    expect(readPom(big)).toEqual({ ok: false, reason: 'too-large' })
  })

  it('refuses a tag named like a prototype key rather than writing it anywhere', () => {
    for (const key of ['__proto__', 'constructor']) {
      const xml = `<project><artifactId>a</artifactId><properties><${key}>1</${key}></properties></project>`
      expect(readPom(xml)).toEqual({ ok: false, reason: 'malformed' })
    }
    expect(Object.getPrototypeOf(ok(fixture('platform-bom/pom.xml')).properties)).toBeNull()
  })
})
