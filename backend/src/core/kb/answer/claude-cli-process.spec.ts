import { withoutPlatformChildEnv } from '../../testing/child-env'
import { readText, startClaudeCli } from './claude-cli-process'

// Task 5.9 (R-08, R-72): a spawner that passes the gateway's `cliEnv` env gets exactly that env in
// the child, nothing of the backend's own (where the upstream keys and CONNECTOR_SECRET_KEY live).
// Without one the child still inherits `process.env`: the outer panel's runClaudeOnce, until slice 2.

const SENTINEL = 'SENTINEL-59b2-backend-only-0123456789abcdef'
const PRINT_ENV = 'process.stdout.write(JSON.stringify(process.env))'

async function childEnv(env?: NodeJS.ProcessEnv): Promise<Record<string, string>> {
  const run = startClaudeCli({
    bin: process.execPath,
    args: ['-e', PRINT_ENV],
    stdin: '',
    cwd: process.cwd(),
    budget: { totalMs: 10_000, killGraceMs: 1_000 },
    stderr: 'ignore',
    env,
  })
  try {
    const out = await run.bounded(readText(run.child.stdout, 1_000_000))
    await run.finish()
    return JSON.parse(out) as Record<string, string>
  } finally {
    run.dispose()
  }
}

describe('startClaudeCli: the child environment', () => {
  beforeAll(() => {
    process.env.SPEC_UPSTREAM_KEY = SENTINEL
  })
  afterAll(() => {
    delete process.env.SPEC_UPSTREAM_KEY
  })

  it('a given env is the whole env of the child: nothing of the backend env is merged in', async () => {
    const env = { PATH: process.env.PATH ?? '', ANTHROPIC_API_KEY: 'aiw1.x.y' }
    const seen = withoutPlatformChildEnv(await childEnv(env), env)
    expect(Object.keys(seen).sort()).toEqual(['ANTHROPIC_API_KEY', 'PATH'])
    expect(JSON.stringify(seen)).not.toContain(SENTINEL)
  })

  it('without one the child inherits the backend env (the slice-2 spawners)', async () => {
    const seen = await childEnv()
    expect(seen.SPEC_UPSTREAM_KEY).toBe(SENTINEL)
  })
})
