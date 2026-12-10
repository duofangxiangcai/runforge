import { GATEWAY_DDL } from './gateway-ddl'

// I-26: the previous build has to run on the widened schema, so the gateway DDL may only add. The
// pg spec `legacy-schema-compat.pg.spec.ts` proves the consequence on a database; this one pins the
// rules on the statements themselves, so a destructive edit fails without one.
describe('gateway DDL is additive and idempotent', () => {
  const statements = GATEWAY_DDL.map((sql) => sql.replace(/\s+/g, ' ').trim())
  // [label, statement]: the label is the statement's head, so a failure names it.
  const cases = statements.map((sql) => [sql.slice(0, 60), sql] as const)

  it('has statements', () => {
    expect(statements.length).toBeGreaterThan(0)
  })

  it.each(cases)('never drops, renames or retypes: %s', (_label, sql) => {
    expect(sql).not.toMatch(/\bdrop\b/i)
    expect(sql).not.toMatch(/\brename\b/i)
    expect(sql).not.toMatch(/\balter column\b[^,]*\btype\b/i)
    expect(sql).not.toMatch(/\btruncate\b|\bdelete\b|\bupdate\b/i)
  })

  it.each(cases)('creates only if not exists: %s', (_label, sql) => {
    for (const create of sql.match(/\bcreate (?:unique )?(?:table|index)\b(?: if not exists)?/gi) ??
      []) {
      expect(create.toLowerCase()).toMatch(/if not exists$/)
    }
  })

  it.each(cases)('adds only nullable or defaulted columns, if not exists: %s', (_label, sql) => {
    for (const clause of sql.split(/\badd column\b/i).slice(1)) {
      expect(clause).toMatch(/^ if not exists /i)
      // `not null` without a default would fail the previous build's inserts, which omit the column.
      expect(/\bdefault\b/i.test(clause) || /(?<!not )\bnull\b/i.test(clause)).toBe(true)
    }
  })

  it('holds no foreign key into the provider tables', () => {
    for (const sql of statements) expect(sql).not.toMatch(/\breferences\b/i)
  })
})
