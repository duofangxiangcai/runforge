// Jest (ts-jest) for the NestJS backend — specs live next to source as *.spec.ts under src/.
module.exports = {
  // 'ts' before 'json': an extension-less import (e.g. './golden-set') must resolve to the
  // co-located .ts module, not a same-named .json data file sitting next to it.
  moduleFileExtensions: ['js', 'ts', 'json'],
  rootDir: 'src',
  testRegex: '.*\\.spec\\.ts$',
  // `*.e2e.spec.ts` / `*.pg.spec.ts` need a real Postgres, and without one they don't fail — they
  // hit an `if (!ok) return` guard and exit green, so a plain `jest` run reports PASSED for a spec
  // that never ran a single assertion. That false green is worse than not collecting the spec at
  // all, which is why this ignores them rather than fixing the guard: the guard exists so CI's own
  // (unreachable-DB → real failure) story below still works.
  //
  // The exclusion is conditional, not flat, because CI's `test:backend` job (`.gitlab-ci.yml`) is
  // the one place these specs MUST run: it stands up an ephemeral `pgvector/pgvector:pg17` service
  // and sets KB_PG_REQUIRED=1 / WORKFLOW_PG_REQUIRED=1 precisely so an unreachable database FAILS
  // the job instead of silently skipping — turning off collection unconditionally would have
  // replaced that silent skip with a silent absence, which is what we're trying to get away from,
  // not a different way of getting there. So: when either flag is set — i.e. someone (CI, or a
  // developer via `npm run test:db`) has explicitly asked for a database-backed run — nothing is
  // ignored and behaviour is byte-for-byte what it always was. Only the flag-less default run,
  // which is what a bare `npm test` / `npm run test:cov` on a laptop with no Postgres actually gets,
  // skips them.
  //
  // KNOWN GAP: this pattern only catches specs named `*.e2e.spec.ts` / `*.pg.spec.ts` (24 files).
  // The same guarded-on-a-real-Postgres idiom also appears in 17 more specs that are named plainly
  // (`job-run.repo.spec.ts`, `workflow.module.spec.ts`, `attempt.repo.spec.ts`,
  // `pgvector-kb-store.spec.ts`, and others). Those 17 are NOT excluded here: they keep running on a
  // flag-less local run and pass without their database assertions. Renaming them to the excluded
  // naming is a separate decision the team hasn't made. What keeps that pass from being silent is
  // the `jest-db-skip-reporter.js` below: each such spec logs a `SKIP:` line when it finds no
  // Postgres, and the reporter lists those files in one summary after the run.
  testPathIgnorePatterns:
    process.env.WORKFLOW_PG_REQUIRED === '1' || process.env.KB_PG_REQUIRED === '1'
      ? []
      : ['.*\\.e2e\\.spec\\.ts$', '.*\\.pg\\.spec\\.ts$'],
  // Transpiles each file on its own, without a type check, because tsconfig.json sets
  // `isolatedModules` (ts-jest follows it). The type check is `lint:backend`'s `npm run typecheck`
  // over the whole project; doing it again per spec roughly doubled test:backend (measured
  // 2026-10-19 on 8 slow specs, cold cache: 149 s -> 79 s without coverage).
  transform: { '^.+\\.ts$': 'ts-jest' },
  // `core/testing/` holds test-only helpers (posix.ts); they are not product code. Named exactly
  // rather than as `**/testing/**`, which would also swallow a future product directory of that name.
  collectCoverageFrom: [
    '**/*.ts',
    '!**/*.spec.ts',
    '!main.ts',
    '!**/*.module.ts',
    '!core/testing/**',
  ],
  // hook.ts embeds functions with `.toString()`. Instrumenting it makes babel reprint the module,
  // so under `test:cov` the embedded text differs from a plain run and from the pinned goldens.
  coveragePathIgnorePatterns: ['/node_modules/', '/harness/agent-pod/kit/hook\\.ts$'],
  coverageDirectory: '../coverage',
  // lcov → Sonar (sonar.javascript.lcov.reportPaths); cobertura → GitLab MR coverage visualization;
  // text-summary → the one-line total in CI logs. Coverage is a guide here; the new-code gate is Sonar's.
  coverageReporters: ['text-summary', 'lcov', 'cobertura'],
  // JUnit XML beside the coverage reports, so GitLab's test report shows every failing spec by name.
  // Without it a red job is only readable through the raw log, which the runner truncates at 4 MB: in
  // pipeline 3379 the failing spec's assertion never made it into the log at all.
  //
  // `<rootDir>/../coverage` rather than a bare `coverage`: jest-junit resolves a relative
  // outputDirectory against process.cwd(), while `coverageDirectory` above is relative to rootDir
  // (`src`). Both land in backend/coverage only as long as the run starts in backend/, which the CI
  // job does and a run from the repo root does not — and a junit.xml written elsewhere is exactly the
  // silent `total 0` in GitLab's test report that this reporter exists to end. `filePathPrefix` makes
  // the recorded paths repo-root-relative, so the report links to backend/src/... and not to src/...
  //
  // In CI (`CI=true`, which GitLab sets) the `summary` reporter stands in for `default`: it prints the
  // failing specs with their errors and the totals, not a PASS line per file. Locally `default` stays.
  reporters: [
    process.env.CI === 'true' ? 'summary' : 'default',
    [
      'jest-junit',
      {
        outputDirectory: '<rootDir>/../coverage',
        outputName: 'junit.xml',
        addFileAttribute: 'true',
        filePathPrefix: 'backend',
      },
    ],
    // Lists the DB-backed specs that skipped their assertions (see KNOWN GAP above).
    '<rootDir>/../jest-db-skip-reporter.js',
  ],
  testEnvironment: 'node',
  // No spec may reach a non-loopback host: a model call that escapes its mock is a paid call.
  setupFiles: [
    '<rootDir>/core/testing/no-network.setup.ts',
    // Nest's Logger output from the code under test goes to a sink (JEST_NEST_LOGS=1 restores it).
    '<rootDir>/core/testing/quiet-nest-logger.setup.ts',
  ],
}
