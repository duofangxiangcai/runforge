import { execFile } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { existsSync, lstatSync, realpathSync } from 'node:fs'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  buildAuthInvocation,
  DEFAULT_DOCS_GIT_TIMEOUTS,
  DocsCredentialError,
  DocsRepo,
  gitBudgetMs,
  resolveInside,
} from './docs-repo'
import { DEFAULT_GIT_USERNAME } from './docs.types'
import { describePosix } from '../testing/posix'
import { tempDir } from '../testing/temp-dir'
import { isolateProcessGitEnv } from '../testing/git-fixture'

// The fixtures below run git with their own identity; the host's git config must not reach them.
isolateProcessGitEnv()

const exec = promisify(execFile)

describe('resolveInside (design §11 — path traversal)', () => {
  const root = '/srv/docs/pk'

  it('resolves a plain relative path inside the root', () => {
    expect(resolveInside(root, 'projects/sampleapp/x.md')).toBe(
      resolve(root, 'projects/sampleapp/x.md'),
    )
  })

  it('refuses to escape via ..', () => {
    expect(() => resolveInside(root, '../../etc/passwd')).toThrow(/outside/)
  })

  it('refuses an absolute path', () => {
    expect(() => resolveInside(root, '/etc/passwd')).toThrow(/outside/)
  })

  it('refuses a sneaky path that normalizes out of the root', () => {
    expect(() => resolveInside(root, 'projects/../../../etc/passwd')).toThrow(/outside/)
  })

  it('refuses a sibling directory sharing the root prefix', () => {
    expect(() => resolveInside(root, '../pk-evil/x.md')).toThrow(/outside/)
  })

  it('allows .. that stays inside', () => {
    expect(resolveInside(root, 'projects/../index.md')).toBe(resolve(root, 'index.md'))
  })
})

// The six cases above are pure path arithmetic; they hold off `..` and absolute paths. But readFile
// **follows symlinks**, and on Linux git clone by default lays the symlinks in a repository out as
// real symlinks — so a link in the source repo pointing at /etc/passwd (or at this backend's own
// .env) is literally entirely inside the root, yet what it reads is something outside the root. The
// path comes from the model, and a model's output is untrusted input, so here the real path has to
// be resolved and checked a second time.
describePosix('resolveInside — symlinks are the hole path arithmetic cannot see', () => {
  let base: string
  let root: string
  let linkedRoot: string

  beforeAll(async () => {
    base = tempDir('docs-guard-')
    root = join(base, 'src')
    await mkdir(join(root, 'sub'), { recursive: true })
    await writeFile(join(root, 'inside.md'), 'inside')
    await writeFile(join(base, 'outside.md'), 'outside')
    await symlink(join(base, 'outside.md'), join(root, 'link-out'))
    await symlink(join(root, 'inside.md'), join(root, 'link-in'))
    await symlink('/etc/passwd', join(root, 'link-passwd'))
    linkedRoot = join(base, 'linked-root')
    await symlink(root, linkedRoot)
  })

  afterAll(async () => {})

  it('rejects a symlink inside the root that points outside it', () => {
    expect(() => resolveInside(root, 'link-out')).toThrow(/outside/)
  })

  it('rejects a symlink aimed at a system file', () => {
    expect(() => resolveInside(root, 'link-passwd')).toThrow(/outside/)
  })

  it('allows a symlink that points to another file inside the root', () => {
    expect(resolveInside(root, 'link-in')).toBe(join(realpathSync(root), 'link-in'))
  })

  it('does not turn a missing file into a containment error', () => {
    expect(() => resolveInside(root, 'nope.md')).not.toThrow()
    // The intermediate directory does not exist either — that is still "readFile will report ENOENT
    // in a moment", not traversal.
    expect(() => resolveInside(root, 'sub/deeper/nope.md')).not.toThrow()
  })

  it('resolves the root too, so a root reached through a symlink still reads', () => {
    // If only the target were resolved and not the root, this case would misjudge a legitimate read
    // as traversal.
    expect(resolveInside(linkedRoot, 'inside.md')).toBe(join(realpathSync(root), 'inside.md'))
  })

  it('still refuses .. from a symlinked root', () => {
    expect(() => resolveInside(linkedRoot, '../outside.md')).toThrow(/outside/)
  })
})

// `isAbsolute(relPath)` looks as if escapes() covered it — for any root that is not `/`, an absolute
// path inevitably jumps out of the root once normalized. But when the root is **exactly `/`**,
// escapes() cannot see it: relative('/', '/etc/passwd') is 'etc/passwd', which does not start with
// `..`. resolveInside is an exported pure function, and the way this clause fails is by **silently
// letting things through**. Measured: delete `isAbsolute(relPath) ||` and all of src/core/docs/
// stays green. This case makes it go red once deleted.
// (The rule from kb-ingestor.ts:367 — a clause that a mutation can delete for free must not ship.)
describe('resolveInside — the absolute-path clause is not dead code', () => {
  it('refuses an absolute path even at the one root where escapes() cannot see it', () => {
    // This assertion is **not** consistent with its own mutant: without the isAbsolute clause, the
    // line below would return '/etc/passwd' instead of throwing.
    expect(() => resolveInside('/', '/etc/passwd')).toThrow(/outside/)
  })

  it('and escapes() really is blind there — that is why the clause has to stay', () => {
    // The other way round, this proves the previous case is not vacuously true: under the same root
    // a **relative** path really does not escape, which is to say that with root='/' the answer
    // escapes() gives for '/etc/passwd' is "does not escape".
    // Compared through `resolve`, so the assertion also holds on a Windows checkout, where the
    // same call returns `C:\etc\passwd`.
    expect(resolveInside('/', 'etc/passwd')).toBe(resolve('/', 'etc/passwd'))
  })
})

