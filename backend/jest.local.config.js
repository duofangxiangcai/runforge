// Local-only jest overrides. NOT committed (.git/info/exclude) — the dev machine is shared, so this
// is one developer's throttle and not a decision for the team or for CI.
//
//   npx jest -c jest.local.config.js                 # whole suite, 2 workers
//   npx jest -c jest.local.config.js src/kb          # a subset, same cap
//
// maxWorkers: jest otherwise spawns (cores - 1) = 7 here, and 7 ts-jest workers across the ~410 spec
// files is what eats the box. workerIdleMemoryLimit: restarts a worker between test files once its
// RSS passes the mark, which bounds the slow growth of a long run (it is not a cap on a single test).
module.exports = {
  ...require('./jest.config.js'),
  maxWorkers: 2,
  workerIdleMemoryLimit: '512MB',
}
