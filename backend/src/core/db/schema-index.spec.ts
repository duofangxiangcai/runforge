import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

// docs/schema-index.md answers "which file owns this table". There is no migration framework: every
// store creates its own tables with `create table if not exists` (see ddl.ts), so the schema is
// spread over dozens of files and the index is the only place that lists it. This spec keeps the
// index honest by deriving the same list from the source and comparing, so a new table cannot land
// without its row and a moved or dropped one cannot leave a stale row behind.

const SRC = join(__dirname, '..', '..')
const REPO = join(SRC, '..', '..')
const INDEX = join(REPO, 'docs', 'schema-index.md')

// A literal table name after the DDL keyword, in either case. Comments that merely mention
// `create table if not exists` never have a table name directly after it.
const CREATE = /create table if not exists\s+([a-z_][a-z0-9_]*)/gi
// VersionedDocumentStore creates `<name>` from a constructor argument rather than a literal: either
// at a `new VersionedDocumentStore(pool, '<name>')` or in a subclass's `super(pool, '<name>')`.
const VERSIONED = /new VersionedDocumentStore\(\s*\w+\s*,\s*'([a-z_][a-z0-9_]*)'/g
const VERSIONED_SUBCLASS =
  /extends VersionedDocumentStore\b[\s\S]*?super\(\s*\w+\s*,\s*'([a-z_][a-z0-9_]*)'/g

function sourceFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...sourceFiles(path))
    else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.spec.ts')) out.push(path)
  }
  return out
}

function tablesInSource(): Map<string, string[]> {
  const owners = new Map<string, string[]>()
  for (const file of sourceFiles(SRC)) {
    const text = readFileSync(file, 'utf8')
    const rel = relative(SRC, file).split(sep).join('/')
    for (const pattern of [CREATE, VERSIONED, VERSIONED_SUBCLASS]) {
      for (const match of text.matchAll(pattern)) {
        const table = match[1].toLowerCase()
        const files = owners.get(table) ?? []
        if (!files.includes(rel)) files.push(rel)
        owners.set(table, files)
      }
    }
  }
  return owners
}

function tablesInIndex(): Map<string, string> {
  const rows = new Map<string, string>()
  for (const line of readFileSync(INDEX, 'utf8').split('\n')) {
    const row = /^\| `([a-z_][a-z0-9_]*)` \| `([^`]+)` \|/.exec(line)
    if (row) rows.set(row[1], row[2])
  }
  return rows
}

describe('docs/schema-index.md', () => {
  it('names exactly one owning file per table', () => {
    const shared = [...tablesInSource()].filter(([, files]) => files.length > 1)
    expect(shared).toEqual([])
  })

  it('lists every table the source creates, with the file that creates it', () => {
    const fromSource = new Map([...tablesInSource()].map(([table, files]) => [table, files[0]]))
    const fromIndex = tablesInIndex()
    expect(Object.fromEntries([...fromIndex].sort())).toEqual(
      Object.fromEntries([...fromSource].sort()),
    )
  })
})