// The hole as measured: `.git/config`, `./.git/config`, `a/../.git/config` and `.git` were all
// ALLOWED, and — this is the crucial one — `docs/gitlink/config` (gitlink being a symlink pointing
// at <root>/.git) was ALLOWED too. So the fix "check whether the literal relPath contains a .git
// segment" is **not enough**: any single symlink in the source repo can get around it. The check has
// to run on the result that comes out of realpath.
//
// What leaks is not the credential (the token goes neither into argv nor into .git/config); what
// leaks is the commit history, author email addresses, internal remote host names, and any key that
// was once committed, later deleted, but whose object is still reachable. `/api/mcp` does not
// authenticate.
// Split in two on purpose. Everything a plain checkout can observe stays in `describe`: skipping the
// whole group on Windows because two of its cases need `symlink()` took a dozen assertions of a
// security guard out of the run for a reason that has nothing to do with them.
describe('resolveInside — .git is not readable, literally', () => {
  let base: string
  let root: string

  beforeAll(async () => {
    base = tempDir('docs-gitdeny-')
    root = join(base, 'src')
    await mkdir(join(root, '.git', 'objects'), { recursive: true })
    await mkdir(join(root, 'docs'), { recursive: true })
    await writeFile(join(root, '.git', 'config'), '[core]\n')
    await writeFile(join(root, 'docs', 'a.md'), 'a')
    await writeFile(join(root, '.gitignore'), 'node_modules\n')
    await mkdir(join(root, '.github', 'workflows'), { recursive: true })
    await writeFile(join(root, '.github', 'workflows', 'ci.yml'), 'on: push\n')
  })

  afterAll(async () => {})

  it.each([
    ['the literal path', '.git/config'],
    ['a ./-prefixed path', './.git/config'],
    ['a path normalizing into it', 'docs/../.git/config'],
    ['the directory itself', '.git'],
    ['a nested object file', '.git/objects'],
  ])('refuses %s', (_l, p) => {
    expect(() => resolveInside(root, p)).toThrow(/git directory/)
  })

  // What is refused is an **entire path segment** equal to `.git`, not a prefix — otherwise this
  // guard would swallow real documents along the way.
  it.each([
    ['.gitignore'],
    ['.github/workflows/ci.yml'],
    ['docs/a.md'],
    ['docs/gitlink-notes.md'], // does not exist, which is fine: an ordinary ENOENT, not traversal
  ])('still allows %s', (p) => {
    expect(() => resolveInside(root, p)).not.toThrow()
  })

  it('says "git directory", not "outside source root" — the two point at different fixes', () => {
    // .git **is** inside the root, so calling it "outside" would send the operators off to check
    // DOCS_WORKDIR.
    expect(() => resolveInside(root, '.git/config')).toThrow(
      /reaches into the git directory of the source repo/,
    )
  })
})

// The two cases that really need the platform: a link whose path carries no `.git` segment at all is
// what proves the guard runs after realpath, and creating a file symlink needs a privilege Windows
// does not hand out by default.
describePosix('resolveInside — .git is not readable through a symlink either', () => {
  let base: string
  let root: string

  beforeAll(async () => {
    base = tempDir('docs-gitdeny-link-')
    root = join(base, 'src')
    await mkdir(join(root, '.git', 'objects'), { recursive: true })
    await mkdir(join(root, 'docs'), { recursive: true })
    await writeFile(join(root, '.git', 'config'), '[core]\n')
    // The case that gets past a literal check: no `.git` segment anywhere in the path.
    await symlink(join(root, '.git'), join(root, 'docs', 'gitlink'))
    // The same case written relatively, since a link in a source repository is more likely relative.
    await symlink('../.git', join(root, 'docs', 'relgitlink'))
  })

  afterAll(async () => {})

  it.each([
    ['an absolute-symlinked path with no .git segment in it', 'docs/gitlink/config'],
    ['a relative-symlinked path with no .git segment in it', 'docs/relgitlink/config'],
    ['HEAD through the symlink', 'docs/gitlink/HEAD'],
  ])('refuses %s', (_l, p) => {
    expect(() => resolveInside(root, p)).toThrow(/git directory/)
  })
})

const cfg = {
  id: 'standards',
  label: 'L',
  remote: 'https://docs.example.com/workbench-demo/x.git',
  indexPath: 'index.md',
  kind: 'markdown-index' as const,
}

const TOKEN = 'tok-secret'

