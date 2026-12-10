import { PostgresPromptRepository } from './postgres-prompt-repository'
import { seedPrompts } from './prompt-repository'

// A minimal in-process stand-in for a pg Pool that emulates the `prompt` table, so the repository's
// bootstrap (DDL + seed) and snapshot logic are exercised without a live Postgres. It routes by the
// leading SQL keyword and keeps a (entry_point, locale)-unique row set — enough to prove the
// round-trip seed → select → snapshot → byEntryPoint filter.
interface Row {
  entry_point: string
  locale: string
  content: string
  updated_at: string
  updated_by: string
  source: string
}

function makeFakePool() {
  const table: Row[] = []
  const queries: string[] = []
  return {
    table,
    queries,

    async query(sql: string, params?: unknown[]) {
      const s = sql.trim().toLowerCase()
      queries.push(s.split('\n')[0].trim())
      if (s.startsWith('create table')) return { rows: [], rowCount: 0 }
      if (s.startsWith('select count')) return { rows: [{ n: table.length }], rowCount: 1 }
      if (s.startsWith('insert into prompt')) {
        const [entry_point, locale, content, updated_at, updated_by, source] = params as string[]
        if (!table.some((r) => r.entry_point === entry_point && r.locale === locale)) {
          table.push({ entry_point, locale, content, updated_at, updated_by, source })
        }
        return { rows: [], rowCount: 1 }
      }
      if (s.startsWith('select entry_point')) return { rows: [...table], rowCount: table.length }
      throw new Error(`unexpected query: ${sql}`)
    },
  }
}

describe('PostgresPromptRepository', () => {
  it('byEntryPoint returns only the rows for that entry point after bootstrap', async () => {
    const pool = makeFakePool()
    const repo = new PostgresPromptRepository(pool as never)
    await repo.onApplicationBootstrap()

    const diagram = repo.byEntryPoint('diagram')
    const seededDiagram = seedPrompts().filter((p) => p.entryPoint === 'diagram')
    expect(diagram).toHaveLength(seededDiagram.length)
    expect(diagram.every((r) => r.entryPoint === 'diagram')).toBe(true)
    expect(repo.byEntryPoint('does-not-exist')).toEqual([])
  })

  it('bootstrap creates the table and seeds the corpus when empty', async () => {
    const pool = makeFakePool()
    const repo = new PostgresPromptRepository(pool as never)
    await repo.onApplicationBootstrap()

    expect(pool.queries.some((q) => q.startsWith('create table'))).toBe(true)
    expect(pool.table).toHaveLength(seedPrompts().length)
  })

  it('does not double-seed when the table is already populated', async () => {
    const pool = makeFakePool()
    await new PostgresPromptRepository(pool as never).onApplicationBootstrap()
    const afterFirst = pool.table.length

    // A second boot against the same (already-seeded) table must not duplicate rows.
    await new PostgresPromptRepository(pool as never).onApplicationBootstrap()
    expect(pool.table).toHaveLength(afterFirst)
  })

  // There is no runtime re-read: an external edit is picked up by the next bootstrap (a restart).
  it('serves the snapshot taken at bootstrap; the next bootstrap picks up an external edit', async () => {
    const pool = makeFakePool()
    const repo = new PostgresPromptRepository(pool as never)
    await repo.onApplicationBootstrap()
    // 'code-review' is seeded with `en` only.
    expect(repo.byEntryPoint('code-review').some((r) => r.locale === 'zh')).toBe(false)

    // Simulate an external maintenance edit landing straight in the table.
    pool.table.push({
      entry_point: 'code-review',
      locale: 'zh',
      content: 'ZH code-review prompt',
      updated_at: '2026-06-09T00:00:00Z',
      updated_by: 'platform-team',
      source: 'db',
    })
    expect(repo.byEntryPoint('code-review').some((r) => r.locale === 'zh')).toBe(false)

    const restarted = new PostgresPromptRepository(pool as never)
    await restarted.onApplicationBootstrap()
    expect(restarted.byEntryPoint('code-review').some((r) => r.locale === 'zh')).toBe(true)
  })
})
