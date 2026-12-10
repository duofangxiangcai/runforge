import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseFrontMatter, renderFrontMatter, type PageFacts } from './front-matter'

// A closed block on the very first line, followed by the prose a caller would chunk. The helper keeps
// the fences out of every case so a test reads as the thing it is about.
const page = (...block: string[]): string =>
  ['---', ...block, '---', '', '# Title', '', 'Body prose.'].join('\n')

const BODY = '# Title\n\nBody prose.'

describe('parseFrontMatter, a document with no front matter', () => {
  it('returns no facts, the input unchanged, and no malformed flag', () => {
    const markdown = '# Title\n\nBody prose with a --- inside it.\n'
    expect(parseFrontMatter(markdown)).toEqual({ facts: {}, body: markdown, malformed: false })
  })

  it('leaves a document whose only line is the fence untouched', () => {
    expect(parseFrontMatter('---')).toEqual({ facts: {}, body: '---', malformed: false })
    expect(parseFrontMatter('---\n')).toEqual({ facts: {}, body: '---\n', malformed: false })
  })

  // An unclosed fence is the case where guessing would be worst: taking the rest of the document as a
  // record would delete the whole page from the body, and it is also how an ordinary thematic break at
  // the top of a page looks.
  it('leaves an unclosed opening fence and everything under it in the body', () => {
    const markdown = '---\ncopy-state: mirrored\n\n# Title\n'
    expect(parseFrontMatter(markdown)).toEqual({ facts: {}, body: markdown, malformed: false })
  })

  it('reads nothing from a fence that sits below the first line', () => {
    const markdown = '# Title\n\n---\ncopy-state: mirrored\n---\n'
    const parsed = parseFrontMatter(markdown)
    expect(parsed.facts).toEqual({})
    expect(parsed.body).toBe(markdown)
    expect(parsed.malformed).toBe(false)
  })

  it('handles an empty document', () => {
    expect(parseFrontMatter('')).toEqual({ facts: {}, body: '', malformed: false })
  })

  // These four moved here from the `hasFrontMatter` block that was deleted with that dead export. They
  // are not assertions about it: the fence rule they pin belongs to the reader every caller uses, and
  // three of them exist because the fence is deliberately NOT trimmed (`front-matter.ts:57-59`), so
  // `--- ` stays the thematic break a Markdown author wrote rather than becoming a record.
  it.each([
    ['a leading blank line', '\n---\ncopy-state: mirrored\n---\nBody prose.'],
    ['an indented fence', ' ---\ncopy-state: mirrored\n---\nBody prose.'],
    ['a fence with trailing space', '--- \ncopy-state: mirrored\n---\nBody prose.'],
    ['a longer fence', '----\ncopy-state: mirrored\n----\nBody prose.'],
  ])('reads no record when the first line is not exactly the fence (%s)', (_case, markdown) => {
    expect(parseFrontMatter(markdown)).toEqual({ facts: {}, body: markdown, malformed: false })
  })
})

describe('parseFrontMatter, the block and the body', () => {
  it('strips the block and removes at most one leading blank line', () => {
    expect(parseFrontMatter(page('copy-state: mirrored')).body).toBe(BODY)
  })

  it('keeps the second blank line, because only one is removed', () => {
    const parsed = parseFrontMatter('---\ncopy-state: mirrored\n---\n\n\n# Title\n')
    expect(parsed.body).toBe('\n# Title\n')
  })

  it('keeps the body byte for byte when no blank line follows the closing fence', () => {
    const parsed = parseFrontMatter('---\ncopy-state: mirrored\n---\n# Title\n\nBody prose.\n')
    expect(parsed.body).toBe('# Title\n\nBody prose.\n')
  })

  it('reads a block written with CRLF and a byte order mark', () => {
    const parsed = parseFrontMatter(
      '\uFEFF---\r\ncopy-state: migrated\r\norigin: https://x/y\r\n---\r\n\r\n# Title\r\n',
    )
    expect(parsed.facts).toEqual({ copyState: 'migrated', origin: 'https://x/y' })
    expect(parsed.body).toBe('# Title\r\n')
    expect(parsed.malformed).toBe(false)
  })

  // The caller chunks the body, so a record left in it would be indexed as prose and answer queries.
  it('never leaves the record in the body', () => {
    const parsed = parseFrontMatter(page('copy-state: mirrored', 'origin: https://x/y'))
    expect(parsed.body).not.toContain('copy-state')
    expect(parsed.body).not.toContain('origin')
    expect(parsed.body).not.toContain('---')
  })

  it('closes the block at the first fence, so a thematic break in the body survives', () => {
    const parsed = parseFrontMatter('---\ncopy-state: mirrored\n---\n\nAbove.\n\n---\n\nBelow.\n')
    expect(parsed.facts).toEqual({ copyState: 'mirrored' })
    expect(parsed.body).toBe('Above.\n\n---\n\nBelow.\n')
  })

  it('returns an empty body when the document ends with the closing fence', () => {
    expect(parseFrontMatter('---\ncopy-state: mirrored\n---').body).toBe('')
    expect(parseFrontMatter('---\ncopy-state: mirrored\n---\n').body).toBe('')
  })
})

