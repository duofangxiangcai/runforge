import { parseDocsSources } from './docs-config'

describe('parseDocsSources', () => {
  it('parses a JSON array of sources', () => {
    const env = {
      DOCS_SOURCES: JSON.stringify([
        {
          id: 'standards',
          label: 'Engineering standards',
          remote: 'https://docs.example.com/workbench-demo/ai-first-development.git',
          indexPath: 'index.md',
          kind: 'markdown-index',
        },
        {
          id: 'pk',
          label: 'paradise-knowledge',
          remote: 'https://bitbucket.example.com/scm/parut/paradise-knowledge.git',
          indexPath: 'tooling/toc.json',
          kind: 'toc-json',
        },
      ]),
    }
    const out = parseDocsSources((k) => (env as Record<string, string>)[k])
    expect(out.map((s) => s.id)).toEqual(['standards', 'pk'])
    expect(out[1].kind).toBe('toc-json')
  })

  it('returns an empty list when unconfigured — docs.* then reports itself unavailable, never absent', () => {
    expect(parseDocsSources(() => undefined)).toEqual([])
  })

  it('rejects a malformed entry loudly rather than half-configuring the axis', () => {
    expect(() => parseDocsSources(() => JSON.stringify([{ id: 'x' }]))).toThrow(/remote/)
  })

  it('rejects an unknown index kind', () => {
    const bad = JSON.stringify([
      { id: 'x', label: 'X', remote: 'r', indexPath: 'i', kind: 'vector' },
    ])
    expect(() => parseDocsSources(() => bad)).toThrow(/kind/)
  })

  it('carries an optional per-source username, absent when not configured', () => {
    const raw = JSON.stringify([
      {
        id: 'gl',
        label: 'G',
        remote: 'r',
        indexPath: 'i',
        kind: 'markdown-index',
        username: 'oauth2',
      },
      { id: 'bb', label: 'B', remote: 'r', indexPath: 'i', kind: 'toc-json' },
    ])
    const out = parseDocsSources(() => raw)
    expect(out[0].username).toBe('oauth2')
    // No default is filled in here — the default belongs where it is used (DocsRepo), the config only reflects "what was configured".
    expect(out[1].username).toBeUndefined()
  })

  it('rejects a username that could break out of the credential helper', () => {
    const bad = JSON.stringify([
      {
        id: 'x',
        label: 'X',
        remote: 'r',
        indexPath: 'i',
        kind: 'toc-json',
        username: 'a"; cat /etc/passwd; #',
      },
    ])
    expect(() => parseDocsSources(() => bad)).toThrow(/username/)
  })

  it('rejects an empty username rather than sending a blank one to git', () => {
    const bad = JSON.stringify([
      { id: 'x', label: 'X', remote: 'r', indexPath: 'i', kind: 'toc-json', username: '' },
    ])
    expect(() => parseDocsSources(() => bad)).toThrow(/username/)
  })

  it('rejects duplicate ids — the id keys the route table', () => {
    const dup = JSON.stringify([
      { id: 'x', label: 'X', remote: 'r', indexPath: 'i', kind: 'markdown-index' },
      { id: 'x', label: 'Y', remote: 'r2', indexPath: 'i', kind: 'markdown-index' },
    ])
    expect(() => parseDocsSources(() => dup)).toThrow(/duplicate/)
  })
})