// argv is readable machine-wide (`ps`, `/proc/<pid>/cmdline`). So the assertion "the token is not in
// argv" has to rule out the **encoded** forms along with it: the previous version put the credential
// into `-c http.extraHeader=Authorization: Basic <b64>`, and `not.toContain('tok-secret@')` was
// green against base64 — the weak assertion let through exactly the form the real leak took.
const TOKEN_SHAPES = [
  TOKEN,
  Buffer.from(TOKEN).toString('base64'),
  Buffer.from(`x-token-auth:${TOKEN}`).toString('base64'),
]

interface RunOpts {
  env?: NodeJS.ProcessEnv
  timeout?: number
  killSignal?: string
}

interface GitCall {
  argv: string[]
  env: NodeJS.ProcessEnv
  opts: RunOpts
}

// Every spy test uses its own temporary root. Using a fixed `/srv/docs` is not reproducible:
// `isRepo()` now asks the file system, so the test of the clone branch quietly depends on
// "/srv/docs/standards/.git does not exist on this machine"; on a machine where it does exist,
// ensure() returns early and the set-url assertion goes red for reasons unrelated to the code.
let spyRoot: string

beforeAll(async () => {
  spyRoot = tempDir('docs-spy-')
})

afterAll(async () => {})

function spyRepo(credential?: string, timeouts?: typeof DEFAULT_DOCS_GIT_TIMEOUTS) {
  const calls: GitCall[] = []
  const run = async (_bin: string, argv: string[], opts?: RunOpts) => {
    calls.push({ argv, env: opts?.env ?? {}, opts: opts ?? {} })
    return { stdout: 'abc123\n', stderr: '' }
  }
  return {
    repo: new DocsRepo(spyRoot, cfg, credential, run as never, timeouts),
    calls,
  }
}

// The env of a single git call that has anything to do with the credential (excluding the inherited
// process.env noise).
function tokenBearingEnv(call: GitCall): string[] {
  return Object.entries(call.env)
    .filter(([, v]) => typeof v === 'string' && TOKEN_SHAPES.some((s) => v.includes(s)))
    .map(([k]) => k)
}

