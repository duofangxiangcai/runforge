import { detectLanguage, parseConfiguredLang, resolveSourceLang } from './language'

// The fixtures are the real corpus, not invented sentences: every one of them is an excerpt of a
// page this deployment has actually ingested (the document id is named above each), shortened to the
// first few hundred characters and with the dashes their authors used replaced, which changes no
// word the profile counts. Invented prose would prove the detector reads invented prose.
//
// The whole measurement behind these cases: run over all 273 GitLab documents of the local index,
// the profile answers 252 German, 18 English, 1 Chinese and 2 `unknown`, against the single
// hardcoded `'en'` every one of them carried before.

// gitlab:bitbucket/PARUT/paradise-knowledge/projects/helm/rancher-catalog
const GERMAN_PAGE = `# Rancher-Katalog-Struktur & questions.yml

Wie das HELM-Repo ([Hub](./helm.md)) als **Rancher-Chart-Katalog** aufgebaut ist und wie das
Install-Formular (\`questions.yml\`) genutzt wird. Maßgeblich ist die Rancher-Doku "Create Apps",
das Repo folgt ihr exakt.

## Katalog-Layout

Git-basierter Katalog, **kein** Helm-HTTP-Repo (kein \`index.yaml\`). Layout
\`charts/<Application Name>/<App Version>/\`:

- **\`charts/<name>/\`**: der **Verzeichnisname** ist der **Chart-Name in der Rancher-UI**
  (\`paradise-global\`, \`paradise-instanz\`). Dieser Name wird auch im Katalog angezeigt, wenn ein
  Cluster die App installiert.
`

// gitlab:bitbucket/PARUT/paradise-knowledge/projects/reach-b2c/keycloak-tier-setup
const ENGLISH_PAGE = `# Keycloak tier-credential setup (per environment)

How to provision the Keycloak realm and client that the REACH-B2C tier credential (Nuxt to service
\`client_credentials\` bearer, service-foundation spec 23) needs in an environment that has not run
REACH-B2C before. **Deliberately not** the classic PSA per-instance realm, because a dedicated realm
keeps the tier's trust domain separate from the Keycloak that PSA and Paradise operate.

## 1. Create the realm

1. Open the environment's Keycloak and sign in as an administrator.
2. Create a realm with the name that the deployment expects, and leave the rest at its defaults.
`

// gitlab:bitbucket/PARUT/paradise-knowledge/projects/sampleapp/fixes/n-idor-1-user-patch-id.zh
// The Chinese translation of a fix page. In English: a heading naming the hardening of the anonymous
// merge patch on `PATCH /users/{id}`, a line saying the German original is linked beside it, and the
// decision that variant B (service authentication with an API key) was implemented.
const CHINESE_PAGE = `# N-IDOR-1 给常规 \`PATCH /users/{id}\`(pca)的匿名 Merge-Patch 加固

> N-IDOR-1 的修复文档(中文版,德文版见 [n-idor-1-user-patch-id.md](./n-idor-1-user-patch-id.md))。

**Finding:** \`N-IDOR-1\` 见 [sampleapp-vulnerabilities.md](../sampleapp-vulnerabilities.md)。
严重度:**HIGH**(实际影响 = 匿名覆写任意客户全档案)。

> **决定已定(2026-06-16):方案 B(Service-Auth,X-API-KEY)已实现。**
> 依据当前代码现状,该守卫在两条线上都只是约三行代码。
`

// gitlab:bitbucket/PARUT/paradise-knowledge/guidelines/coding-guidelines.sources
const LINK_LIST_PAGE = `# Quellen: coding-guidelines.md

Externe Referenzen zur Internetrecherche der Sprach-Guidelines (Stand 2026-06).

## Java
- Effective Java / Clean Code: https://javapro.io/2025/11/25/best-practices-for-writing-clean-code-in-java/
- Optional & Null-Safety: https://medium.com/@faroukkraiem/javas-optional-not-so-obvious-mastering-null-safety
- Records Best Practices: https://www.javacodegeeks.com/2025/07/java-record-classes-best-practices-and-real-world-use-cases.html
`