describe('parseFrontMatter, copy-state (UC-KNOW-6)', () => {
  it.each(['mirrored', 'migrated'] as const)('reads the admissible state %s', (state) => {
    const parsed = parseFrontMatter(page(`copy-state: ${state}`))
    expect(parsed.facts.copyState).toBe(state)
    expect(parsed.malformed).toBe(false)
  })

  // The point of the flag: a page that misspells its own state must not read as a page that never
  // declared one, because that page is the silent fork UC-KNOW-6 exists to prevent.
  it.each([
    ['a misspelled state', 'copy-state: mirror'],
    ['a boolean', 'copy-state: true'],
    ['a number', 'copy-state: 3'],
    ['a declared key with no value', 'copy-state:'],
    ['a list', 'copy-state: [mirrored]'],
    ['a different case', 'copy-state: Mirrored'],
  ])('treats %s as absent and reports the record unreadable', (_case, line) => {
    const parsed = parseFrontMatter(page(line))
    expect(parsed.facts.copyState).toBeUndefined()
    expect(parsed.malformed).toBe(true)
  })

  it('reports nothing when the key is absent', () => {
    const parsed = parseFrontMatter(page('origin: https://x/y'))
    expect(parsed.facts.copyState).toBeUndefined()
    expect(parsed.malformed).toBe(false)
  })
})

describe('parseFrontMatter, origin (UC-KNOW-31)', () => {
  it('reads a non-empty string', () => {
    expect(parseFrontMatter(page('origin: https://x/y/page')).facts.origin).toBe('https://x/y/page')
  })

  it('trims the surrounding whitespace of a quoted origin', () => {
    const parsed = parseFrontMatter(page('origin: "  https://x/y  "'))
    expect(parsed.facts.origin).toBe('https://x/y')
    expect(parsed.malformed).toBe(false)
  })

  it.each([
    ['an empty string', 'origin: ""'],
    ['whitespace only', 'origin: "   "'],
    ['a declared key with no value', 'origin:'],
    ['a number', 'origin: 3'],
    ['a list', 'origin: [https://x/y]'],
    ['a mapping', 'origin:\n  url: https://x/y'],
  ])('treats %s as absent and reports the record unreadable', (_case, line) => {
    const parsed = parseFrontMatter(page(line))
    expect(parsed.facts.origin).toBeUndefined()
    expect(parsed.malformed).toBe(true)
  })

  it('reports nothing when the key is absent', () => {
    const parsed = parseFrontMatter(page('copy-state: mirrored'))
    expect(parsed.facts.origin).toBeUndefined()
    expect(parsed.malformed).toBe(false)
  })
})

