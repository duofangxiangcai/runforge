import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import {
  commitSymlinks,
  FIXTURE_USER_EMAIL,
  FIXTURE_USER_NAME,
  gitFixture,
  isolateProcessGitEnv,
  stageSymlinks,
} from './git-fixture'
import { tempDir } from './temp-dir'

// The claim: a user.name on the host never reaches a fixture repo. The host is simulated by pointing
// the SPEC process's GIT_CONFIG_GLOBAL at a file that carries an identity, which is what a developer
// machine looks like; the fixture must ignore it and use the identity it wrote itself.
describe('gitFixture', () => {
  const HOST_NAME = 'Host Developer'
  const HOST_EMAIL = 'host@example.invalid'
  const saved = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_NOSYSTEM }

  beforeAll(() => {
    const hostConfig = path.join(tempDir('spec-host-'), 'gitconfig')
    fs.writeFileSync(
      hostConfig,
      `[user]\n\tname = ${HOST_NAME}\n\temail = ${HOST_EMAIL}\n[commit]\n\tgpgsign = true\n`,
    )
    process.env.GIT_CONFIG_GLOBAL = hostConfig
    delete process.env.GIT_CONFIG_NOSYSTEM
  })

  afterAll(() => {
    for (const [key, value] of [
      ['GIT_CONFIG_GLOBAL', saved.global],
      ['GIT_CONFIG_NOSYSTEM', saved.system],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })

  it('premise: the simulated host config is visible to an unisolated git call', () => {
    const dir = tempDir('spec-plain-')
    const name = execFileSync('git', ['config', 'user.name'], {
      cwd: dir,
      env: process.env,
      encoding: 'utf8',
    }).trim()
    expect(name).toBe(HOST_NAME)
  })

  it('does not let the host user.name, email or gpgsign reach the fixture repo', () => {
    const fx = gitFixture()
    expect(fx.git(['config', '--get', 'user.name'])).toBe(FIXTURE_USER_NAME)
    expect(fx.git(['config', '--get', 'user.email'])).toBe(FIXTURE_USER_EMAIL)
    expect(fx.git(['config', '--get', 'commit.gpgsign'])).toBe('false')
    expect(fx.git(['config', '--show-origin', '--get-all', 'user.name'])).not.toContain(HOST_NAME)
    expect(fx.env.GIT_CONFIG_NOSYSTEM).toBe('1')
    expect(fx.env.GIT_CONFIG_GLOBAL).not.toBe(process.env.GIT_CONFIG_GLOBAL)
  })

  it('commits as the fixture identity, not the host one', () => {
    const fx = gitFixture()
    fx.commitFile('docs/a.txt', 'one\n')
    expect(fx.git(['log', '-1', '--format=%an <%ae>'])).toBe(
      `${FIXTURE_USER_NAME} <${FIXTURE_USER_EMAIL}>`,
    )
    expect(fx.git(['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('main')
  })

  it('strips identity and redirecting variables inherited from the runner', () => {
    process.env.GIT_AUTHOR_NAME = 'Runner'
    try {
      const fx = gitFixture()
      expect(fx.env.GIT_AUTHOR_NAME).toBeUndefined()
      fx.commitFile('b.txt', 'two\n')
      expect(fx.git(['log', '-1', '--format=%an'])).toBe(FIXTURE_USER_NAME)
    } finally {
      delete process.env.GIT_AUTHOR_NAME
    }
  })
})

// What a child spawned WITHOUT an `env` option sees. Under jest that is the worker's environment,
// not the spec's `process.env` copy, which is exactly the gap the isolation has to close.
function inheritedByChild(key: string): string | undefined {
  const out = execFileSync(
    process.execPath,
    ['-e', `process.stdout.write(JSON.stringify(process.env[${JSON.stringify(key)}] ?? null))`],
    { encoding: 'utf8' },
  )
  return (JSON.parse(out) as string | null) ?? undefined
}

// A suite with its own `execFileSync('git', ...)` calls gets the isolation through process.env, which
// is also what the code under test inherits.
describe('isolateProcessGitEnv', () => {
  const before = { global: process.env.GIT_CONFIG_GLOBAL, system: process.env.GIT_CONFIG_NOSYSTEM }
  const inheritedBefore = {
    global: inheritedByChild('GIT_CONFIG_GLOBAL'),
    system: inheritedByChild('GIT_CONFIG_NOSYSTEM'),
  }

  describe('while applied', () => {
    isolateProcessGitEnv()

    it('points git at an empty global config and switches the system config off', () => {
      expect(process.env.GIT_CONFIG_NOSYSTEM).toBe('1')
      const global = process.env.GIT_CONFIG_GLOBAL as string
      expect(fs.readFileSync(global, 'utf8')).toBe('')
      const dir = tempDir('spec-process-env-')
      execFileSync('git', ['init', '--quiet', '--initial-branch', 'main'], { cwd: dir })
      const listed = execFileSync('git', ['config', '--list', '--show-origin'], {
        cwd: dir,
        encoding: 'utf8',
      })
      expect(listed).not.toContain(global)
      expect(listed).not.toContain('user.name')
    })

    it('reaches a child spawned without an explicit env, as code under test usually does', () => {
      expect(inheritedByChild('GIT_CONFIG_NOSYSTEM')).toBe('1')
      expect(inheritedByChild('GIT_CONFIG_GLOBAL')).toBe(process.env.GIT_CONFIG_GLOBAL)
    })
  })

  it('restores the previous values once the describe that applied it has finished', () => {
    expect(process.env.GIT_CONFIG_GLOBAL).toBe(before.global)
    expect(process.env.GIT_CONFIG_NOSYSTEM).toBe(before.system)
    expect(inheritedByChild('GIT_CONFIG_GLOBAL')).toBe(inheritedBefore.global)
    expect(inheritedByChild('GIT_CONFIG_NOSYSTEM')).toBe(inheritedBefore.system)
  })
})

// A committed symlink built through git's index, so the tests that need one run on a Windows
// checkout too, where creating a file symlink needs a privilege.
describe('stageSymlinks and commitSymlinks', () => {
  const links = { environ: '/proc/1/environ', 'src/claude.json': '../../home/.claude.json' }
  const modesIn = (listing: string) => listing.split('\n').map((entry) => entry.split(' ')[0])

  it('stages each link as a symlink entry holding its target, and commits nothing', () => {
    const fx = gitFixture()
    const head = fx.commitFile('a.txt', 'a\n')
    stageSymlinks(fx, links)
    expect(modesIn(fx.git(['ls-files', '--stage', '--', 'environ', 'src/claude.json']))).toEqual([
      '120000',
      '120000',
    ])
    expect(fx.git(['cat-file', 'blob', ':src/claude.json'])).toBe('../../home/.claude.json')
    expect(fx.git(['rev-parse', 'HEAD'])).toBe(head)
    expect(fs.existsSync(path.join(fx.dir, 'environ'))).toBe(false)
  })

  it('commits the links with the message given and answers the new commit', () => {
    const fx = gitFixture()
    fx.commitFile('a.txt', 'a\n')
    const sha = commitSymlinks(fx, links, 'feat: links')
    expect(sha).toBe(fx.git(['rev-parse', 'HEAD']))
    expect(fx.git(['log', '-1', '--format=%s'])).toBe('feat: links')
    expect(modesIn(fx.git(['ls-tree', '-r', sha, '--', 'environ', 'src/claude.json']))).toEqual([
      '120000',
      '120000',
    ])
  })

  it('runs in a repository that is not a fixture, under the environment a child inherits', () => {
    const fx = gitFixture()
    stageSymlinks({ dir: fx.dir }, { link: 'target' })
    expect(modesIn(fx.git(['ls-files', '--stage', '--', 'link']))).toEqual(['120000'])
  })

  it('stages nothing for no links', () => {
    const fx = gitFixture()
    fx.commitFile('a.txt', 'a\n')
    stageSymlinks(fx, {})
    expect(fx.git(['ls-files', '--stage'])).toMatch(/^100644 \w+ 0\ta\.txt$/)
  })
})