describe('detectLanguage', () => {
  it('reads a German page of the real corpus as German, not as the hardcoded English', () => {
    expect(detectLanguage(GERMAN_PAGE)).toBe('de')
  })

  it('reads an English page of the same corpus as English', () => {
    expect(detectLanguage(ENGLISH_PAGE)).toBe('en')
  })

  it('reads the Chinese translation as Chinese', () => {
    expect(detectLanguage(CHINESE_PAGE)).toBe('zh')
  })

  it('keeps a German page German although its code block is English', () => {
    const fence = [
      '```yaml',
      '# the chart values a cluster app expects when it is installed from the catalog',
      'image:',
      '  repository: registry.example/paradise-global',
      '  tag: 7.10.2614',
      'ingress:',
      '  enabled: true',
      '  annotations:',
      '    kubernetes.io/ingress.class: nginx',
      '```',
    ].join('\n')
    expect(detectLanguage(`${GERMAN_PAGE}\n${fence}\n`)).toBe('de')
    // The same block on its own must not profile as German, or the case above would prove nothing.
    expect(detectLanguage(fence)).not.toBe('de')
  })

  it('does not read the English identifiers of a front-matter block as the page language', () => {
    const german = `---
copy-state: mirrored
origin: https://git.example/workbench-demo/handbook/-/blob/main/docs/rancher.md
code-paths:
  - repository: helm
    globs: ['charts/**']
---
${GERMAN_PAGE}`
    expect(detectLanguage(german)).toBe('de')
  })

  it('does not read a page as Chinese over a handful of quoted characters', () => {
    expect(detectLanguage(`${GERMAN_PAGE}\n\nDer Titel der Übersetzung lautet 用户手册.\n`)).toBe(
      'de',
    )
  })

  it('answers unknown for a page that is a list of links rather than prose', () => {
    expect(detectLanguage(LINK_LIST_PAGE)).toBe('unknown')
  })

  it('answers unknown for a stub instead of guessing English', () => {
    expect(detectLanguage('# Helm\n\nTBD.\n')).toBe('unknown')
    expect(detectLanguage('')).toBe('unknown')
  })

  it('is not fooled by the unterminated code fence that cutting the sample leaves behind', () => {
    const code = Array.from(
      { length: 400 },
      (_, i) => `const handler${i} = () => this.state.of(the.thing).that.is.not.prose()`,
    ).join('\n')
    // The fence opens inside the sample and closes far beyond its end, so everything the profile
    // still sees is code. The old hardcode would have called this English with full confidence.
    expect(detectLanguage(`# Snippets\n\n\`\`\`ts\n${code}\n\`\`\`\n`)).toBe('unknown')
  })
})

describe('resolveSourceLang', () => {
  it('detects the language when the source configured none', () => {
    expect(resolveSourceLang(GERMAN_PAGE, undefined, 'en')).toBe('de')
  })

  it('lets a configured language of the source override the profile', () => {
    expect(resolveSourceLang(GERMAN_PAGE, 'zh', 'en')).toBe('zh')
  })

  it('falls back only where the page cannot be profiled', () => {
    expect(resolveSourceLang(LINK_LIST_PAGE, undefined, 'de')).toBe('de')
    expect(resolveSourceLang(LINK_LIST_PAGE, undefined, 'en')).toBe('en')
  })
})

describe('parseConfiguredLang', () => {
  it('reads a language the deployment pinned', () => {
    expect(parseConfiguredLang('de', 'KB_GITLAB_LANG')).toBe('de')
    expect(parseConfiguredLang(' zh ', 'KB_GITLAB_LANG')).toBe('zh')
  })

  it('treats absent and blank alike as "ask the page"', () => {
    expect(parseConfiguredLang(undefined, 'KB_GITLAB_LANG')).toBeUndefined()
    expect(parseConfiguredLang('   ', 'KB_GITLAB_LANG')).toBeUndefined()
  })

  it('refuses a value outside the contract languages, naming the key', () => {
    expect(() => parseConfiguredLang('german', 'KB_GITLAB_LANG')).toThrow(
      /KB_GITLAB_LANG: must be one of de \| en \| zh \(got "german"\)/,
    )
  })
})
