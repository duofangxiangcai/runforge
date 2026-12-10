// Jest reporter that makes the silent green of the DB-backed specs visible.
//
// A spec that needs a real Postgres probes it in `beforeAll`; without one (and without
// WORKFLOW_PG_REQUIRED / KB_PG_REQUIRED) it logs a line starting with `SKIP:` and every test returns
// early, so the file reports PASSED without having run a single database assertion. This reporter
// collects the files that logged such a line and prints one summary after the run, so a local
// `npm test` says how much of the suite did not actually run instead of looking fully green.
//
// It reads the buffered console of each test file, which Jest keeps for a multi-file run. A single-
// file (verbose) run prints the `SKIP:` line directly instead, so nothing is lost there either.
const path = require('node:path')

const SKIP_PREFIX = 'SKIP:'

class DbSkipReporter {
  constructor(_globalConfig, _options, _context, write = (text) => process.stderr.write(text)) {
    this.write = write
    this.skipped = []
  }

  onTestResult(_test, result) {
    const messages = result.console ?? []
    const first = messages.find(
      (entry) => typeof entry.message === 'string' && entry.message.startsWith(SKIP_PREFIX),
    )
    if (first === undefined) return
    const file = path.relative(process.cwd(), result.testFilePath)
    // The file's own first reason is printed, because not every guarded spec waits for a database
    // (live-read.spec.ts, for one, skips when no live GitLab is configured).
    this.skipped.push({ file, reason: first.message.slice(SKIP_PREFIX.length).trim() })
  }

  onRunComplete() {
    if (this.skipped.length === 0) return
    const files = [...this.skipped]
      .sort((a, b) => a.file.localeCompare(b.file))
      .map(({ file, reason }) => `  - ${file} (${reason})`)
    this.write(
      [
        '',
        `Guarded specs skipped: ${this.skipped.length} file(s) passed WITHOUT running their ` +
          'guarded assertions:',
        ...files,
        'Run `npm run test:db` against a database to execute the database-backed ones.',
        '',
      ].join('\n') + '\n',
    )
  }

  getLastError() {
    return undefined
  }
}

module.exports = DbSkipReporter