describe('DocsRepo credential custody', () => {
  it('never puts the token in argv in any encoding — not plain, not base64', async () => {
    const { repo, calls } = spyRepo(TOKEN)
    await repo.ensure()
    await repo.pull()
    await repo.sha()
    expect(calls.length).toBeGreaterThan(0)
    const argv = calls.flatMap((c) => c.argv).join(' ')
    for (const shape of TOKEN_SHAPES) {
      expect(argv).not.toContain(shape)
    }
    expect(argv).not.toContain('http.extraHeader') // the old form must not come back
  })

  it('carries the token in the env of the network calls, named only as a variable in argv', async () => {
    const { repo, calls } = spyRepo(TOKEN)
    await repo.pull()
    const fetchCall = calls.find((c) => c.argv.includes('fetch'))
    expect(fetchCall).toBeDefined()
    // argv mentions only the variable name, not the value.
    expect(fetchCall!.argv.join(' ')).toContain('$DOCS_TOKEN')
    // The value is only in the env belonging to this one call.
    expect(tokenBearingEnv(fetchCall!)).toEqual(['DOCS_TOKEN'])
  })

  it('clears the inherited helper list first, so a stale host helper cannot answer instead', async () => {
    const { repo, calls } = spyRepo(TOKEN)
    await repo.pull()
    const argv = calls.find((c) => c.argv.includes('fetch'))!.argv
    const helpers = argv.filter((a) => /^credential\..*helper=/.test(a))
    // git merges the helper list along system → global → repo → worktree → command line `-c`, and
    // the command line is added **last**. Any helper configured on the host (even just a leftover
    // `store`) gets asked first, and once it answers with a username+password, ours never gets its
    // turn. An empty value clears the accumulated list.
    expect(helpers[0]).toBe('credential.helper=')
    expect(helpers).toHaveLength(2)
  })

  // Review fix R6-O: the helper answers only for the source's own origin. Unscoped, it answered
  // for any host git asked about, a redirect target included (measured, see the real-git case).
  it('scopes its own helper to the origin of the source remote', async () => {
    const { repo, calls } = spyRepo(TOKEN)
    await repo.pull()
    const argv = calls.find((c) => c.argv.includes('fetch'))!.argv
    const ours = argv.filter((a) => /^credential\..*helper=./.test(a))
    expect(ours).toHaveLength(1)
    expect(ours[0]).toMatch(/^credential\.https:\/\/docs\.example\.com\.helper=!/)
  })

  it('disables the terminal prompt, so a helper that cannot answer fails instead of hanging', async () => {
    const { repo, calls } = spyRepo(TOKEN)
    await repo.pull()
    for (const call of calls) {
      expect(call.env.GIT_TERMINAL_PROMPT).toBe('0')
    }
  })

  it('does not hand the token to the local-only calls that have no use for it', async () => {
    const { repo, calls } = spyRepo(TOKEN)
    await repo.pull()
    const reset = calls.find((c) => c.argv.includes('reset'))
    expect(reset).toBeDefined()
    expect(tokenBearingEnv(reset!)).toEqual([])
    expect(reset!.argv.join(' ')).not.toMatch(/credential\./)
  })

  it('passes no auth args and no token env at all when there is no credential', async () => {
    const { repo, calls } = spyRepo(undefined)
    await repo.pull()
    expect(calls.flatMap((c) => c.argv).join(' ')).not.toMatch(/credential\./)
    for (const call of calls) {
      expect(call.env.DOCS_TOKEN).toBeUndefined()
      expect(call.env.GIT_TERMINAL_PROMPT).toBe('0') // without a credential it must not hang either
    }
  })

  it('resets origin to the clean URL after clone, so no token lands in .git/config', async () => {
    const { repo, calls } = spyRepo(TOKEN)
    await repo.ensure()
    expect(calls.some((c) => c.argv.includes('set-url') && c.argv.includes(cfg.remote))).toBe(true)
  })

  it('does not leak the credential into the thrown error', async () => {
    const boom = async () => {
      throw new Error(`fatal: https://x-token-auth:${TOKEN}@host/x.git not found`)
    }
    const repo = new DocsRepo(spyRoot, cfg, TOKEN, boom as never)
    await expect(repo.pull()).rejects.toThrow('could not pull docs source "standards"')
    await expect(repo.pull()).rejects.not.toThrow(/tok-secret/)
  })

  it('honours a per-source username, defaulting when none is configured', async () => {
    // Putting the assertion inside the runner does not work: what it throws gets squashed by
    // pull()'s catch into "could not pull", so the reason for the failure becomes invisible. Collect
    // the calls, assert outside.
    const seen: GitCall[] = []
    const withUser = new DocsRepo(spyRoot, { ...cfg, username: 'oauth2' }, TOKEN, (async (
      _b: string,
      argv: string[],
      o?: RunOpts,
    ) => {
      seen.push({ argv, env: o?.env ?? {}, opts: o ?? {} })
      return { stdout: '', stderr: '' }
    }) as never)
    await withUser.pull()
    expect(seen.find((c) => c.argv.includes('fetch'))!.env.DOCS_USERNAME).toBe('oauth2')

    const { repo, calls } = spyRepo(TOKEN)
    await repo.pull()
    const fetchCall = calls.find((c) => c.argv.includes('fetch'))!
    expect(fetchCall.env.DOCS_USERNAME).toBe(DEFAULT_GIT_USERNAME)
    // The username likewise travels only via env: what appears in argv is just the variable name.
    expect(fetchCall.argv.join(' ')).toContain('$DOCS_USERNAME')
    expect(fetchCall.argv.join(' ')).not.toContain(DEFAULT_GIT_USERNAME)
  })

  // "The plaintext is not cached" is the **central security argument** of the whole lazy-resolution
  // design: the plaintext exists only for the window of one execFile, not for as long as the process
  // lives. Before this test existed it was just a comment — memoize the result into a field inside
  // authInvocation() and the whole suite stays green all the same.
  it('resolves the plaintext afresh for every network call, never memoizing it', async () => {
    const resolver = jest.fn(() => TOKEN)
    const run = async () => ({ stdout: '', stderr: '' })
    const repo = new DocsRepo(spyRoot, cfg, resolver, run as never)
    await repo.pull()
    await repo.pull()
    expect(resolver).toHaveBeenCalledTimes(2)
  })

  it('refuses a username that could break out of the helper snippet', () => {
    expect(() => buildAuthInvocation(TOKEN, 'a"; cat /etc/passwd; #')).toThrow(/username/)
    // The type has to be right too: this function is called by runGit via authInvocation, and that
    // is **inside** the try of ensure()/pull() — a plain Error would be squashed into `could not
    // clone docs source "<id>"`, turning "the username in the configuration is invalid" into "could
    // not fetch it", pointing at the network instead of at .env.
    expect(() => buildAuthInvocation(TOKEN, 'a"; cat /etc/passwd; #')).toThrow(DocsCredentialError)
  })

  // The previous case tested that pure function itself. This one tests the **call site** — if the
  // type is fixed but nobody verifies it once through ensure()'s catch, then "it is not squashed into
  // the generic message" is still only an inference. It gets here via cfg.username: parseDocsSources
  // stops this shape earlier, but DocsRepo can be constructed directly (in tests, and at any call
  // site that bypasses the configuration), and that is exactly the reason the check inside
  // buildAuthInvocation claims to exist.
  it('lets a bad configured username out of ensure()/pull() as DocsCredentialError, not as "could not clone"', async () => {
    const run = async (): Promise<{ stdout: string; stderr: string }> => ({
      stdout: '',
      stderr: '',
    })
    const bad = { ...cfg, username: 'a"; cat /etc/passwd; #' }
    const repo = new DocsRepo(spyRoot, bad, TOKEN, run as never)
    await expect(repo.ensure()).rejects.toThrow(DocsCredentialError)
    await expect(repo.ensure()).rejects.not.toThrow(/could not clone/)
    await expect(repo.pull()).rejects.toThrow(DocsCredentialError)
    await expect(repo.pull()).rejects.not.toThrow(/could not pull/)
    // And it does not echo the credential back.
    await expect(repo.ensure()).rejects.not.toThrow(new RegExp(TOKEN))
  })
})

