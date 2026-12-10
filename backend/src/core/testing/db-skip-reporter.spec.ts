import { join } from 'node:path'

// The reporter is plain JS beside jest.config.js (Jest loads reporters untransformed), so it is
// read with `require` rather than an import declaration.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const DbSkipReporter = require('../../../jest-db-skip-reporter') as new (
  globalConfig: unknown,
  options: unknown,
  context: unknown,
  write: (text: string) => void,
) => {
  onTestResult(test: unknown, result: unknown): void
  onRunComplete(): void
}

function result(file: string, messages: string[] | undefined) {
  return {
    testFilePath: join(process.cwd(), file),
    console: messages?.map((message) => ({ message, origin: '', type: 'warn' })),
  }
}

describe('DbSkipReporter', () => {
  it('names every file that logged a SKIP line, once, after the run', () => {
    let out = ''
    const reporter = new DbSkipReporter({}, {}, {}, (text) => (out += text))
    reporter.onTestResult({}, result('src/b.repo.spec.ts', ['SKIP: workflow Postgres unreachable']))
    reporter.onTestResult({}, result('src/a.repo.spec.ts', ['noise', 'SKIP: pgvector unreachable']))
    reporter.onTestResult({}, result('src/c.spec.ts', ['an ordinary warning']))
    expect(out).toBe('')

    reporter.onRunComplete()
    expect(out).toContain('2 file(s) passed WITHOUT running their guarded assertions')
    expect(out).toMatch(/a\.repo\.spec\.ts[\s\S]*b\.repo\.spec\.ts/)
    expect(out).not.toContain('c.spec.ts')
    expect(out).toContain('npm run test:db')
  })

  it('names the reason each file gave, so a non-database skip is not blamed on Postgres', () => {
    let out = ''
    const reporter = new DbSkipReporter({}, {}, {}, (text) => (out += text))
    reporter.onTestResult({}, result('src/live-read.spec.ts', ['SKIP: live GitLab not configured']))
    reporter.onTestResult(
      {},
      result('src/a.repo.spec.ts', ['SKIP: workflow Postgres unreachable', 'SKIP: second line']),
    )
    reporter.onRunComplete()
    expect(out).not.toContain('no Postgres reachable')
    expect(out).toContain('live-read.spec.ts (live GitLab not configured)')
    expect(out).toContain('a.repo.spec.ts (workflow Postgres unreachable)')
    expect(out).not.toContain('second line')
  })

  it('stays silent when nothing was skipped or no console was buffered', () => {
    let out = ''
    const reporter = new DbSkipReporter({}, {}, {}, (text) => (out += text))
    reporter.onTestResult({}, result('src/a.spec.ts', ['SKIPPED is not the marker']))
    reporter.onTestResult({}, result('src/b.spec.ts', undefined))
    reporter.onRunComplete()
    expect(out).toBe('')
  })
})