describe('parseFrontMatter, code-paths (UC-KNOW-22)', () => {
  it('reads a list of repo-qualified globs', () => {
    const parsed = parseFrontMatter(
      page('code-paths:', '  - sampleapp-core:src/main/java/**', '  - ai-workbench:backend/src/**'),
    )
    expect(parsed.facts.codePaths).toEqual([
      { repo: 'sampleapp-core', glob: 'src/main/java/**' },
      { repo: 'ai-workbench', glob: 'backend/src/**' },
    ])
    expect(parsed.malformed).toBe(false)
  })

  it('splits at the first colon, so a glob may contain one', () => {
    const parsed = parseFrontMatter(page('code-paths:', '  - repo:src/**/a:b.ts'))
    expect(parsed.facts.codePaths).toEqual([{ repo: 'repo', glob: 'src/**/a:b.ts' }])
    expect(parsed.malformed).toBe(false)
  })

  it('accepts a single string as a one-entry list', () => {
    const parsed = parseFrontMatter(page('code-paths: repo:src/**'))
    expect(parsed.facts.codePaths).toEqual([{ repo: 'repo', glob: 'src/**' }])
    expect(parsed.malformed).toBe(false)
  })

  it('trims the two halves of an entry', () => {
    const parsed = parseFrontMatter(page('code-paths:', '  - " repo : src/** "'))
    expect(parsed.facts.codePaths).toEqual([{ repo: 'repo', glob: 'src/**' }])
    expect(parsed.malformed).toBe(false)
  })

  // An unqualified glob is the failure the qualification exists to prevent: 'src/**' matches in every
  // repository, so accepting it would make the record say nothing while looking complete.
  // JSON is a subset of YAML, so `JSON.stringify` puts the entry into the block as exactly this
  // string. Written plainly, `- repo:` would be a nested mapping and the case under test would be a
  // different one.
  it.each([
    ['no colon at all', 'src/**'],
    ['an empty repository', ':src/**'],
    ['a whitespace repository', ' : src/**'],
    ['an empty glob', 'repo:'],
    ['a whitespace glob', 'repo:   '],
    ['nothing but a colon', ':'],
    ['an empty string', ''],
  ])('drops the entry with %s and reports the record unreadable', (_case, entry) => {
    const parsed = parseFrontMatter(page('code-paths:', `  - ${JSON.stringify(entry)}`))
    expect(parsed.facts.codePaths).toBeUndefined()
    expect(parsed.malformed).toBe(true)
  })

  it('keeps the readable entries of a list that also holds a broken one', () => {
    const parsed = parseFrontMatter(
      page('code-paths:', '  - repo:src/**', '  - src/no-repo/**', '  - 3', '  - other:lib/**'),
    )
    expect(parsed.facts.codePaths).toEqual([
      { repo: 'repo', glob: 'src/**' },
      { repo: 'other', glob: 'lib/**' },
    ])
    expect(parsed.malformed).toBe(true)
  })

  it.each([
    ['an absent key', 'copy-state: mirrored'],
    ['an empty list', 'code-paths: []'],
  ])('reports no code paths and no fault for %s', (_case, line) => {
    const parsed = parseFrontMatter(page(line))
    expect(parsed.facts.codePaths).toBeUndefined()
    expect(parsed.malformed).toBe(false)
  })

  it.each([
    ['a mapping', 'code-paths:\n  repo: src/**'],
    ['a number', 'code-paths: 3'],
    ['a declared key with no value', 'code-paths:'],
  ])('treats %s as unreadable rather than as a code path', (_case, line) => {
    const parsed = parseFrontMatter(page(line))
    expect(parsed.facts.codePaths).toBeUndefined()
    expect(parsed.malformed).toBe(true)
  })
})

// The third state. Before it, "this page describes no code" and "the record is missing" reached every
// reader as one fact, and a page whose topic has no code could never produce a clean draft.
describe('parseFrontMatter, a page that declares it describes no code', () => {
  it('reads "none" as the declaration and reports no fault', () => {
    const parsed = parseFrontMatter(page('code-paths: none'))
    expect(parsed.facts.describesNoCode).toBe(true)
    expect(parsed.facts.codePaths).toBeUndefined()
    expect(parsed.malformed).toBe(false)
  })

  // The word is what a person types, so the spellings a person types are one declaration. A quoted
  // scalar is the form `renderFrontMatter` itself writes.
  it.each([
    ['capitalised', 'code-paths: None'],
    ['upper case', 'code-paths: NONE'],
    ['quoted, which is how the renderer writes it', 'code-paths: "none"'],
    ['padded with spaces', 'code-paths: "  none  "'],
  ])('reads %s as the same declaration', (_case, line) => {
    const parsed = parseFrontMatter(page(line))
    expect(parsed.facts.describesNoCode).toBe(true)
    expect(parsed.malformed).toBe(false)
  })

  // The declaration is a scalar and an entry needs a colon, so no record that used to parse changes
  // meaning: a list holding the word is still a list holding one broken entry.
  it('does not read "none" inside a list as the declaration', () => {
    const parsed = parseFrontMatter(page('code-paths:', '  - none'))
    expect(parsed.facts.describesNoCode).toBeUndefined()
    expect(parsed.facts.codePaths).toBeUndefined()
    expect(parsed.malformed).toBe(true)
  })

  // A repository actually called `none` still qualifies its glob and is a code path like any other.
  it('still reads "none:src/**" as a code path in a repository called none', () => {
    const parsed = parseFrontMatter(page('code-paths: none:src/**'))
    expect(parsed.facts.describesNoCode).toBeUndefined()
    expect(parsed.facts.codePaths).toEqual([{ repo: 'none', glob: 'src/**' }])
    expect(parsed.malformed).toBe(false)
  })

  it('leaves a page that declares nothing about code paths without the field', () => {
    expect(parseFrontMatter(page('copy-state: mirrored')).facts.describesNoCode).toBeUndefined()
  })
})

