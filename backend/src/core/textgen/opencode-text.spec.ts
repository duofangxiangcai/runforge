import { mkdirSync, mkdtempSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { modelDeclaration } from '../../runtime/agt/cli/opencode.adapter'
import {
  openCodeComplete,
  spawnReviewerProcess,
  type RunOpenCode,
} from '../../runtime/agt/cli/opencode-run'
import { createOpenCodeTextStreamer, openCodeTextConfig, warmOpenCodeText } from './opencode-text'

const MODEL = 'openrouter/x/y'

describe('openCodeTextConfig', () => {
  it('denies everything in text mode and carries the agent and model declaration', () => {
    const c = JSON.parse(openCodeTextConfig(MODEL, 'SYS', { kind: 'none' }))
    expect(c.permission['*']).toBe('deny')
    expect(c.permission.read).toBe('deny')
    expect(c.agent.wb).toEqual({ mode: 'primary', prompt: 'SYS' })
    expect(c).toMatchObject(JSON.parse(modelDeclaration(MODEL)))
  })

  const dirs = () => {
    const base = mkdtempSync(join(tmpdir(), 'oc-roots-'))
    const mk = (n: string) => {
      const d = join(base, n)
      mkdirSync(d)
      return d
    }
    return { base, mk }
  }

  it('allows only the read tools, minus .env, and admits the extra roots', () => {
    const { mk } = dirs()
    const [r1, r2] = [mk('r1'), mk('r2')]
    const c = JSON.parse(openCodeTextConfig(MODEL, 'S', { kind: 'read', roots: [r1, `${r2}/`] }))
    expect(Object.keys(c.permission)[0]).toBe('*')
    expect(c.permission['*']).toBe('deny')
    const readable = { '*': 'allow', '*.env': 'deny', '*.env.*': 'deny' }
    for (const t of ['read', 'grep', 'glob']) expect(c.permission[t]).toEqual(readable)
    for (const t of ['edit', 'write', 'bash', 'apply_patch', 'webfetch', 'task'])
      expect(c.permission[t]).toBe('deny')
    expect(c.permission.external_directory).toEqual({
      '*': 'deny',
      [r2]: 'allow',
      [`${r2}/*`]: 'allow',
    })
  })

  it('accepts a repository root and a non-git directory, refuses a subdirectory of a work tree', () => {
    const { mk } = dirs()
    const repo = mk('repo')
    mkdirSync(join(repo, '.git'))
    const sub = join(repo, 'sub')
    mkdirSync(sub)
    const plain = mk('plain')
    expect(() =>
      openCodeTextConfig(MODEL, 'S', { kind: 'read', roots: [repo, plain] }),
    ).not.toThrow()
    expect(() => openCodeTextConfig(MODEL, 'S', { kind: 'read', roots: [sub] })).toThrow(
      /workspace roots must be repository roots/,
    )
  })
})

describe('openCodeComplete options', () => {
  it('never removes a caller cwd, on success or failure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-cwd-'))
    await openCodeComplete('m/x', 'q', async () => '', undefined, { cwd: dir })
    expect(existsSync(dir)).toBe(true)
    await expect(
      openCodeComplete(
        'm/x',
        'q',
        async () => {
          throw new Error('boom')
        },
        undefined,
        { cwd: dir },
      ),
    ).rejects.toThrow('boom')
    expect(existsSync(dir)).toBe(true)
  })

  it('refuses an oversized config before spawning', async () => {
    const run = jest.fn()
    await expect(
      openCodeComplete('m/x', 'q', run, undefined, { config: 'x'.repeat(120_001) }),
    ).rejects.toThrow(/byte limit/)
    expect(run).not.toHaveBeenCalled()
  })

  it('spawn honours timeoutMs', async () => {
    await expect(
      spawnReviewerProcess(
        [process.execPath, '-e', 'setTimeout(()=>{},10000)'],
        undefined,
        undefined,
        '',
        200,
      ),
    ).rejects.toThrow(/after its 200 ms budget/)
  })
})

describe('createOpenCodeTextStreamer', () => {
  const collect = async (it: AsyncIterable<string>) => {
    const out: string[] = []
    for await (const c of it) out.push(c)
    return out
  }
  const fake = (stdout: string) => {
    const calls: unknown[][] = []
    const run: RunOpenCode = async (...args) => {
      calls.push(args)
      return stdout
    }
    return { run, calls }
  }
  const text = (t: string) => JSON.stringify({ type: 'text', part: { text: t } }) + '\n'

  const r1 = mkdtempSync(join(tmpdir(), 'oc-r1-'))

  it('yields the answer once and passes system via config, user text via stdin', async () => {
    const { run, calls } = fake(text('hello'))
    const stream = createOpenCodeTextStreamer({
      model: MODEL,
      access: { kind: 'read', roots: [r1] },
      totalMs: 5000,
      run,
    })
    expect(await collect(stream({ system: 'SYS', userText: 'Q?' }))).toEqual(['hello'])
    const [argv, env, cwd, input, timeoutMs] = calls[0] as [
      string[],
      NodeJS.ProcessEnv,
      string,
      string,
      number,
    ]
    expect(argv).toEqual(expect.arrayContaining(['--agent', 'wb', '--model', MODEL]))
    expect(input).toBe('Q?')
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT as string).agent.wb.prompt).toBe('SYS')
    expect(cwd).toBe(r1)
    expect(timeoutMs).toBe(5000)
    // The same wall clock is the provider request timeout, not opencode's 300 s default.
    expect(JSON.parse(env.OPENCODE_CONFIG_CONTENT as string).provider.openrouter.options).toEqual({
      timeout: 5000,
    })
  })

  it('uses a scratch cwd and the 90s default in text mode, and yields nothing when empty', async () => {
    const { run, calls } = fake('')
    const stream = createOpenCodeTextStreamer({ model: MODEL, run })
    expect(await collect(stream({ system: 'S', userText: 'Q' }))).toEqual([])
    const [, , cwd, , timeoutMs] = calls[0] as [unknown, unknown, string, unknown, number]
    expect(cwd).not.toBe(r1)
    expect(timeoutMs).toBe(90_000)
  })
})

describe('warmOpenCodeText', () => {
  it('warms once and logs when a model is selected', () => {
    const warm = jest.fn(async () => true)
    const log = jest.fn()
    warmOpenCodeText('m/x', warm, log)
    expect(warm).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledTimes(1)
  })

  it('does nothing without a selected opencode model', () => {
    const warm = jest.fn(async () => true)
    warmOpenCodeText(null, warm, jest.fn())
    expect(warm).not.toHaveBeenCalled()
  })
})