// id used to be the one field that was **not validated at all**, while it is at the same time a segment of a
// filesystem path and a segment of an environment variable name.
// Both consequences were measured (see the passage above DOCS_SOURCE_ID_RE):
//   (a) `ai-first` / `ai_first` / `ai.first` are three different accepted sources, but all three resolve to
//       DOCS_CREDENTIAL_AI_FIRST — adding a source that differs only in punctuation therefore amounts to
//       stealing the first source's token, and DocsRepo sends it to the newly added source's own remote, that
//       is, to a host it does not belong to.
//   (b) the id `../../../../etc/evil` makes the working copy land in /etc/evil.
// The injectivity half is pinned down by the exhaustive enumeration in docs.module.spec.ts (that is where
// credentialEnvKey is reachable in the first place); what is pinned down here is "these shapes cannot get in
// at all", and that the rejection message says which id it was and which rule was applied.
describe('parseDocsSources validates the source id — it is a path segment AND an env var name', () => {
  const withId = (id: unknown): string =>
    JSON.stringify([{ id, label: 'L', remote: 'r', indexPath: 'i', kind: 'toc-json' }])

  it.each([
    ['a .. escape', '../../../../etc/evil'],
    ['a bare ..', '..'],
    ['a path separator', 'a/b'],
    ['a backslash separator', 'a\\b'],
    ['a leading slash', '/pk'],
    ['a dot, which the env-key transform folds into _', 'ai.first'],
    ['an underscore, which collides with the transform of a hyphen', 'ai_first'],
    ['an uppercase letter, which collides with its own lowercase', 'AI-first'],
    ['a space', 'ai first'],
    ['a shell metacharacter', 'pk;rm -rf /'],
    ['a leading hyphen, which git would read as an option', '-pk'],
    ['a single dot', '.'],
  ])('refuses %s', (_label, id) => {
    expect(() => parseDocsSources(() => withId(id))).toThrow(/id/)
  })

  it('names the offending id and the rule, so the operator does not have to guess', () => {
    const err = (() => {
      try {
        parseDocsSources(() => withId('ai.first'))
        return undefined
      } catch (e) {
        return e as Error
      }
    })()
    expect(err).toBeDefined()
    expect(err!.message).toContain('"ai.first"')
    expect(err!.message).toMatch(/\[a-z0-9\]/)
    // Spell out **why**: the id has two identities, and operators cannot see that "changing a punctuation mark" touches the credentials.
    expect(err!.message).toContain('DOCS_CREDENTIAL')
    expect(err!.message).toContain('DOCS_WORKDIR')
  })

  it.each([['pk'], ['ai-first'], ['standards'], ['x'], ['s3'], ['0']])(
    'still accepts the legitimate id %s',
    (id) => {
      expect(parseDocsSources(() => withId(id))[0].id).toBe(id)
    },
  )

  // The duplicate check uses the **raw** id, so it does not stop the group that "differs only in punctuation" —
  // measured: all three pass. What this one pins down is: the first bad id is now stopped right there, so
  // duplicate never even gets to decide.
  it('refuses the punctuation-variant trio that duplicate-detection lets through', () => {
    const trio = JSON.stringify(
      ['ai-first', 'ai_first', 'ai.first'].map((id) => ({
        id,
        label: id,
        remote: `https://example.invalid/${id}.git`,
        indexPath: 'toc.json',
        kind: 'toc-json',
      })),
    )
    expect(() => parseDocsSources(() => trio)).toThrow(/DOCS_SOURCES\[1\].*"ai_first"/s)
  })
})

// indexPath used to be checked only for "is it a non-empty string". So `/etc/passwd` was perfectly legal at
// config time and only at runtime turned into a generic `index unreadable` — that message points operators at
// the network, while the problem is in .env.
describe('parseDocsSources validates indexPath — it is read from inside the working copy', () => {
  const withIndexPath = (indexPath: string): string =>
    JSON.stringify([{ id: 'pk', label: 'L', remote: 'r', indexPath, kind: 'toc-json' }])

  it.each([
    ['an absolute path', '/etc/passwd'],
    ['an escape', '../../etc/passwd'],
    ['an escape mid-path', 'docs/../../../etc/passwd'],
    ['the git directory', '.git/config'],
    ['the git directory mid-path', 'docs/../.git/config'],
    ['the git directory in another case', '.GIT/config'],
  ])('refuses %s at config time, not as a generic "index unreadable" later', (_l, p) => {
    expect(() => parseDocsSources(() => withIndexPath(p))).toThrow(/indexPath/)
  })

  it.each([['toc.json'], ['tooling/toc.json'], ['./index.md'], ['docs/.gitignore-notes.md']])(
    'still accepts the legitimate indexPath %s',
    (p) => {
      expect(parseDocsSources(() => withIndexPath(p))[0].indexPath).toBe(p)
    },
  )
})