describe('parseFrontMatter, a record that cannot be read', () => {
  it('reports a block that does not parse, and still strips it from the body', () => {
    const parsed = parseFrontMatter(page('copy-state: mirrored', '  origin: https://x/y'))
    expect(parsed.facts).toEqual({})
    expect(parsed.malformed).toBe(true)
    expect(parsed.body).toBe(BODY)
  })

  it.each([
    ['a scalar', 'just a sentence'],
    ['a list', '- sampleapp-core:src/**'],
    ['an explicit null', 'null'],
    ['comments only', '# copy-state: mirrored'],
  ])('reports a block that parses to %s, and still strips it', (_case, block) => {
    const parsed = parseFrontMatter(page(block))
    expect(parsed.facts).toEqual({})
    expect(parsed.malformed).toBe(true)
    expect(parsed.body).toBe(BODY)
  })

  // A blank block declares nothing, which is an ABSENT record and not an unreadable one: the two lead
  // a page's author to different fixes, so the flag must not blur them.
  it('treats a blank block as an absent record rather than an unreadable one', () => {
    const parsed = parseFrontMatter('---\n\n   \n---\n\n# Title\n')
    expect(parsed.facts).toEqual({})
    expect(parsed.malformed).toBe(false)
    expect(parsed.body).toBe('# Title\n')
  })

  // Failing open here would be the security hole: a page whose record constructs a value must be
  // refused, not executed, and the parser must not throw out of a pure read either.
  it('refuses a YAML tag that would construct code, without executing it', () => {
    const parsed = parseFrontMatter(page('copy-state: !!js/function "function(){return 1}"'))
    expect(parsed.facts).toEqual({})
    expect(parsed.malformed).toBe(true)
    expect(parsed.body).toBe(BODY)
  })

  it('keeps the fields it could read when another field is broken', () => {
    const parsed = parseFrontMatter(
      page('copy-state: mirrored', 'origin: 3', 'code-paths:', '  - repo:src/**'),
    )
    expect(parsed.facts).toEqual({
      copyState: 'mirrored',
      codePaths: [{ repo: 'repo', glob: 'src/**' }],
    })
    expect(parsed.malformed).toBe(true)
  })

  it('takes no unknown key into the facts, __proto__ included', () => {
    const parsed = parseFrontMatter(page('__proto__: {copyState: mirrored}', 'layer: L2'))
    expect(parsed.facts).toEqual({})
    expect(Object.keys(parsed.facts)).toEqual([])
    expect(({} as Record<string, unknown>).copyState).toBeUndefined()
  })

  // A fence-looking line inside a scalar ends the block, the same way it does in every line-scanning
  // front matter reader. The block then no longer parses, so the page is reported unreadable instead
  // of silently losing its record and half its body.
  it('reads a fence inside a quoted value only when it stays on one line', () => {
    const inline = parseFrontMatter(page('origin: "https://x/---/y"'))
    expect(inline.facts.origin).toBe('https://x/---/y')
    expect(inline.malformed).toBe(false)

    const split = parseFrontMatter('---\norigin: "https://x/\n---\n/y"\n---\n\n# Title\n')
    expect(split.facts).toEqual({})
    expect(split.malformed).toBe(true)
  })
})

describe('parseFrontMatter, purity and size', () => {
  it('is deterministic and does not mutate its input', () => {
    const markdown = page('copy-state: mirrored', 'origin: https://x/y')
    const before = markdown
    expect(parseFrontMatter(markdown)).toEqual(parseFrontMatter(markdown))
    expect(markdown).toBe(before)
  })

  // 200 KB of prose under a small record. The bound is deliberately loose: it catches a scan that is
  // quadratic in the body, which is the pathology a fence search invites, not slowness as such.
  it('parses a 200 KB page without pathological behaviour', () => {
    const body = 'Body prose with a --- in it.\n'.repeat(7000)
    expect(body.length).toBeGreaterThan(200_000)
    const markdown = `---\ncopy-state: migrated\ncode-paths: repo:src/**\n---\n\n${body}`

    const startedAt = Date.now()
    const parsed = parseFrontMatter(markdown)
    expect(Date.now() - startedAt).toBeLessThan(1000)

    expect(parsed.facts).toEqual({
      copyState: 'migrated',
      codePaths: [{ repo: 'repo', glob: 'src/**' }],
    })
    expect(parsed.body).toBe(body)
    expect(parsed.malformed).toBe(false)
  })
})

