import { execFile, execFileSync, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative } from 'node:path'
import { toPosixPath } from '../../util/posix-path'
import {
  CHILD_ENV_ALLOWLIST_BASE,
  GIT_CHILD_ENV_ALLOWLIST,
  LOCAL_MS,
  MAX_WIKI_SEGMENTS,
  NETWORK_MS,
  NO_REPO_PROGRAM_ARGS,
  basicCredential,
  budgetMsFor,
  failureText,
  gitCallEnv,
  gitChildEnv,
  gitFailureText,
  harnessChildEnv,
  isSafeSegment,
  isSafeWikiName,
  noRepoPrograms,
  redactSecrets,
  runBoundedGit,
  runGitProcess,
  subcommandOf,
  withDeadline,
  type GitExec,
} from './git-run'
import { tempDir } from '../../testing/temp-dir'
import { isolateProcessGitEnv } from '../../testing/git-fixture'

// The fixtures below run git with their own identity; the host's git config must not reach them.
isolateProcessGitEnv()

// The one git runner both halves of the write path use: the fetch-only agent workspace
// (`git-workspace.ts`) and the writer that pushes under a grant (`gitlab-wiki-writer.ts`). It exists
// because those two files each carried their own copy of all of this, and two copies of a credential
// redactor is the worst possible thing to have two copies of: the day one of them learns a new place
// a token can appear, the other keeps leaking it. This repository has already paid for a duplicated
// parser once (`fix/duplicate-plan-parsers`, merged in 150c7956).
//
// So what is asserted here is exactly what the two callers must be able to rely on and what nobody
// should have to re-test in either of them: the timeout budget, the deadline, the credential
// environment, the redactor and the name guard. The properties that are about the WORKSPACE (no push
// path in reach of the agent) or about the WRITER (a grant verified before anything is cloned) stay
// in those two specs, because they are properties of those units and not of this one.
//
// Real git in a real temp directory throughout, for the reason `git-workspace.spec.ts:25-30` gives:
// what this unit is judged on is what git actually does, and a mocked child process would assert the
// author's beliefs about git rather than git.
//
// One test here deliberately waits out the local budget, because "a hanging call is killed" cannot be
// proved in less time than the budget it is bounded by. Same raised limit as the sibling specs.
jest.setTimeout(30_000)

// A token shaped like the ones the deployment really carries (`KB_WIKI_READ_TOKEN`,
// `KB_WIKI_WRITE_TOKEN`), and a second secret, because the writer hands the redactor two of them
// (its push token and the grant secret) while the workspace hands it one.
const TOKEN = 'glpat-write-token-9c1f'
const SECRET = 'grant-secret-4b27'
const BASE_URL = 'https://gitlab.example.com'

// Sets the REAL process environment for the duration of one body and puts it back afterwards,
// whatever the body does. The cases that use it are about what the backend's own environment does
// to a git child, so an injected environment object would not prove them: the default path is the
// one that ships, and it reads `process.env` itself.
async function withProcessEnv(
  vars: Record<string, string>,
  body: () => Promise<void>,
): Promise<void> {
  const before = Object.keys(vars).map((key): [string, string | undefined] => [
    key,
    process.env[key],
  ])
  Object.assign(process.env, vars)
  try {
    await body()
  } finally {
    for (const [key, value] of before) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  }
}

// A `file://` URL of a local path, which is how a clone is exercised without a network or a
// credential. Windows paths need the separators turned round and a slash in front of the drive.
function fileUrl(path: string): string {
  const slashed = path.replace(/\\/g, '/')
  return `file://${slashed.startsWith('/') ? '' : '/'}${slashed}`
}

// A real wiki-shaped source repository to clone from: one page, one commit, no network. Identity
// comes in on the command line, so the fixture does not depend on the machine's global git config.
function seedOriginRepo(path: string): void {
  execFileSync('git', ['init', '-b', 'main', path], { stdio: 'ignore' })
  writeFileSync(join(path, 'Home.md'), '# Home\n')
  const identity = ['-c', 'user.name=Git Run Spec', '-c', 'user.email=spec@invalid']
  execFileSync('git', [...identity, 'add', '--all'], { cwd: path, stdio: 'ignore' })
  execFileSync('git', [...identity, 'commit', '-m', 'seed the wiki'], {
    cwd: path,
    stdio: 'ignore',
  })
}