// GIT_TERMINAL_PROMPT=0 turns a "prompt" into a failure, but it does nothing about a **network**
// hang — when the TCP connection to bitbucket.example.com is black-holed, git keeps waiting. pull() is
// precisely the entry point of the periodic refresh, so one unreachable source stalls the refresh
// indefinitely.
describe('DocsRepo bounds every git invocation', () => {
  it('gives the network calls the network budget and the local calls the local one', async () => {
    const { repo, calls } = spyRepo(TOKEN)
    await repo.pull()
    const fetchCall = calls.find((c) => c.argv.includes('fetch'))!
    const resetCall = calls.find((c) => c.argv.includes('reset'))!
    expect(fetchCall.opts.timeout).toBe(DEFAULT_DOCS_GIT_TIMEOUTS.networkMs)
    expect(resetCall.opts.timeout).toBe(DEFAULT_DOCS_GIT_TIMEOUTS.localMs)
    expect(DEFAULT_DOCS_GIT_TIMEOUTS.localMs).toBeLessThan(DEFAULT_DOCS_GIT_TIMEOUTS.networkMs)
  })

  it('asks for SIGKILL, because a stuck git is not going to honour anything politer', async () => {
    const { repo, calls } = spyRepo(TOKEN)
    await repo.pull()
    for (const call of calls) {
      expect(call.opts.killSignal).toBe('SIGKILL')
    }
  })

  it('bounds the clone and the sha too, not just pull', async () => {
    const { repo, calls } = spyRepo(TOKEN)
    await repo.ensure()
    await repo.sha()
    expect(calls.length).toBeGreaterThan(0)
    for (const call of calls) {
      expect(typeof call.opts.timeout).toBe('number')
      expect(call.opts.timeout).toBeGreaterThan(0)
    }
    expect(calls.find((c) => c.argv.includes('clone'))!.opts.timeout).toBe(
      DEFAULT_DOCS_GIT_TIMEOUTS.networkMs,
    )
  })

  it('takes injected budgets rather than magic numbers', async () => {
    const { repo, calls } = spyRepo(TOKEN, { networkMs: 1234, localMs: 567, killGraceMs: 89 })
    await repo.pull()
    expect(calls.find((c) => c.argv.includes('fetch'))!.opts.timeout).toBe(1234)
    expect(calls.find((c) => c.argv.includes('reset'))!.opts.timeout).toBe(567)
  })

  // The budget used to hang off the **same boolean** as the credential:
  // `withCredential ? networkMs : localMs`. For the three call forms that exist today (clone/fetch go
  // out to the network and authenticate, reset/rev-parse do neither) both spellings give exactly the
  // same answer, so the cases above cannot tell them apart — only a fourth form can: **goes out to
  // the network but does not authenticate** (ls-remote against a public repo, an anonymous mirror).
  // It has no call site yet, so the only way to keep an eye on it is to pull the budget logic out and
  // unit-test it; otherwise this mutation is free, and what it looks like in production is "a network
  // call cut off after 15 seconds", which looks like a fault rather than a configuration error.
  it.each([
    ['network + credential (clone / fetch today)', { network: true, credential: true }, 1234],
    [
      'network without credential (a public repo tomorrow)',
      { network: true, credential: false },
      1234,
    ],
    ['local (reset / rev-parse)', { network: false, credential: false }, 567],
    [
      'local but credentialed, which would be a bug elsewhere',
      { network: false, credential: true },
      567,
    ],
  ])('keys the budget on network, not on credential: %s', (_l, call, expected) => {
    expect(gitBudgetMs(call, { networkMs: 1234, localMs: 567, killGraceMs: 89 })).toBe(expected)
  })

  // execFile's timeout only reaches the **child** process. `git clone` starts git-remote-https as a
  // grandchild, and a grandchild that has inherited the pipes can keep the promise alive longer than
  // that timeout (the lesson of Task 12 over in the harness). So besides the child-level
  // timeout/killSignal there has to be a master switch on the outside — otherwise this would hang
  // here forever.
  it('rejects instead of hanging when the git process never returns at all', async () => {
    const never = () => new Promise<{ stdout: string; stderr: string }>(() => {})
    const repo = new DocsRepo(spyRoot, cfg, TOKEN, never as never, {
      networkMs: 20,
      localMs: 20,
      killGraceMs: 20,
    })
    await expect(repo.pull()).rejects.toThrow(/timed out/)
  }, 10_000)

  it('names the source and says it timed out, so a stalled refresh is diagnosable', async () => {
    const never = () => new Promise<{ stdout: string; stderr: string }>(() => {})
    const repo = new DocsRepo(spyRoot, cfg, TOKEN, never as never, {
      networkMs: 20,
      localMs: 20,
      killGraceMs: 20,
    })
    // A timeout should not be squashed into that generic "could not pull" — it carries no credential,
    // and "it is stuck" and "it failed" are completely different diagnoses for a periodic refresh.
    await expect(repo.pull()).rejects.toThrow(/docs source "standards"/)
    await expect(repo.pull()).rejects.not.toThrow(/tok-secret/)
  }, 10_000)
})