describe('renderFrontMatter (WP-39.6, D7)', () => {
  // The round trip is the contract, and it is the whole reason this function exists. The ingest path
  // strips the block out of the chunks and carries the fields on `KbDocument.facts`
  // (`kb-shape.ts:88-97`), so a page read back OUT of the store no longer carries its own declaration
  // as text. The event backstop has to run the SAME checks as the draft chain over what landed, since
  // the corpus makes the event checks the backstop and not a second opinion
  // (know-knowledge-and-context-architecture.md:644-645), and those checks parse a page. Rendering the
  // stored facts back into a block is what lets one set of checks serve both runs; a second set of
  // checks reading fields instead would drift from the first, and then the gate and the backstop would
  // disagree about what "the mechanical checks passed" means.
  const ROUND_TRIP: [string, PageFacts][] = [
    [
      'all three fields',
      {
        copyState: 'migrated',
        origin: 'https://gitlab.example.com/workbench-demo/specification/-/blob/main/node.md',
        codePaths: [
          { repo: 'ai-workbench', glob: 'backend/src/core/kb/**' },
          { repo: 'agentkit', glob: 'src/**' },
        ],
      },
    ],
    ['one field', { origin: 'https://x/y' }],
    ['no field at all', {}],
  ]

  it.each(ROUND_TRIP)('round trips through parseFrontMatter (%s)', (_case, facts) => {
    expect(parseFrontMatter(renderFrontMatter(facts)).facts).toEqual(facts)
  })

  it('returns the empty string for facts with no field set', () => {
    expect(renderFrontMatter({})).toBe('')
  })

  it('renders a closed block on the very first line that reads back as readable', () => {
    const rendered = renderFrontMatter({ copyState: 'mirrored', origin: 'https://x/y' })
    // Said through `parseFrontMatter` rather than through a second predicate: an EMPTY body is what
    // proves the block was located and closed, since a document whose fences the reader cannot find
    // is handed back whole as the body.
    expect(parseFrontMatter(rendered).body).toBe('')
    expect(parseFrontMatter(rendered).malformed).toBe(false)
  })

  // Quoting is not cosmetic here: an origin is a URL out of somebody else's store, and every value in
  // this list is one a plain YAML scalar reads as something other than a string. A render that emitted
  // plain scalars would produce a block that parses to different facts than it was built from, and the
  // backstop would then report a page for a record it was itself unable to write down.
  it.each([
    ['a scheme colon', 'https://x/y'],
    ['a colon and a space, which would otherwise open a nested mapping', 'page: see the other one'],
    ['a leading hash, which would otherwise be a comment', '#not-a-comment'],
    ['a leading ampersand, which would otherwise be an anchor', '&anchor'],
    ['a leading asterisk, which would otherwise be an alias', '*alias'],
    ['a double quote', 'say "hello"'],
    ['a single quote', "o'brien"],
    ['a backslash', 'C:\\wiki\\page.md'],
    ['a line break, which no plain scalar can carry', 'first\nsecond'],
  ])('quotes an origin holding %s', (_case, origin) => {
    expect(parseFrontMatter(renderFrontMatter({ origin })).facts.origin).toBe(origin)
  })

  it('renders code-paths as the list of "repo:glob" strings the parser accepts', () => {
    const rendered = renderFrontMatter({ codePaths: [{ repo: 'ai-workbench', glob: 'src/**' }] })
    expect(rendered).toBe('---\ncode-paths:\n  - "ai-workbench:src/**"\n---\n')
  })

  it('round trips a glob holding a colon, which the parser splits at the first one', () => {
    const facts: PageFacts = { codePaths: [{ repo: 'r', glob: 'src/**/a:b.ts' }] }
    expect(parseFrontMatter(renderFrontMatter(facts)).facts).toEqual(facts)
  })

  // What `corpusPageOfDocument` (`write/event-checks.ts`) does: the block plus the stored body is the
  // page the checks judge. If the two did not join cleanly, the declaration would land inside the body
  // and every stored page would read as undeclared.
  it('prepends cleanly to a body, which is how a stored page is rebuilt for the checks', () => {
    const body = '# Title\n\nBody prose.\n'
    const parsed = parseFrontMatter(renderFrontMatter({ copyState: 'mirrored' }) + body)
    expect(parsed.facts).toEqual({ copyState: 'mirrored' })
    expect(parsed.body).toBe(body)
  })

  it('renders no block for an empty code-path list, which declares nothing', () => {
    expect(renderFrontMatter({ codePaths: [] })).toBe('')
  })

  // The declaration has to survive the store, because the event backstop rebuilds a stored page from
  // the rendered facts and runs the SAME checks over it. A page that declared "no code" in the chain
  // and reads back as a page that declared nothing would be reported by the backstop for a record it
  // was told it did not owe.
  it('round trips the declaration that a page describes no code', () => {
    const rendered = renderFrontMatter({ describesNoCode: true })
    expect(rendered).toBe('---\ncode-paths: "none"\n---\n')
    expect(parseFrontMatter(rendered).facts).toEqual({ describesNoCode: true })
  })

  // One key cannot render two states, so the list wins: a page that records a path describes code
  // whatever else it declares. Written down because it is the one fact set that does not round trip.
  it('renders the list and drops the declaration when a fact set carries both', () => {
    const facts: PageFacts = { describesNoCode: true, codePaths: [{ repo: 'r', glob: 'src/**' }] }
    expect(parseFrontMatter(renderFrontMatter(facts)).facts).toEqual({
      codePaths: [{ repo: 'r', glob: 'src/**' }],
    })
  })

  // The one thing that does NOT round trip, written down as a test so it is not discovered later in
  // a report: `parseFrontMatter` reports `malformed`, `PageFacts` carries no such field and the store
  // keeps no such flag, so a page whose declaration was unreadable inside the chain reads back OUT of
  // the store as a page that declared nothing. Both are findings, so the backstop still reports the
  // page; it reports it as "absent" where the chain said "unreadable".
  it('cannot carry the malformed flag, so an unreadable record reads back as an absent one', () => {
    const broken = parseFrontMatter('---\ncopy-state: sideways\n---\n\n# Title\n')
    expect(broken.malformed).toBe(true)
    expect(broken.facts).toEqual({})

    const rebuilt = parseFrontMatter(renderFrontMatter(broken.facts))
    expect(rebuilt.facts).toEqual({})
    expect(rebuilt.malformed).toBe(false)
  })
})