describe('git-run', () => {
  let dir: string

  beforeEach(() => {
    dir = tempDir('kb-git-run-')
  })

  describe('subcommandOf', () => {
    // Read off the POSITION rather than by looking for the word anywhere in the array. A branch name
    // or a config value can be the word "fetch", and a timeout budget picked from a value is a budget
    // picked from input.
    it('reads the subcommand past the global options that take a value', () => {
      expect(subcommandOf(['-c', 'diff.algorithm=myers', 'diff', '--no-color'])).toBe('diff')
      expect(subcommandOf(['-C', '/srv/kb', 'rev-parse', 'HEAD'])).toBe('rev-parse')
      expect(subcommandOf(['--git-dir', '/srv/kb/.git', 'status'])).toBe('status')
      expect(subcommandOf(['--work-tree', '/srv/kb', 'add', '--all'])).toBe('add')
    })

    it('is undefined for an argument list that never reaches a subcommand', () => {
      expect(subcommandOf([])).toBeUndefined()
      expect(subcommandOf(['--version'])).toBeUndefined()
      expect(subcommandOf(['-c', 'alias.co=checkout'])).toBeUndefined()
    })
  })

  describe('budgetMsFor', () => {
    // The union of what the two callers run over the network: the workspace clones and fetches, the
    // writer clones, pushes and reads the remote head with `ls-remote`. Before this file there were
    // two lists, each covering only its own caller, so the list is a union rather than a choice
    // between them: it leaves both callers on exactly the budget they had, and it is the reason a
    // third caller cannot inherit a 15 second budget for a network call by accident.
    it.each([['clone'], ['fetch'], ['push'], ['ls-remote']])(
      'gives %s the network budget',
      (subcommand) => {
        expect(budgetMsFor([subcommand])).toBe(NETWORK_MS)
      },
    )

    // `GIT_TERMINAL_PROMPT=0` turns a credential prompt into an error, but it does nothing about a
    // network hang, and this runs on a request path. A local call that has not come back after 15
    // seconds has a problem the network cannot explain (`core/docs/docs-repo.ts:49-52`).
    it.each([['rev-parse'], ['diff'], ['apply'], ['add'], ['commit'], ['config'], ['status']])(
      'gives %s the local budget',
      (subcommand) => {
        expect(budgetMsFor([subcommand])).toBe(LOCAL_MS)
      },
    )

    it('gives the local budget to a real call of each caller', () => {
      expect(budgetMsFor(['-c', 'diff.algorithm=myers', 'diff', '--no-color', 'HEAD', '--'])).toBe(
        LOCAL_MS,
      )
      expect(budgetMsFor(['push', '--force-with-lease=refs/heads/main:abc', 'origin'])).toBe(
        NETWORK_MS,
      )
    })

    // The hole the positional read closes: a configured branch or config value that happens to read
    // like a network subcommand must not buy a call the longer budget, because that value comes from
    // outside this process.
    it('does not let a config value or a branch name buy the network budget', () => {
      expect(budgetMsFor(['-c', 'alias.f=fetch', 'rev-parse', 'HEAD'])).toBe(LOCAL_MS)
      expect(budgetMsFor(['rev-parse', 'refs/heads/clone'])).toBe(LOCAL_MS)
    })
  })

  describe('withDeadline', () => {
    it('hands back what the work resolved to', async () => {
      await expect(withDeadline(Promise.resolve('a1b2c3'), 5_000, 'rev-parse')).resolves.toBe(
        'a1b2c3',
      )
    })

    it('rejects with the work own failure when the work loses no time', async () => {
      const failing = Promise.reject(new Error('fatal: not a git repository'))
      await expect(withDeadline(failing, 5_000, 'rev-parse')).rejects.toThrow(
        /not a git repository/,
      )
    })

    // `execFile`'s own timeout only reaches the child. `git clone` and `git push` start a remote
    // helper as a GRANDCHILD, and a grandchild that inherited the pipes can keep the promise alive
    // past that timeout, so there is one more cut-off outside it (the lesson `docs-repo.ts:41-46`
    // records). Without this the request thread waits forever on a blackholed wiki host.
    it('rejects a call that never settles, and names the subcommand that hung', async () => {
      const never = new Promise<string>(() => {})

      const failure = await withDeadline(never, 20, 'fetch').catch((err: Error) => err.message)

      // The subcommand is in the message because the two callers both funnel several calls through
      // one runner: "git timed out" alone leaves whoever reads the log unable to tell a hung fetch
      // from a hung diff, which are an unreachable wiki and a broken working tree.
      expect(failure).toContain('fetch')
      expect(failure).toMatch(/timed out/)
      expect(failure).toContain('20')
    })

    it('names the call rather than nothing when the arguments carry no subcommand', async () => {
      const never = new Promise<string>(() => {})

      await expect(withDeadline(never, 20, undefined)).rejects.toThrow(/git call timed out/)
    })
  })

  describe('runGitProcess', () => {
    it('runs git in the directory it was given and hands back stdout', async () => {
      execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })

      await expect(runGitProcess(['rev-parse', '--git-dir'], { cwd: dir })).resolves.toContain(
        '.git',
      )
    })

    // The environment of a call is what THIS call adds, over the ALLOWLIST of `gitChildEnv` rather
    // than over the whole of `process.env`. Both callers rely on that in two directions: the
    // credential arrives (it travels in the environment and nowhere else), and `PATH` survives, so a
    // call site cannot accidentally drop it and leave git unfindable.
    it('lets the variables of one call through to the child', async () => {
      execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })

      const out = await runGitProcess(['config', '--get', 'user.name'], {
        cwd: dir,
        env: {
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'user.name',
          GIT_CONFIG_VALUE_0: 'Write Gate Runner Spec',
        },
      })

      expect(out.trim()).toBe('Write Gate Runner Spec')
    })

    it('rejects on a non-zero exit rather than returning git stderr as output', async () => {
      await expect(runGitProcess(['rev-parse', '--verify', 'HEAD'], { cwd: dir })).rejects.toThrow()
    })

    // The property, not the mechanism: a git call that never finishes does not hang the request. It
    // costs the local budget in real time, which is why it is one test and not several, and it is
    // worth the seconds because the alternative is a request path with an unbounded wait on it.
    // `hash-object --stdin` waits for a stdin that is never written and never closed, which is as
    // close to a blackholed network call as a hermetic test can get. It needs no repository, which
    // is why this is the one test in here that does not seed one.
    //
    // The cwd is the temp ROOT rather than this test's own directory, and that is not tidiness.
    // Windows holds the working directory of a running process open, and a killed process releases
    // that handle a moment AFTER the kill returns; under a loaded machine (this file runs beside 29
    // other suites) the moment outlasts the retries of the removal in `tempDir`'s `afterAll`, which then
    // fails with `EPERM` and reports this test as broken for a reason that has nothing to do with
    // the property it states. Observed on 2026-09-10. A directory nobody deletes takes the whole
    // race out, and the deadline is exactly as real either way.
    it('kills a git call that hangs, and the failure names the subcommand', async () => {
      const started = Date.now()

      const failure = await runGitProcess(['hash-object', '--stdin'], { cwd: tmpdir() }).then(
        () => 'the call returned instead of hanging',
        (err: unknown) => failureText(err),
      )

      expect(failure).toContain('hash-object')
      // Bounded by the local budget plus the grace the outer deadline adds, so a runner that lost
      // its timeout would fail here rather than run until jest gives up.
      expect(Date.now() - started).toBeLessThan(LOCAL_MS + 10_000)
    })

    // THE blocker this file was reviewed for. Two of the git calls of this package run with their
    // cwd INSIDE the clone the documentation agent may write to at will (`git-workspace.ts`
    // `material()` and `refresh()`), and git reads configuration out of that repository's own
    // `.git/config`, where `core.pager`, `core.fsmonitor`, `diff.external`, a textconv, a filter
    // driver and `credential.helper` all NAME A PROGRAM git then executes. While this runner spread
    // the whole `process.env` into every child, one line written into that file bought the agent a
    // program running with the backend's FULL environment, `KB_WIKI_WRITE_TOKEN` and
    // `KB_WRITE_GRANT_SECRET` included: the one credential this package exists to keep out of the
    // workspace (plan 5.1 point 1) and the key that signs every grant.
    //
    // Observed through REAL git rather than through the object the module builds, because that is
    // where the leak would be: configuration taken from the environment outranks every config file,
    // so a child that inherited `GIT_CONFIG_*` prints the inherited value straight back.
    it('keeps what lives in the process environment out of the git child', async () => {
      execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })

      await withProcessEnv(
        {
          // The two secrets under the names the deployment really carries them under
          // (`.env.example`), plus a git-readable variable that makes the inheritance observable.
          KB_WIKI_WRITE_TOKEN: TOKEN,
          KB_WRITE_GRANT_SECRET: SECRET,
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'user.name',
          GIT_CONFIG_VALUE_0: SECRET,
        },
        async () => {
          const said = await runGitProcess(['config', '--get', 'user.name'], { cwd: dir }).then(
            (out) => out,
            (err: unknown) => failureText(err),
          )

          // Either git found the machine's own `user.name` or it found none at all; what it must
          // never find is a value this process was holding.
          expect(said).not.toContain(SECRET)
          const child = gitChildEnv()
          expect(child).not.toHaveProperty('KB_WIKI_WRITE_TOKEN')
          expect(child).not.toHaveProperty('KB_WRITE_GRANT_SECRET')
          expect(Object.values(child)).not.toContain(TOKEN)
          expect(Object.values(child)).not.toContain(SECRET)
        },
      )
    })

    // The same blocker from the other side, and what completes it. `GIT_CONFIG_NOSYSTEM` turns off
    // the MACHINE-wide gitconfig, but the allowlist forwards `HOME` and `USERPROFILE` because git
    // resolves `~/.ssh` and its helper state out of them, and it resolves the PER-USER config out of
    // exactly the same two. That file names programs the way a repository config does: a global
    // `core.hooksPath`, a `credential.helper`, a `core.pager`, a `diff.external`. So both costs the
    // allowlist closes (a hook that sees the write token, a credential helper running inside the
    // agent's workspace) stayed open through the host account's own configuration, which on a
    // developer machine is whatever the last tool to touch it wrote.
    //
    // Observed through REAL git, because the question is what git resolves and not what this module
    // believes: the two keys are planted in a `.gitconfig` under a `HOME` the child really gets.
    it('ignores the per-user gitconfig that the forwarded HOME points at', async () => {
      execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
      const home = join(dir, 'home')
      mkdirSync(home)
      writeFileSync(
        join(home, '.gitconfig'),
        '[core]\n\thooksPath = /planted/hooks\n[credential]\n\thelper = /planted/helper\n',
      )

      // Both spellings, since git resolves the per-user file from `HOME` on POSIX and from `HOME`
      // or `USERPROFILE` on Windows, and both are on the allowlist.
      await withProcessEnv({ HOME: home, USERPROFILE: home }, async () => {
        const read = async (key: string): Promise<string> =>
          runGitProcess(['config', '--get', key], { cwd: dir }).then(
            (out) => out,
            // `config --get` of a key with no value exits non-zero, which is the outcome this test
            // wants; the failure text names the command and never the planted value.
            (err: unknown) => failureText(err),
          )

        expect(await read('core.hooksPath')).not.toContain('/planted/hooks')
        expect(await read('credential.helper')).not.toContain('/planted/helper')
      })
    })

    // The other half of that fix: turning the per-user config off must not turn the CREDENTIAL off,
    // and the two travel in neighbouring variables. A planted `http.<url>.extraheader` in the
    // per-user file is also the sharpest form of the leak, because it is the one config key that
    // could put a header of somebody else's choosing on a request this process authenticates.
    it('takes the credential of the call and not one from the per-user gitconfig', async () => {
      execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
      const home = join(dir, 'home')
      mkdirSync(home)
      writeFileSync(
        join(home, '.gitconfig'),
        `[http "${BASE_URL}/"]\n\textraheader = Authorization: Basic planted-credential\n`,
      )

      await withProcessEnv({ HOME: home, USERPROFILE: home }, async () => {
        const out = await runGitProcess(['config', '--get-all', `http.${BASE_URL}/.extraheader`], {
          cwd: dir,
          env: gitCallEnv({ baseUrl: BASE_URL, token: TOKEN }, true),
        })

        expect(out.trim()).toBe(`Authorization: Basic ${basicCredential(TOKEN)}`)
        expect(out).not.toContain('planted-credential')
      })
    })

    // Requirement (b) of the fix, end to end: the credential is built BY this module rather than
    // inherited, so the allowlist must not take it away. A `config --get` of the very key
    // `gitCallEnv` injects is the shortest real-git proof that the trio arrived.
    it('carries the credential of a call into the real child', async () => {
      execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
      const env = gitCallEnv({ baseUrl: BASE_URL, token: TOKEN }, true)

      const out = await runGitProcess(['config', '--get', `http.${BASE_URL}/.extraheader`], {
        cwd: dir,
        env,
      })

      expect(out.trim()).toBe(`Authorization: Basic ${basicCredential(TOKEN)}`)
    })

    // The regression test for requirement (a): an allowlist that is too narrow breaks every clone in
    // production while a spec that only inspects the built object stays green. A `file://` clone is
    // the closest a hermetic test gets to the real thing: it exercises the same code path with no
    // network and no credential, so what it proves is that git still RUNS with the reduced
    // environment (`PATH`, `HOME`/`USERPROFILE`, the temp directory, and on Windows `SystemRoot`).
    it('still clones a real repository with the reduced environment', async () => {
      const origin = join(dir, 'origin')
      const clone = join(dir, 'clone')
      seedOriginRepo(origin)

      await runGitProcess(['clone', '--no-tags', fileUrl(origin), clone], { cwd: dir })

      const head = await runGitProcess(['rev-parse', 'HEAD'], { cwd: clone })
      expect(head.trim()).toMatch(/^[0-9a-f]{40}$/)
      const tracked = await runGitProcess(['ls-files'], { cwd: clone })
      expect(tracked).toContain('Home.md')
    })
  })

  // The child environment is built from an ALLOWLIST rather than from `process.env`, and this is the
  // list itself. It is exported because it is a DEPLOYMENT fact and not an implementation detail: the
  // families on it are what git needs to reach a real wiki through the Foundation forward proxy, and
  // a list that is too narrow fails in production while every `file://` spec stays green.
  describe('gitChildEnv', () => {
    it('copies what git needs and nothing else', () => {
      const env = gitChildEnv(
        {},
        {
          PATH: '/usr/bin:/bin',
          HOME: '/home/node',
          TMPDIR: '/tmp',
          LANG: 'C.UTF-8',
          // The proxy family this deployment really sets (`core/net/outbound-proxy.ts` reads exactly
          // these six spellings), and the CA file git itself reads.
          HTTPS_PROXY: 'http://proxy.example.com:8888',
          no_proxy: '.example.com,203.0.113.10',
          GIT_SSL_CAINFO: '/etc/ssl/example-root.pem',
          NODE_EXTRA_CA_CERTS: '/etc/ssl/example-root.pem',
          // Everything below is the backend's own business and none of git's.
          KB_WIKI_WRITE_TOKEN: TOKEN,
          KB_WIKI_READ_TOKEN: 'glpat-read-token-01',
          KB_WRITE_GRANT_SECRET: SECRET,
          ANTHROPIC_API_KEY: 'sk-ant-none-of-gits-business',
          DB_PASSWORD: 'pg-password',
        },
      )

      expect(env.PATH).toBe('/usr/bin:/bin')
      expect(env.HOME).toBe('/home/node')
      expect(env.TMPDIR).toBe('/tmp')
      expect(env.LANG).toBe('C.UTF-8')
      expect(env.HTTPS_PROXY).toBe('http://proxy.example.com:8888')
      expect(env.no_proxy).toBe('.example.com,203.0.113.10')
      expect(env.GIT_SSL_CAINFO).toBe('/etc/ssl/example-root.pem')
      expect(env.NODE_EXTRA_CA_CERTS).toBe('/etc/ssl/example-root.pem')
      expect(env).not.toHaveProperty('KB_WIKI_WRITE_TOKEN')
      expect(env).not.toHaveProperty('KB_WIKI_READ_TOKEN')
      expect(env).not.toHaveProperty('KB_WRITE_GRANT_SECRET')
      expect(env).not.toHaveProperty('ANTHROPIC_API_KEY')
      expect(env).not.toHaveProperty('DB_PASSWORD')
    })

    // Requirement (c). A key that is not set must stay UNSET rather than arrive as an empty string:
    // an empty `HOME` is not "no HOME" to git, it is a home directory at the root of nothing, and an
    // empty `PATH` changes where git looks for its own helpers. So the copy is by presence.
    it('leaves a variable that is not set absent rather than empty', () => {
      const env = gitChildEnv({}, { PATH: '/usr/bin' })

      expect(env).not.toHaveProperty('HOME')
      expect(env).not.toHaveProperty('HTTPS_PROXY')
      expect(Object.values(env)).not.toContain('')
      for (const key of GIT_CHILD_ENV_ALLOWLIST) {
        if (key !== 'PATH') {
          expect(Object.hasOwn(env, key)).toBe(false)
        }
      }
    })

    // Cheap, and all three of them close a program-execution path rather than a preference:
    // `GIT_CONFIG_NOSYSTEM` stops the machine-wide gitconfig from contributing a `core.pager` or a
    // `credential.helper` of its own, `GIT_CONFIG_GLOBAL` does the same for the host account's
    // per-user file (which `HOME` and `USERPROFILE` on the allowlist would otherwise lead git
    // straight to), and `GIT_TERMINAL_PROMPT=0` turns a credential prompt into an error instead of a
    // request thread blocked on a terminal this process does not have. None is overridable by a call
    // site: they are set AFTER what the call adds.
    it('turns the system gitconfig and the terminal prompt off, and lets no call turn them back on', () => {
      const env = gitChildEnv({ GIT_CONFIG_NOSYSTEM: '0', GIT_TERMINAL_PROMPT: '1' }, { PATH: 'x' })

      expect(env.GIT_CONFIG_NOSYSTEM).toBe('1')
      expect(env.GIT_TERMINAL_PROMPT).toBe('0')
    })

    // The per-user config is turned off by pointing git at a file that is not there, and every part
    // of that sentence is asserted, because each one is a way to get it wrong:
    //
    //   * SET at all, or git falls back to `$HOME/.gitconfig` and nothing changed;
    //   * ABSOLUTE, or git resolves it against the cwd, which for two of this package's calls is the
    //     clone the agent may write to, and the agent would then own the file git reads;
    //   * NOT EXISTING, since a config file git cannot open is skipped rather than an error;
    //   * UNPREDICTABLE, so nobody who can write in the temp directory can plant it there;
    //   * and NOT overridable by a call site, the way the other two flags are not.
    it('points the global gitconfig at an absolute file that does not exist', () => {
      const planted = join(dir, '.gitconfig')
      writeFileSync(planted, '[core]\n\tpager = /planted/pager\n')

      const env = gitChildEnv({ GIT_CONFIG_GLOBAL: planted }, { PATH: 'x', HOME: dir })
      const pointsAt = env.GIT_CONFIG_GLOBAL ?? ''

      expect(pointsAt).not.toBe('')
      expect(isAbsolute(pointsAt)).toBe(true)
      expect(existsSync(pointsAt)).toBe(false)
      expect(pointsAt).not.toBe(planted)
      // Not a fixed name: a path two runs of the backend agree on is a path a third party can create
      // in advance, which would hand the whole hole back. Asserted as the shape of the suffix, since
      // a second process cannot be observed from inside this one.
      expect(basename(pointsAt)).toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/)
    })

    // What the call adds reaches the child, which is what the credential of `gitCallEnv` rides on.
    it('carries the credential trio a call built', () => {
      const env = gitChildEnv(gitCallEnv({ baseUrl: BASE_URL, token: TOKEN }, true), {
        PATH: '/usr/bin',
      })

      expect(env.GIT_CONFIG_COUNT).toBe('1')
      expect(env.GIT_CONFIG_KEY_0).toBe(`http.${BASE_URL}/.extraheader`)
      expect(env.GIT_CONFIG_VALUE_0).toBe(`Authorization: Basic ${basicCredential(TOKEN)}`)
    })

    // The list is not a taste question, so it is asserted rather than described: `PATH` is how git
    // finds its own subcommands, the temp directory is where it writes packs and patches, and the
    // proxy and CA families are the only way out of the Kubernetes VLAN.
    it('carries the families this deployment cannot reach a wiki without', () => {
      expect(GIT_CHILD_ENV_ALLOWLIST).toEqual(
        expect.arrayContaining([
          'PATH',
          'HOME',
          'USERPROFILE',
          'SystemRoot',
          'TEMP',
          'TMP',
          'TMPDIR',
          'HTTP_PROXY',
          'HTTPS_PROXY',
          'NO_PROXY',
          'http_proxy',
          'https_proxy',
          'no_proxy',
          'GIT_SSL_CAINFO',
          'SSL_CERT_FILE',
          'NODE_EXTRA_CA_CERTS',
        ]),
      )
      // Nothing that carries a secret of this deployment, whatever else the list grows.
      expect(
        GIT_CHILD_ENV_ALLOWLIST.some((key) => /TOKEN|SECRET|PASSWORD|API_KEY/i.test(key)),
      ).toBe(false)
    })
  })

  // scan family 9's non-git counterpart: the same mechanism, for a harness-spawned CLI (opencode,
  // the local-worktree agent) rather than a git process.
  describe('harnessChildEnv', () => {
    it('copies the infra families and nothing this backend holds of its own', () => {
      const env = harnessChildEnv(
        {},
        {
          PATH: '/usr/bin:/bin',
          HOME: '/home/node',
          TMPDIR: '/tmp',
          LANG: 'C.UTF-8',
          HTTPS_PROXY: 'http://proxy.example.com:8888',
          NODE_EXTRA_CA_CERTS: '/etc/ssl/example-root.pem',
          // None of a spawned CLI's business.
          HARNESS_GITLAB_WRITE_TOKEN: TOKEN,
          ANTHROPIC_API_KEY: 'sk-ant-none-of-its-business',
          DB_PASSWORD: 'pg-password',
        },
      )

      expect(env.PATH).toBe('/usr/bin:/bin')
      expect(env.HOME).toBe('/home/node')
      expect(env.TMPDIR).toBe('/tmp')
      expect(env.LANG).toBe('C.UTF-8')
      expect(env.HTTPS_PROXY).toBe('http://proxy.example.com:8888')
      expect(env.NODE_EXTRA_CA_CERTS).toBe('/etc/ssl/example-root.pem')
      expect(env).not.toHaveProperty('HARNESS_GITLAB_WRITE_TOKEN')
      expect(env).not.toHaveProperty('ANTHROPIC_API_KEY')
      expect(env).not.toHaveProperty('DB_PASSWORD')
    })

    it('carries what a call adds, layered over the allowlist', () => {
      const env = harnessChildEnv({ XDG_DATA_HOME: '/tmp/lane-a' }, { PATH: '/usr/bin' })
      expect(env.XDG_DATA_HOME).toBe('/tmp/lane-a')
      expect(env.PATH).toBe('/usr/bin')
    })

    it('sets none of the git-specific hardening flags gitChildEnv sets — they name git config levels, not anything a non-git CLI reads', () => {
      const env = harnessChildEnv({}, { PATH: '/usr/bin' })
      expect(env).not.toHaveProperty('GIT_CONFIG_NOSYSTEM')
      expect(env).not.toHaveProperty('GIT_CONFIG_GLOBAL')
      expect(env).not.toHaveProperty('GIT_TERMINAL_PROMPT')
    })

    it('leaves an absent variable absent rather than empty, same as gitChildEnv', () => {
      const env = harnessChildEnv({}, { PATH: '/usr/bin' })
      expect(env).not.toHaveProperty('HOME')
      for (const key of CHILD_ENV_ALLOWLIST_BASE) {
        if (key !== 'PATH') expect(Object.hasOwn(env, key)).toBe(false)
      }
    })

    // The one family GIT_CHILD_ENV_ALLOWLIST has that this one deliberately does not: git's own
    // dedicated CA-bundle variable is meaningless to a non-git child.
    it('is exactly GIT_CHILD_ENV_ALLOWLIST minus GIT_SSL_CAINFO', () => {
      expect(CHILD_ENV_ALLOWLIST_BASE).toEqual(
        GIT_CHILD_ENV_ALLOWLIST.filter((key) => key !== 'GIT_SSL_CAINFO'),
      )
    })
  })

  // The half the environment allowlist does NOT do, and used to claim it did. MEASURED by hand with
  // real git 2.45.1: a `.git/hooks/reference-transaction` in a clone runs during `git fetch` as soon
  // as the fetch moves a ref, and its environment carries this call's
  // `GIT_CONFIG_VALUE_0=Authorization: Basic <token>`, because the credential arrives through `add`
  // and a child inherits it. The same fetch with `-c core.hooksPath=<absolute nonexistent>` in front
  // of it: the hook does not run, the fetch still succeeds, and a `core.hooksPath` the repository
  // config itself sets is overridden rather than merged.
  describe('noRepoPrograms', () => {
    it('names a hooks directory that is absolute, random and not there', () => {
      const hooks = NO_REPO_PROGRAM_ARGS[NO_REPO_PROGRAM_ARGS.indexOf('-c') + 1].replace(
        'core.hooksPath=',
        '',
      )

      // Absolute, because a relative name resolves against the cwd, and for the calls this is for
      // the cwd IS the directory the agent may write in.
      expect(isAbsolute(hooks)).toBe(true)
      expect(existsSync(hooks)).toBe(false)
      // Not a fixed name, for the reason `ABSENT_GLOBAL_GITCONFIG` gives: a path two runs agree on
      // is a path a third party can create in advance and hand the hole straight back.
      expect(basename(hooks)).toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/)
    })

    it('turns off the second road as well, which needs no ref to move', () => {
      // MEASURED: a `core.fsmonitor = <script>` in the repository config runs on `git status`, on
      // the `add --intent-to-add` the workspace makes before every diff, AND on the credentialed
      // fetch. `false` rather than an empty value, because false is git's own spelling for none.
      expect(NO_REPO_PROGRAM_ARGS).toContain('core.fsmonitor=false')
    })

    it('puts the flags in front, where git reads them, and leaves the budget readable', () => {
      const hardened = noRepoPrograms(['fetch', '--no-tags', 'origin'])

      // `-c` is a global option: git refuses it after the subcommand.
      expect(hardened.slice(0, NO_REPO_PROGRAM_ARGS.length)).toEqual([...NO_REPO_PROGRAM_ARGS])
      expect(hardened.slice(NO_REPO_PROGRAM_ARGS.length)).toEqual(['fetch', '--no-tags', 'origin'])
      // And the budget is still read off the real subcommand rather than off a flag, which is the
      // one thing prepending options could quietly have broken.
      expect(subcommandOf(hardened)).toBe('fetch')
      expect(budgetMsFor(hardened)).toBe(NETWORK_MS)
      expect(budgetMsFor(noRepoPrograms(['diff', 'HEAD']))).toBe(LOCAL_MS)
    })
  })

  describe('basicCredential', () => {
    it('encodes the conventional oauth2 user and the token as the password', () => {
      expect(Buffer.from(basicCredential(TOKEN), 'base64').toString('utf8')).toBe(`oauth2:${TOKEN}`)
    })

    // Base64 is the encoding the Basic scheme requires rather than a protection, and it has one
    // property that IS a protection: its output carries no CR and no LF, so a token with a newline in
    // it cannot inject a second header line into the request.
    it('carries no line break, whatever the token contains', () => {
      const encoded = basicCredential('two\r\nlines: and a header')
      expect(encoded).not.toMatch(/[\r\n]/)
      expect(Buffer.from(encoded, 'base64').toString('utf8')).toContain('two')
    })
  })

  describe('gitCallEnv', () => {
    // Not a rope for the credential: it is what turns "git cannot authenticate" into an ERROR rather
    // than a read on a terminal this process does not have, which would hang the request instead of
    // failing it.
    it('turns git terminal prompting off on every call, credential or not', () => {
      expect(gitCallEnv({ baseUrl: BASE_URL, token: TOKEN }, true).GIT_TERMINAL_PROMPT).toBe('0')
      expect(gitCallEnv({ baseUrl: BASE_URL, token: TOKEN }, false).GIT_TERMINAL_PROMPT).toBe('0')
      expect(gitCallEnv({ baseUrl: BASE_URL }, true).GIT_TERMINAL_PROMPT).toBe('0')
    })

    // The credential goes in as a scoped `http.<url>.extraheader` through `GIT_CONFIG_*`, and both
    // halves of that are the security property: not in the clone URL, which git persists into
    // `.git/config`, and not in argv, which is readable machine wide (`ps`, `/proc/<pid>/cmdline`,
    // the Windows process listing).
    it('hands the credential in as a header scoped to the base URL', () => {
      const env = gitCallEnv({ baseUrl: BASE_URL, token: TOKEN }, true)

      expect(env.GIT_CONFIG_COUNT).toBe('1')
      // Scoped rather than set for all of `http.`, so a redirect to another host does not carry the
      // Authorization header with it.
      expect(env.GIT_CONFIG_KEY_0).toBe(`http.${BASE_URL}/.extraheader`)
      expect(env.GIT_CONFIG_VALUE_0).toBe(`Authorization: Basic ${basicCredential(TOKEN)}`)
    })

    it('sets no GIT_CONFIG at all for a call that does not go over the network', () => {
      expect(gitCallEnv({ baseUrl: BASE_URL, token: TOKEN }, false)).toEqual({
        GIT_TERMINAL_PROMPT: '0',
      })
    })

    // The workspace's token is optional, because a wiki that needs no credential is a legitimate
    // deployment. An empty one has to become NO header rather than an empty one: an
    // `Authorization: Basic` with nothing behind it comes back as a permission failure, which sends
    // whoever reads the log after the wrong thing entirely.
    it.each([
      ['absent', undefined],
      ['empty', ''],
    ])('sets no GIT_CONFIG when the token is %s', (_name, token) => {
      expect(gitCallEnv({ baseUrl: BASE_URL, token }, true)).toEqual({ GIT_TERMINAL_PROMPT: '0' })
    })
  })

  // git's error text goes into the log, and the log gets pasted into a job run. The redaction sits in
  // the layer closest to the process rather than at each call site that would have to remember it,
  // which is the rule `harness/config-model/config-write.port.ts` and `gitlab-publish.adapter.ts`
  // already follow.
  describe('redactSecrets', () => {
    it('removes a token that appears in a URL, in a header and on its own', () => {
      const leak = [
        `fatal: unable to access 'https://oauth2:${TOKEN}@gitlab.example.com/x.wiki.git/'`,
        `fatal: bad config value 'Authorization: Basic ${basicCredential(TOKEN)}'`,
        `hint: the token ${TOKEN} was rejected`,
      ].join('\n')

      const clean = redactSecrets(leak, [TOKEN])

      expect(clean).not.toContain(TOKEN)
      // The encoded form is scrubbed too, because what the process was HANDED is the encoded one:
      // base64 is an encoding and not a protection, so a header echoed back is a published token.
      expect(clean).not.toContain(basicCredential(TOKEN))
      expect(clean.match(/\*\*\*/g)).toHaveLength(3)
      // What is left still says what went wrong, which is the whole point of keeping the text at all.
      expect(clean).toContain('unable to access')
      expect(clean).toContain('was rejected')
    })

    // The stricter of the two copies this file replaces. The workspace scrubbed its read token; the
    // writer scrubbed its push token AND the grant secret, with the reasoning that git never sees the
    // grant secret but a failure message assembled from several sources is exactly where an
    // assumption like that stops holding. This test pins the stricter behaviour for both callers.
    it('scrubs every secret it was given, not only the first', () => {
      const clean = redactSecrets(`git failed with ${TOKEN} and ${SECRET}`, [TOKEN, SECRET])

      expect(clean).not.toContain(TOKEN)
      expect(clean).not.toContain(SECRET)
    })

    // The failure mode this guard exists for: `String.split('')` splits into characters, so an empty
    // secret would replace every gap in the message with `***` and hand back a wall of asterisks
    // instead of the reason git failed. A deployment whose token failed to resolve is exactly when
    // somebody needs to read that reason.
    it.each([
      ['absent', undefined],
      ['empty', ''],
    ])('leaves the message alone when a secret is %s', (_name, secret) => {
      const message = 'fatal: could not read Username for https://gitlab.example.com'

      expect(redactSecrets(message, [secret])).toBe(message)
      expect(redactSecrets(message, [secret, TOKEN])).toBe(message)
      expect(redactSecrets(message, [])).toBe(message)
    })
  })

  describe('failureText', () => {
    it('joins what the process said with what it wrote to stderr', () => {
      const text = failureText({
        message: 'Command failed: git push origin HEAD',
        stderr: '  remote rejected  \n',
      })

      expect(text).toBe('Command failed: git push origin HEAD | remote rejected')
    })

    it('reads a failure that is not an object at all', () => {
      expect(failureText('git is not installed')).toBe('git is not installed')
      expect(failureText(undefined)).toBe('undefined')
    })
  })

  // THE security test of this unit. Both callers turn a failed git call into an error a person reads,
  // and both of them run that call with a credential in its environment. Failing OPEN here means the
  // component that holds the only push credential in the deployment writes it into a log line, and
  // from there into a job run, a ticket, a paste. Nothing downstream can take it back.
  describe('gitFailureText', () => {
    it('turns a non-zero exit into a text that names the subcommand and carries no credential', async () => {
      // A real failing git call, run the way the callers run it: the credential in the environment,
      // never in argv.
      const err = await runGitProcess(['rev-parse', '--verify', 'HEAD'], {
        cwd: dir,
        env: gitCallEnv({ baseUrl: BASE_URL, token: TOKEN }, true),
      }).then(
        () => new Error('the call succeeded, so there is no failure to render'),
        (failed: unknown) => failed,
      )

      const text = gitFailureText('rev-parse of the cloned head', err, [TOKEN, SECRET])

      // Named twice over: what the caller was doing, and git's own words about it. A caller has to be
      // able to tell "the wiki could not be reached" from "the draft could not be read".
      expect(text).toContain('rev-parse of the cloned head')
      expect(text).toContain('rev-parse')
      expect(text).toContain('not a git repository')
      expect(text).not.toContain(TOKEN)
      expect(text).not.toContain(basicCredential(TOKEN))
      expect(text).not.toContain(SECRET)
    })

    // The same call, with a git that echoes the header back. This is the shape the leak really takes:
    // git quotes a config value it could not parse, and the value is the Authorization header.
    it('scrubs both forms of the credential out of what git echoed back', () => {
      const echoed = {
        message: 'Command failed: git clone --branch=main -- https://host/x.wiki.git',
        stderr: `fatal: bad config value 'Authorization: Basic ${basicCredential(TOKEN)}' (${TOKEN})`,
      }

      const text = gitFailureText('clone of wiki "general-wiki"', echoed, [TOKEN, SECRET])

      expect(text).not.toContain(TOKEN)
      expect(text).not.toContain(basicCredential(TOKEN))
      expect(text).toContain('***')
      expect(text).toContain('clone of wiki "general-wiki"')
    })

    it('says that git gave no reason rather than nothing at all', () => {
      expect(gitFailureText('the fetch', { message: '', stderr: '' }, [TOKEN])).toContain(
        'git gave no reason',
      )
    })
  })

  // Both the chain id and the wiki name become path segments, of a directory and of a URL. The guard
  // is what keeps a name from writing outside the configured root or reaching a repository nobody
  // asked for, and the whole gate rests on a chain being bound to ONE wiki (plan 5.1 point 4).
  describe('isSafeSegment', () => {
    it.each([
      ['the parent directory', '..'],
      ['the current directory', '.'],
      ['a parent traversal', '../escape'],
      ['a nested traversal', 'a/../../escape'],
      ['a posix separator', 'chain/inner'],
      ['a windows separator', 'chain\\inner'],
      ['an absolute posix path', '/etc/passwd'],
      ['an absolute windows path', 'C:\\Windows'],
      ['a drive relative path', 'C:tmp'],
      ['the empty string', ''],
      ['a leading dash git would read as an option', '--upload-pack=touch'],
      ['a NUL byte', 'chain\u0000'],
      ['a leading dot', '.git'],
      ['a name of over a hundred characters', 'c'.repeat(101)],
    ])('refuses %s', (_name, value) => {
      expect(isSafeSegment(value)).toBe(false)
    })

    it.each([['chain-7f3a'], ['general-wiki'], ['a'], ['sampleapp.core_2'], ['c'.repeat(100)]])(
      'accepts %s',
      (value) => {
        expect(isSafeSegment(value)).toBe(true)
      },
    )
  })

  describe('isSafeWikiName', () => {
    // A GitLab project path legitimately carries slashes, so the name is checked segment by segment
    // rather than as one segment.
    it('accepts a group path', () => {
      expect(isSafeWikiName('general-wiki')).toBe(true)
      expect(isSafeWikiName('group/project')).toBe(true)
      expect(isSafeWikiName('group/sub/project')).toBe(true)
    })

    it.each([
      ['a parent traversal', '../other-project'],
      ['a traversal in the middle', 'group/../../other'],
      ['the empty name', ''],
      ['an empty segment', 'group//project'],
      ['a leading dash', '-o'],
      ['a scheme of its own', 'https://elsewhere/repo'],
      ['a windows separator', 'group\\project'],
    ])('refuses %s', (_name, wiki) => {
      expect(isSafeWikiName(wiki)).toBe(false)
    })

    // The cap is on the NUMBER of segments, because the name lands in a URL and a name of a thousand
    // segments is not a project path.
    it('refuses more segments than a project path has', () => {
      const segments = (count: number): string => Array.from({ length: count }, () => 'g').join('/')

      expect(isSafeWikiName(segments(MAX_WIKI_SEGMENTS))).toBe(true)
      expect(isSafeWikiName(segments(MAX_WIKI_SEGMENTS + 1))).toBe(false)
    })
  })
})