// Every case above replaced git with a stand-in, so not a single line of the **default** runner (the
// real execFile) has been run — and that is exactly the place most likely to break silently:
// `private readonly run = run` throws a ReferenceError at construction time because of the
// self-reference in the parameter scope, and four green stand-in tests would still not find it. This
// group uses a local repo as the remote (no network, no credential needed) to get the default path
// running.
describe('DocsRepo against real git (offline, local remote)', () => {
  let base: string
  let origin: string
  let root: string

  beforeAll(async () => {
    base = tempDir('docs-repo-')
    origin = join(base, 'origin')
    root = join(base, 'root')
    await exec('git', ['init', '-q', '-b', 'main', origin])
    await writeFile(join(origin, 'index.md'), '- [Coding style](coding-style/index.md) — start\n')
    await exec('git', ['-C', origin, 'add', '.'])
    await exec('git', [
      '-C',
      origin,
      '-c',
      'user.email=t@test',
      '-c',
      'user.name=t',
      'commit',
      '-q',
      '-m',
      'seed',
    ])
  }, 30_000)

  // Leaving a clone tree behind in /tmp on every run is not acceptable.
  afterAll(async () => {})

  const local = () => ({ ...cfg, remote: origin })

  it('clones with the default runner, then reads the index and a sha', async () => {
    const repo = new DocsRepo(root, local())
    await repo.ensure()
    expect(await repo.readFile('index.md')).toContain('Coding style')
    expect(await repo.sha()).toMatch(/^[0-9a-f]{40}$/)
  }, 30_000)

  it('leaves a clean origin URL on disk — nothing credential-shaped in .git/config', async () => {
    const repo = new DocsRepo(root, local(), 'tok-secret')
    await repo.ensure() // already cloned: this call should return unchanged
    const { stdout } = await exec('git', [
      '-C',
      join(root, cfg.id),
      'config',
      '--get',
      'remote.origin.url',
    ])
    expect(stdout.trim()).toBe(origin)
    expect(stdout).not.toContain('tok-secret')
  }, 30_000)

  it('pulls a later commit from the remote', async () => {
    const repo = new DocsRepo(root, local())
    await repo.ensure()
    const before = await repo.sha()
    await writeFile(join(origin, 'index.md'), '- [Git convention](git-convention.md) — trailer\n')
    await exec('git', [
      '-C',
      origin,
      '-c',
      'user.email=t@test',
      '-c',
      'user.name=t',
      'commit',
      '-aqm',
      'second',
    ])
    await repo.pull()
    expect(await repo.sha()).not.toBe(before)
    expect(await repo.readFile('index.md')).toContain('Git convention')
  }, 30_000)

  it('fails loudly on an unreachable remote, naming only the source id', async () => {
    const repo = new DocsRepo(root, { ...cfg, id: 'missing', remote: join(origin, 'nope') })
    await expect(repo.ensure()).rejects.toThrow('could not clone docs source "missing"')
  }, 30_000)

  it('refuses to read outside the working copy', async () => {
    const repo = new DocsRepo(root, local())
    await repo.ensure()
    await expect(repo.readFile('../../etc/passwd')).rejects.toThrow(/outside/)
  }, 30_000)

  // End to end: the group above used a hand-built temporary directory, this case uses a working copy
  // that was **really cloned** — that is, the tree `docs.read({source, path})` faces in production.
  // Without this case, the guard might hold only for the directory shape the tests build themselves.
  it('refuses docs.read reaching into the .git of a real clone', async () => {
    const repo = new DocsRepo(root, local())
    await repo.ensure()
    // First confirm the file really is there (otherwise this test might just be testing ENOENT).
    expect(existsSync(join(root, cfg.id, '.git', 'config'))).toBe(true)
    await expect(repo.readFile('.git/config')).rejects.toThrow(/git directory/)
    await expect(repo.readFile('.git/HEAD')).rejects.toThrow(/git directory/)
    // Normal documents still read fine.
    expect(await repo.readFile('index.md')).toContain('[')
  }, 30_000)

  // The end-to-end version of the attack path: commit a symlink in the source repo. **This group uses
  // its own origin** and does not commit into the shared fixture above halfway through — inserting a
  // link into the shared fixture would affect every test after it downstream (every copy cloned from
  // it would carry the link along), and coupling tests through the order in which they are written is
  // the hardest kind of fragility to see. The target is not /etc/passwd either: that would assume
  // /etc/passwd is an ordinary file on the host, which would give a false red on another host.
  describePosix('a symlink committed in the source repo never becomes a symlink on disk', () => {
    let symBase: string
    let symOrigin: string
    let symRoot: string
    let secretOutside: string

    beforeAll(async () => {
      symBase = tempDir('docs-symlink-')
      symOrigin = join(symBase, 'origin')
      symRoot = join(symBase, 'root')
      secretOutside = join(symBase, 'outside-secret.txt')
      await writeFile(secretOutside, 'THE-SECRET-OUTSIDE-THE-REPO')
      await exec('git', ['init', '-q', '-b', 'main', symOrigin])
      await writeFile(join(symOrigin, 'index.md'), '- [X](x.md) — x\n')
      // One link pointing outside the root, one link pointing at its own .git. The latter is the
      // bypass measured in fix 2: there is not a single `.git` segment in its literal path.
      await symlink(secretOutside, join(symOrigin, 'leak.md'))
      await mkdir(join(symOrigin, 'docs'), { recursive: true })
      await symlink('../.git', join(symOrigin, 'docs', 'gitlink'))
      await exec('git', ['-C', symOrigin, 'add', '.'])
      await exec('git', [
        '-C',
        symOrigin,
        '-c',
        'user.email=t@test',
        '-c',
        'user.name=t',
        'commit',
        '-qm',
        'two symlinks: one out of the repo, one at .git',
      ])
      // What is really stored in the source repo is a **link** (otherwise the cases below prove
      // nothing).
      expect(realpathSync(join(symOrigin, 'leak.md'))).toBe(realpathSync(secretOutside))
    }, 30_000)

    afterAll(async () => {})

    it('materialises the link as a plain file holding the link text, following nothing', async () => {
      const repo = new DocsRepo(symRoot, { ...cfg, id: 'symlinked', remote: symOrigin })
      await repo.ensure()
      const onDisk = join(symRoot, 'symlinked', 'leak.md')
      expect(lstatSync(onDisk).isSymbolicLink()).toBe(false)
      // The content is the link's **target string**, not the content of that file — reading it does
      // not reach outside the root.
      expect(await repo.readFile('leak.md')).toBe(secretOutside)
      expect(await repo.readFile('leak.md')).not.toContain('THE-SECRET-OUTSIDE-THE-REPO')
    }, 30_000)

    it('keeps core.symlinks=false in the clone, so a later pull cannot lay one down either', async () => {
      const repo = new DocsRepo(symRoot, { ...cfg, id: 'later-pull', remote: symOrigin })
      await repo.ensure()
      // An assertion about placement: written as `git -c core.symlinks=false clone`, the config would
      // not land in the new repository and this line would go red — while the symptom would only
      // show up on the next pull.
      const { stdout } = await exec('git', [
        '-C',
        join(symRoot, 'later-pull'),
        'config',
        '--get',
        'core.symlinks',
      ])
      expect(stdout.trim()).toBe('false')

      await writeFile(join(symOrigin, 'index.md'), '- [Y](y.md) — y\n')
      await exec('git', [
        '-C',
        symOrigin,
        '-c',
        'user.email=t@test',
        '-c',
        'user.name=t',
        'commit',
        '-aqm',
        'second',
      ])
      await repo.pull() // fetch + reset --hard, that is, checkout running once more
      expect(lstatSync(join(symRoot, 'later-pull', 'leak.md')).isSymbolicLink()).toBe(false)
      expect(await repo.readFile('index.md')).toContain('[Y]')
    }, 30_000)

    // Even if the link on some copy **really** did get laid down (which is the case for the working
    // copies that were already on disk before this change, whose .git/config has no
    // core.symlinks=false), the three checks in resolveInside block it just as before. So this case
    // does not go through clone but builds that state directly in a real temporary directory.
    it('still refuses a real symlink pointing out of the root, for a copy cloned before this change', async () => {
      const legacyRoot = join(symBase, 'legacy')
      await mkdir(legacyRoot, { recursive: true })
      await symlink(secretOutside, join(legacyRoot, 'leak.md'))
      const repo = new DocsRepo(symBase, { ...cfg, id: 'legacy', remote: symOrigin })
      await expect(repo.readFile('leak.md')).rejects.toThrow(/outside/)
    }, 30_000)
  })

  // Review fix R6-O: a credential is presented only to an http(s) remote, scoped to its origin. A
  // local path or an ssh remote never asks a credential helper, so a credential configured for one is
  // a configuration mistake, and refusing it says so instead of carrying an unscoped helper along.
  it('refuses to present a credential to a remote that is not http(s)', async () => {
    const repo = new DocsRepo(root, { ...cfg, id: 'withcred', remote: origin }, TOKEN)
    await expect(repo.ensure()).rejects.toThrow(DocsCredentialError)
    await expect(repo.ensure()).rejects.toThrow(/http\(s\)/)
    await expect(repo.ensure()).rejects.not.toThrow(new RegExp(TOKEN))
    expect(existsSync(join(root, 'withcred'))).toBe(false)
  }, 30_000)

  // This one proves that the helper **really is called, really reads the value out of env, and
  // really answers with the credential**: `git credential fill` goes down exactly the helper path
  // that clone/fetch authentication goes down, and it needs no network. It also proves that real git
  // accepts the scoped `-c` key: a badly written key or helper string makes git error out on the spot.
  // This is the one statement in this module that most deserves to be held by real git rather than
  // by a stand-in.
  const credentialFill = (host: string, args: string[], env: NodeJS.ProcessEnv) =>
    exec(
      'bash',
      [
        '-c',
        `printf 'protocol=https\\nhost=${host}\\n\\n' | git "$@" credential fill`,
        'bash',
        ...args,
      ],
      { env: { ...process.env, ...env, GIT_TERMINAL_PROMPT: '0' } },
    )

  it('answers with the token through real git credential machinery, from env only', async () => {
    const { args, env } = buildAuthInvocation(TOKEN, undefined, 'https://bitbucket.example.com')
    const { stdout } = await credentialFill('bitbucket.example.com', args, env)
    expect(stdout).toContain('username=x-token-auth')
    expect(stdout).toContain(`password=${TOKEN}`)
  }, 30_000)

  // The other half of the scope: asked about any other host, the helper is not consulted at all, and
  // with the prompt disabled git fails instead of answering.
  it('does not answer for any host but the scoped origin', async () => {
    const { args, env } = buildAuthInvocation(TOKEN, undefined, 'https://bitbucket.example.com')
    const asked = credentialFill('evil.example', args, env)
    await expect(asked).rejects.toThrow(/terminal prompts disabled|could not read/i)
    await asked.catch((e: { stdout?: string; stderr?: string }) => {
      expect(`${e.stdout ?? ''}${e.stderr ?? ''}`).not.toContain(TOKEN)
    })
  }, 30_000)

  // The same string of args, but without DOCS_TOKEN in env. This is the **inverse** proof of "the
  // value is only in env": if any copy of the token were hidden in argv, it would be answered here.
  // What comes back is an empty password — which means argv really does not contain it.
  //
  // While we are at it, this pins down a real behaviour (I had guessed wrong, and this test corrected
  // me): when the variable is absent, the helper answers `password=` (empty) rather than "refusing to
  // answer". git then goes and authenticates with an empty password and fails, instead of falling
  // back to the prompt. That has no effect on us — args and env come out of the same
  // buildAuthInvocation and cannot arrive as only one half, and an empty-string credential generates
  // no helper there in the first place — but it is worth writing down, so the next person does not
  // assume it refuses gracefully.
  it('proves the token lives only in env — with the variable absent, the password comes back empty', async () => {
    const { args, env } = buildAuthInvocation(TOKEN, undefined, 'https://bitbucket.example.com')
    // Blank out only the one token variable, still supply the username: what is being tested is
    // "the value comes from env", nothing else.
    const { stdout } = await credentialFill('bitbucket.example.com', args, {
      ...env,
      DOCS_TOKEN: '',
    })
    expect(stdout).toContain('password=\n')
    expect(stdout).not.toContain(TOKEN)
  }, 30_000)

  it('generates no helper at all for an empty credential', () => {
    expect(buildAuthInvocation('')).toEqual({ args: [], env: {} })
    expect(buildAuthInvocation(undefined)).toEqual({ args: [], env: {} })
  })

  it('refuses a credential without an origin to scope it to, or with one that is not an origin', () => {
    expect(() => buildAuthInvocation(TOKEN)).toThrow(DocsCredentialError)
    for (const bad of ['bitbucket.example.com', 'https://h/x.git', 'https://h=x', 'ssh://h']) {
      expect(() => buildAuthInvocation(TOKEN, undefined, bad)).toThrow(DocsCredentialError)
    }
  })
})

