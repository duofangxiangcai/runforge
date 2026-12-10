import { execFileSync } from 'node:child_process'
import { workerProcessEnv } from './worker-env'

// What a child spawned WITHOUT an `env` option sees: the worker's environment under jest.
function inheritedByChild(key: string): string | undefined {
  const out = execFileSync(
    process.execPath,
    ['-e', `process.stdout.write(JSON.stringify(process.env[${JSON.stringify(key)}] ?? null))`],
    { encoding: 'utf8' },
  )
  return (JSON.parse(out) as string | null) ?? undefined
}

describe('workerProcessEnv', () => {
  const KEY = 'WB_WORKER_ENV_SPEC'

  afterEach(() => {
    delete workerProcessEnv()[KEY]
    delete process.env[KEY]
  })

  it('is not the copy of the environment jest hands a test file', () => {
    expect(workerProcessEnv()).not.toBe(process.env)
  })

  it('is what a child spawned without an env option inherits, whatever the spec copy says', () => {
    workerProcessEnv()[KEY] = 'worker'
    process.env[KEY] = 'spec copy'
    expect(inheritedByChild(KEY)).toBe('worker')
  })
})