// scan family 9 ("an unscrubbed ambient environment is handed to a spawned child"). The invariant
// is a tree-wide property, not a per-site fix — the family's job is closing the PATTERN, including
// for a spawn nobody has written yet. Two source-level checks share the walker below: a cheap,
// precise regex for the one shape it names exactly (a literal spread), and a broader,
// import-based property (further down) for every other spelling of the same hazard — a bare
// `env: process.env` reference, an omitted `env` option, or a second builder that itself spreads
// `process.env` one function call removed from the call site. `gitChildEnv` / `harnessChildEnv` /
// `allowlistedChildEnv` (this file, above) are the one place allowed to touch `process.env` at
// all — that IS the mechanism, reading it key-by-key against an allowlist rather than handing it
// on whole — so this file alone is exempt from both checks, BY PATH (`EXEMPT` below), never by a
// comment marker: nothing about how a spawn site is written can opt it out. `*.spec.ts` /
// `*.test.ts` files are excluded from both: this repository already spreads process.env in several
// specs to drive a real git process against a real fixture repo (PATH/HOME/git all have to
// resolve for that), which is a pre-existing, unrelated convention — a test process holds none of
// this backend's real secrets the way the production spawn sites this family closes do.
const SRC_ROOT = join(__dirname, '..', '..', '..')
const EXEMPT = join(__dirname, 'git-run.ts')