// Measured on 2026-10-08 with git 2.45: an origin that answers its first request with a redirect to
// ANOTHER host made git ask the credential helper for that other host, and the unscoped helper handed
// it the token (`Authorization: Basic oauth2:<token>` arrived at the redirect target). With the helper
// scoped to the source's origin the redirect target receives nothing and the clone fails. git's own
// `http.followRedirects` default (`initial`) is left as it is: a same-host redirect (a renamed
// project) keeps working, and the scope is what keeps the token on its host.
describe('DocsRepo against real git: a redirect to another host', () => {
  let originServer: Server
  let targetServer: Server
  const authSeenByTarget: (string | undefined)[] = []
  let base: string

  beforeAll(async () => {
    base = tempDir('docs-redirect-')
    targetServer = createServer((req, res) => {
      authSeenByTarget.push(req.headers.authorization)
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="target"' })
      res.end()
    })
    await new Promise<void>((done) => targetServer.listen(0, 'localhost', done))
    const targetPort = (targetServer.address() as AddressInfo).port
    originServer = createServer((req, res) => {
      res.writeHead(302, { Location: `http://localhost:${targetPort}${req.url ?? '/'}` })
      res.end()
    })
    await new Promise<void>((done) => originServer.listen(0, '127.0.0.1', done))
  })

  afterAll(async () => {
    await new Promise((done) => originServer.close(done))
    await new Promise((done) => targetServer.close(done))
  })

  it('never presents the credential to the redirect target', async () => {
    const port = (originServer.address() as AddressInfo).port
    const remote = `http://127.0.0.1:${port}/group/pk.git`
    const repo = new DocsRepo(base, { ...cfg, id: 'redirected', remote, username: 'oauth2' }, TOKEN)

    await expect(repo.ensure()).rejects.toThrow('could not clone docs source "redirected"')
    // The redirect was followed (so the case is real), and nothing credential-shaped arrived there.
    expect(authSeenByTarget.length).toBeGreaterThan(0)
    expect(authSeenByTarget.filter((auth) => auth !== undefined)).toEqual([])
  }, 30_000)
})