// THE HOLE THIS CLOSES: `hasFrontMatter` was exported from this module, exercised by a describe block
// of its own here, and called by NOTHING else in the tree, while its doc comment justified it by "a
// caller that only needs that answer". A dead export with a comment naming an imaginary caller is
// worse than no export: the next reader takes it for the interface the checks use, and this file's own
// green run is what makes it look alive.
//
// Runtime exports only, and that limit is the point rather than an oversight. A type can be reachable
// through a signature that IS used (`ParsedPage` is what `parseFrontMatter` returns, `CopyState` and
// `CodePath` are fields of `PageFacts`), so an unmentioned type name is not evidence of anything. A
// function is reached only by being named.
//
// Specs are not callers here on purpose: a function whose only users are tests is exactly the state
// this asserts against, so counting them would make the assertion vacuous.
describe('the module surface', () => {
  const SRC = resolve(__dirname, '..', '..')
  const SELF = resolve(__dirname, 'front-matter.ts')

  function sources(dir: string, into: string[] = []): string[] {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        sources(path, into)
      } else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts') && path !== SELF) {
        into.push(path)
      }
    }
    return into
  }

  it('exports no function that nothing outside this module calls', () => {
    const exported = [
      ...readFileSync(SELF, 'utf8').matchAll(/^export (?:async )?(?:function|const|class) (\w+)/gm),
    ].map((match) => match[1])
    // A guard on the guard: a regex that stopped matching would turn this into a test of nothing.
    expect(exported.length).toBeGreaterThan(0)

    const pending = new Set(exported)
    for (const path of sources(SRC)) {
      if (pending.size === 0) {
        break
      }
      const text = readFileSync(path, 'utf8')
      for (const name of [...pending]) {
        if (new RegExp(`\\b${name}\\b`).test(text)) {
          pending.delete(name)
        }
      }
    }
    expect([...pending]).toEqual([])
  })
})