function tsFilesUnder(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) {
      out.push(...tsFilesUnder(path))
    } else if (
      entry.name.endsWith('.ts') &&
      !entry.name.endsWith('.spec.ts') &&
      !entry.name.endsWith('.test.ts')
    ) {
      out.push(path)
    }
  }
  return out
}

describe('no production file spreads the ambient process.env into a spawned child', () => {
  const SPREAD_PATTERN = /\.\.\.\s*process\s*\.\s*env\b/

  it('holds for every non-test .ts file under backend/src', () => {
    const offenders: string[] = []
    for (const file of tsFilesUnder(SRC_ROOT)) {
      if (file === EXEMPT) continue
      const text = readFileSync(file, 'utf8')
      if (SPREAD_PATTERN.test(text)) offenders.push(toPosixPath(relative(SRC_ROOT, file)))
    }
    expect(offenders).toEqual([])
  })

  // The exemption is one real file, proved to be doing real work rather than sitting there unused —
  // if git-run.ts ever stopped needing it, the exemption would silently start covering nothing and
  // this would be the first place to notice.
  it('the exempted file is real and actually contains the pattern it is exempted from', () => {
    expect(existsSync(EXEMPT)).toBe(true)
    expect(SPREAD_PATTERN.test(readFileSync(EXEMPT, 'utf8'))).toBe(true)
  })

  // A regression test for the pattern itself, against throwaway fixtures rather than trusting the
  // production tree to always contain a live example of what it must catch.
  it('the sweep pattern matches the exact defect shape and nothing narrower', () => {
    expect(SPREAD_PATTERN.test('env: { ...process.env, GL_TOKEN: cfg.token }')).toBe(true)
    expect(SPREAD_PATTERN.test('env: { ...  process.env }')).toBe(true) // whitespace-tolerant
    // NOT a carve-out for the shape below — it is a statement of what this narrow, cheap check
    // does not reach. `env: process.env` (a bare reference, no spread) hands a child the exact
    // same whole environment and is NOT safe; it just is not THIS pattern's job to catch it, and
    // it is not hypothetical — `core/kb/answer/claude-cli-streamer.ts` does exactly this today
    // (`ops/child-env-allowlist/baseline.json`). What closes that gap, and the "no env option at
    // all" gap (execFile/spawn inherit everything when `env` is omitted, which is neither a
    // spread nor a bare reference), is the import-based property below: a file that imports a
    // spawning function from node:child_process must also import a builder from this file. This
    // assertion exists only so the one shape this regex *can* name precisely — the allowlist
    // builders' own legitimate `inherited: NodeJS.ProcessEnv = process.env` default parameter —
    // does not make the regex itself unusable by matching its own exemption's reason for being.
    expect(SPREAD_PATTERN.test('inherited: NodeJS.ProcessEnv = process.env')).toBe(false)
  })
})

// scan family 9, the property the spread regex above cannot state: a production file that spawns a
// child at all must route that spawn through this file's allowlist. Not "does this file's text
// contain a spread" — a bare `env: process.env` reference, an entirely omitted `env` option
// (execFile/spawn inherit everything when it is missing), and a second builder that itself spreads
// `process.env` one function call removed from the call site (`cloneEnv(process.env, ...)`, which
// itself does `{ ...base, ... }`) are three more spellings of the identical hazard, none of which
// contain the literal three-dot spread token the check above looks for — and all three are real,
// not hypothetical: `ops/child-env-allowlist/baseline.json` names a file doing each one today.
//
// The shape is `scripts/ratchets/trailer-sweep.js` + `ops/trailer-sweep/baseline.json`'s: a committed,
// per-item baseline that may only SHRINK. It is asserted as an EXACT set match, stricter than
// trailer-sweep's ceiling-per-bucket, because establishing it here for the first time means there
// is no excuse for it to start stale — a file that satisfies the property now and is still listed
// is exactly as wrong as a file that fails it and is not listed:
//   - a file failing the property that is not in the baseline is a NEW regression — convert it, or
//     add a baseline entry with a reason (a deliberate edit somebody has to justify);
//   - a file in the baseline that now satisfies the property is a STALE entry — its reason no
//     longer describes reality, and it must be deleted, not left as a monument to old work. A
//     baseline entry earns its place by being true today, not by having been true once.
describe('every backend/src spawn of a child process is routed through the env allowlist', () => {
  const BASELINE_PATH = join(SRC_ROOT, '..', '..', 'ops', 'child-env-allowlist', 'baseline.json')

  // node:child_process functions that actually start a process. Deliberately not `ChildProcess` /
  // `SpawnOptions` / etc. — importing a TYPE decides nothing about what env a spawn gets, and
  // `harness/runner/io.ts` imports exactly one of those (`import type { ChildProcess } from
  // 'node:child_process'`, to type a parameter of an already-running child) with no spawn call
  // anywhere in the file. It is correctly absent from both this check and the baseline.
  const SPAWN_FUNCTIONS = new Set([
    'spawn',
    'exec',
    'execFile',
    'fork',
    'spawnSync',
    'execSync',
    'execFileSync',
  ])
  const BUILDER_NAMES = new Set(['gitChildEnv', 'harnessChildEnv', 'allowlistedChildEnv'])

  // Every `import { a, type B, c as d } from '<module>'` (or `import type { ... }`, which is
  // type-only regardless of what is inside the braces) whose module specifier satisfies `fromModule`.
  function namedImports(
    source: string,
    fromModule: (specifier: string) => boolean,
  ): { name: string; typeOnly: boolean }[] {
    const out: { name: string; typeOnly: boolean }[] = []
    const re = /import\s+(type\s+)?\{([^}]*)\}\s+from\s+['"]([^'"]+)['"]/g
    let m: RegExpExecArray | null
    while ((m = re.exec(source))) {
      if (!fromModule(m[3])) continue
      const wholeImportTypeOnly = Boolean(m[1])
      for (const spec of m[2]
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)) {
        out.push({
          typeOnly: wholeImportTypeOnly || spec.startsWith('type '),
          name: spec
            .replace(/^type\s+/, '')
            .split(/\s+as\s+/)[0]
            .trim(),
        })
      }
    }
    return out
  }

  function spawnsAChildProcess(source: string): boolean {
    return namedImports(source, (m) => m === 'node:child_process').some(
      (i) => !i.typeOnly && SPAWN_FUNCTIONS.has(i.name),
    )
  }

  function importsAnAllowlistBuilder(source: string): boolean {
    return namedImports(source, (m) => m.endsWith('git-run')).some((i) => BUILDER_NAMES.has(i.name))
  }

  function unconvertedSpawnFiles(): string[] {
    const offenders: string[] = []
    for (const file of tsFilesUnder(SRC_ROOT)) {
      if (file === EXEMPT) continue
      const text = readFileSync(file, 'utf8')
      if (spawnsAChildProcess(text) && !importsAnAllowlistBuilder(text)) {
        offenders.push(toPosixPath(relative(SRC_ROOT, file)))
      }
    }
    return offenders.sort()
  }

  function baselineFiles(): Record<string, string> {
    const parsed = JSON.parse(readFileSync(BASELINE_PATH, 'utf8')) as {
      files: Record<string, string>
    }
    return parsed.files
  }

  it('the unconverted set exactly matches the committed baseline — no new gap, no stale entry', () => {
    const actual = new Set(unconvertedSpawnFiles())
    const baseline = baselineFiles()
    const baselined = new Set(Object.keys(baseline))

    const newRegressions = [...actual].filter((f) => !baselined.has(f))
    const staleEntries = [...baselined].filter((f) => !actual.has(f))

    expect({ newRegressions, staleEntries }).toEqual({ newRegressions: [], staleEntries: [] })
  })

  // Every baseline entry carries a real, non-empty reason — a bare `true` or an empty string would
  // let a file into the allowance without anyone having to write down why.
  it('every baseline entry has a real reason, not a placeholder', () => {
    const baseline = baselineFiles()
    for (const [file, reason] of Object.entries(baseline)) {
      expect(typeof reason).toBe('string')
      expect(reason.length).toBeGreaterThan(20)
      expect(file.endsWith('.ts')).toBe(true)
    }
  })

  // A regression test for the two detectors themselves, against throwaway fixtures — the same
  // reasoning as the spread-pattern test above: trust the logic, not just today's tree.
  it('the detectors match the exact shapes they exist to tell apart', () => {
    expect(spawnsAChildProcess("import { execFile } from 'node:child_process'")).toBe(true)
    expect(spawnsAChildProcess("import { execFile, spawn } from 'node:child_process'")).toBe(true)
    // Type-only — the whole import, or just the one specifier — decides nothing about a spawn.
    expect(spawnsAChildProcess("import type { ChildProcess } from 'node:child_process'")).toBe(
      false,
    )
    expect(
      spawnsAChildProcess(
        "import { type ChildProcess, type SpawnOptions } from 'node:child_process'",
      ),
    ).toBe(false)
    expect(spawnsAChildProcess("import { readFile } from 'node:fs/promises'")).toBe(false)

    expect(
      importsAnAllowlistBuilder("import { gitChildEnv } from '../../core/kb/write/git-run'"),
    ).toBe(true)
    expect(
      importsAnAllowlistBuilder("import { harnessChildEnv } from '../../core/kb/write/git-run'"),
    ).toBe(true)
    expect(importsAnAllowlistBuilder("import { readFile } from 'node:fs/promises'")).toBe(false)
  })
})

// The advisors' cancel (design 2026-10-27 §2 L2): an aborted call must not leave its git running.
describe('runBoundedGit with a signal', () => {
  it('kills the git child when the signal aborts mid-call', async () => {
    let child: ChildProcess | undefined
    // The real execFile, kept by the test so the child's own end can be read.
    const exec: GitExec = (file, args, options) => {
      const done = new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        child = execFile(
          file,
          args,
          { ...options, killSignal: options.killSignal as NodeJS.Signals, encoding: 'utf8' },
          (err, stdout, stderr) => (err ? reject(err) : resolve({ stdout, stderr })),
        )
      })
      return Object.assign(done, { child })
    }
    const ac = new AbortController()
    // `hash-object --stdin` waits for an EOF that never comes: a git that would run forever.
    const call = runBoundedGit(['hash-object', '--stdin'], {
      env: gitChildEnv(),
      timeoutMs: 30_000,
      exec,
      signal: ac.signal,
    })
    setTimeout(() => ac.abort(), 100)
    await expect(call).rejects.toMatchObject({ name: 'AbortError' })
    const proc = child as ChildProcess
    if (proc.exitCode === null && proc.signalCode === null)
      await new Promise((resolve) => proc.once('exit', resolve))
    expect(proc.signalCode).toBe('SIGKILL')
  })

  it('refuses to start once the signal has aborted', async () => {
    const exec = jest.fn<ReturnType<GitExec>, Parameters<GitExec>>()
    await expect(
      runBoundedGit(['status'], {
        env: gitChildEnv(),
        timeoutMs: 1_000,
        exec,
        signal: AbortSignal.abort(),
      }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    expect(exec).not.toHaveBeenCalled()
  })
})
