import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseUnifiedDiff } from './diff'
// The runner seam lives in `git-run.ts`, shared with the writer, and so does everything this spec
// used to be able to reach through this module: `git-run.spec.ts` owns the assertions about it. The
// shipping runner is imported as well, for the one case that has to break a single git call and
// leave every other one real (the rollback of a re-apply that applies nothing).
import { NO_REPO_PROGRAM_ARGS, runGitProcess, subcommandOf, type GitRun } from './git-run'
import { GitWorkspacePort } from './git-workspace'
import { parseGitWorkspaceConfig, type GitWorkspaceConfig } from './git-workspace-config'
import {
  DraftBaseUnreachableError,
  UnsafeWorkspaceNameError,
  WorkspaceDirectoryMissingError,
  WorkspaceConflictError,
} from './git-workspace.errors'
import { UnavailableWorkspacePort, WorkspaceUnavailable } from './workspace.port'
import type { WriteWorkspace } from './write-shapes'
import { tempDir } from '../../testing/temp-dir'
import { isolateProcessGitEnv } from '../../testing/git-fixture'

// The fixtures below run git with their own identity; the host's git config must not reach them.
isolateProcessGitEnv()

// Real git in a real temp directory, cloned over a `file://` URL: hermetic, no network, and it is
// the only way the assertions below can mean anything. What this unit is judged on is what git
// LEAVES ON DISK after a clone (plan 5.1 point 1: no push credential in reach of the agent), and a
// mocked runner would assert the author's beliefs about git rather than git. The injected `GitRun`
// is used for exactly one thing, the argv-versus-environment question, where watching both at once
// is the only way to see the property.
//
// Same reason as `harness/workspace/local-worktree.workspace.spec.ts:11-13` for the raised budget:
// every test in here spawns several git processes, which is IO and slows down with the load around
// it, and Windows pays a process-start cost per call.
jest.setTimeout(30_000)

// The committer identity and the line-ending setting are pinned PER COMMAND rather than written
// into the fixture repository or taken from the machine: a spec that reads `~/.gitconfig` passes or
// fails for a reason that is not in this file. `core.autocrlf=false` is part of that, because a
// developer machine with the Windows default would commit CRLF blobs and change every patch below.
const GIT_IDENTITY = [
  '-c',
  'user.name=Write Gate Spec',
  '-c',
  'user.email=write-gate@example.invalid',
  '-c',
  'core.autocrlf=false',
]

function git(args: string[], cwd: string): string {
  return execFileSync('git', [...GIT_IDENTITY, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  })
}

// Runs git expecting it to FAIL, and returns everything it said. A test that asserts "the push does
// not reach the server" has to see the failure text, because "it failed" and "it failed for the
// reason this unit arranged" are different claims.
function gitFails(args: string[], cwd: string): string {
  try {
    git(args, cwd)
  } catch (err) {
    const failure = err as { message?: string; stdout?: string; stderr?: string }
    return `${failure.message ?? ''}\n${failure.stdout ?? ''}\n${failure.stderr ?? ''}`
  }
  throw new Error(`expected "git ${args.join(' ')}" to fail, and it succeeded`)
}

// Every regular file under a directory, `.git` included. The credential assertions sweep the whole
// tree rather than the two files a reader would think of: a token that ends up in a file nobody
// listed is exactly the leak that a targeted assertion cannot see.
function filesUnder(dir: string): string[] {
  const found: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      found.push(...filesUnder(full))
    } else if (entry.isFile()) {
      found.push(full)
    }
  }
  return found
}

const WIKI = 'general-wiki'
const CHAIN = 'chain-7f3a'
// A read credential is configured in most of these tests ON PURPOSE. The property under test is not
// "a workspace without a token holds no token", which is trivially true, but that a workspace built
// WITH one holds none of it afterwards.
const TOKEN = 'read-only-token'

// OUTSIDE the `git workspace` block below, and that placement is the point: the parse is a pure
// function over a `get(key)` lookup, so it needs no repository, no clone and no temp directory.
// Nested under that block it inherited its `beforeEach`, and every one of these cases paid an init,
// two file writes and a seed commit before asserting on a plain object. The suite is IO bound and
// Windows pays a process start per git call, so the seeding was the whole cost of these cases.
// Anything added here that needs a real wiki belongs below, not in this block.
describe('parseGitWorkspaceConfig', () => {
  const get =
    (env: Record<string, string | undefined>) =>
    (key: string): string | undefined =>
      env[key]

  it('reads the four keys and defaults the branch to main', () => {
    expect(
      parseGitWorkspaceConfig(
        get({
          KB_WIKI_BASE_URL: 'https://gitlab.example.com',
          KB_WRITE_WORKSPACE_ROOT: '/srv/kb-write',
          KB_WIKI_READ_TOKEN: TOKEN,
        }),
      ),
    ).toEqual({
      baseUrl: 'https://gitlab.example.com',
      root: '/srv/kb-write',
      branch: 'main',
      token: TOKEN,
    })
  })

  it('takes a configured branch over the default', () => {
    const parsed = parseGitWorkspaceConfig(
      get({
        KB_WIKI_BASE_URL: 'https://gitlab.example.com',
        KB_WRITE_WORKSPACE_ROOT: '/srv/kb-write',
        KB_WIKI_BRANCH: 'master',
      }),
    )
    expect(parsed?.branch).toBe('master')
  })

  it('strips a trailing slash off the base URL, so the clone URL keeps one separator', () => {
    const parsed = parseGitWorkspaceConfig(
      get({
        KB_WIKI_BASE_URL: 'https://gitlab.example.com/',
        KB_WRITE_WORKSPACE_ROOT: '/srv/kb-write',
      }),
    )
    expect(parsed?.baseUrl).toBe('https://gitlab.example.com')
  })

  // The module binds `UnavailableWorkspacePort` on null, so null is the honest answer for a
  // deployment that cannot open a workspace at all, and never a config with a hole in it.
  it('returns null when the base URL is missing, blank or absent', () => {
    expect(parseGitWorkspaceConfig(get({ KB_WRITE_WORKSPACE_ROOT: '/srv/kb-write' }))).toBeNull()
    expect(
      parseGitWorkspaceConfig(
        get({ KB_WIKI_BASE_URL: '', KB_WRITE_WORKSPACE_ROOT: '/srv/kb-write' }),
      ),
    ).toBeNull()
    expect(
      parseGitWorkspaceConfig(
        get({ KB_WIKI_BASE_URL: '   ', KB_WRITE_WORKSPACE_ROOT: '/srv/kb-write' }),
      ),
    ).toBeNull()
  })

  it('returns null when the workspace root is missing, blank or absent', () => {
    expect(parseGitWorkspaceConfig(get({ KB_WIKI_BASE_URL: 'https://host' }))).toBeNull()
    expect(
      parseGitWorkspaceConfig(
        get({ KB_WIKI_BASE_URL: 'https://host', KB_WRITE_WORKSPACE_ROOT: '' }),
      ),
    ).toBeNull()
  })

  it('returns null when nothing at all is configured', () => {
    expect(parseGitWorkspaceConfig(get({}))).toBeNull()
  })

  // An empty token has to become absent rather than travel as an empty header: an
  // `Authorization: Basic` with nothing behind it fails as a permission problem, which sends
  // whoever reads the log after the wrong thing entirely.
  it('treats a blank read token as no token', () => {
    const parsed = parseGitWorkspaceConfig(
      get({
        KB_WIKI_BASE_URL: 'https://host',
        KB_WRITE_WORKSPACE_ROOT: '/srv/kb-write',
        KB_WIKI_READ_TOKEN: '   ',
      }),
    )
    expect(parsed?.token).toBeUndefined()
  })
})

// Outside the git harness for the same reason as the block above: the null-object port refuses
// before it touches anything, so a seeded wiki is a fixture it never reads.
describe('UnavailableWorkspacePort', () => {
  it('rejects by name and names both settings that are missing', async () => {
    const port = new UnavailableWorkspacePort()
    await expect(port.open(WIKI, CHAIN)).rejects.toBeInstanceOf(WorkspaceUnavailable)
    // The message has to say WHAT is missing, following
    // `harness/config-model/config-write.port.ts:32-45`: a deployment without a workspace gets a
    // named refusal rather than a mock that pretends to succeed, and the name is only useful if
    // it points at the two settings somebody has to set.
    await expect(port.open(WIKI, CHAIN)).rejects.toThrow(/KB_WIKI_BASE_URL/)
    await expect(port.open(WIKI, CHAIN)).rejects.toThrow(/KB_WRITE_WORKSPACE_ROOT/)
  })
})

describe('git workspace', () => {
  let tmp: string
  let originRoot: string
  let wikiRepo: string
  let root: string
  let baseUrl: string
  let originHead: string

  const config = (over: Partial<GitWorkspaceConfig> = {}): GitWorkspaceConfig => ({
    baseUrl,
    root,
    branch: 'main',
    token: TOKEN,
    ...over,
  })

  const workspaceDir = (): string => join(root, CHAIN)

  beforeEach(() => {
    tmp = tempDir('kb-git-workspace-')
    originRoot = join(tmp, 'origin')
    // The remote is laid out the way GitLab lays a wiki out: the project's wiki is its own git
    // repository at `<project>.wiki.git`, which is the corpus's "a wiki is a git repository"
    // (`know-knowledge-and-context-architecture.md:233`) taken literally.
    wikiRepo = join(originRoot, `${WIKI}.wiki.git`)
    mkdirSync(wikiRepo, { recursive: true })
    git(['init', '-b', 'main'], wikiRepo)
    writeFileSync(join(wikiRepo, 'memory.md'), 'one\ntwo\nthree\n')
    mkdirSync(join(wikiRepo, 'guidelines'))
    writeFileSync(join(wikiRepo, 'guidelines', 'node.md'), 'no semicolons\n')
    git(['add', '-A'], wikiRepo)
    git(['commit', '-m', 'seed the wiki'], wikiRepo)
    originHead = git(['rev-parse', 'HEAD'], wikiRepo).trim()
    baseUrl = pathToFileURL(originRoot).href
    // Deliberately NOT created: the server owns this directory and the port has to be able to make
    // it, and every "nothing was created" assertion below rests on its absence.
    root = join(tmp, 'workspaces')
  })

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 3 })
  })

  describe('open', () => {
    it('clones the wiki repository into <root>/<chain> and records the cloned head as the base', async () => {
      const port = new GitWorkspacePort(config())

      const workspace = await port.open(WIKI, CHAIN)

      expect(workspace.chain).toBe(CHAIN)
      expect(workspace.wiki).toBe(WIKI)
      // The base is the commit the diff will be taken against, so it has to be the remote's head
      // and not merely some sha: a wrong base makes the draft id a hash over a lie
      // (`write-shapes.ts:66-69`).
      expect(workspace.base).toBe(originHead)
      expect(existsSync(join(workspaceDir(), '.git'))).toBe(true)
      // The clone really is a checkout of the wiki, not an empty directory.
      expect(readFileSync(join(workspaceDir(), 'memory.md'), 'utf8')).toBe('one\ntwo\nthree\n')
      expect(readFileSync(join(workspaceDir(), 'guidelines', 'node.md'), 'utf8')).toBe(
        'no semicolons\n',
      )
      expect(git(['rev-parse', 'HEAD'], workspaceDir()).trim()).toBe(originHead)
    })

    it('creates the workspace root it was configured with', async () => {
      expect(existsSync(root)).toBe(false)
      await new GitWorkspacePort(config()).open(WIKI, CHAIN)
      expect(existsSync(root)).toBe(true)
    })

    it('works without a read token, for a wiki that needs none', async () => {
      const workspace = await new GitWorkspacePort(config({ token: undefined })).open(WIKI, CHAIN)
      expect(workspace.base).toBe(originHead)
    })

    // The chain id becomes a path segment under the root, so a separator or a `..` in it is a write
    // outside the root, and a leading dash is an argument to git rather than a directory.
    it.each([
      ['a parent traversal', '../escape'],
      ['a nested traversal', 'a/../../escape'],
      ['a posix separator', 'chain/inner'],
      ['a windows separator', 'chain\\inner'],
      ['the current directory', '.'],
      ['the parent directory', '..'],
      ['an empty id', ''],
      ['a leading dash git would read as an option', '--upload-pack=touch'],
      ['a drive letter', 'C:tmp'],
      ['a NUL byte', 'chain\u0000'],
    ])('refuses a chain id that is %s, before anything is created', async (_name, chain) => {
      const port = new GitWorkspacePort(config())

      await expect(port.open(WIKI, chain)).rejects.toBeInstanceOf(UnsafeWorkspaceNameError)
      // "Before anything is created" is the half that matters: a refusal after the mkdir would have
      // already put a directory wherever the traversal pointed.
      expect(existsSync(root)).toBe(false)
      expect(existsSync(join(tmp, 'escape'))).toBe(false)
    })

    // The wiki name becomes a path in the clone URL. GitLab project paths legitimately carry
    // slashes (`group/project`), so slashes stay allowed while a `..` segment does not: that one
    // would reach a repository nobody asked for, and the whole gate rests on the chain being bound
    // to ONE wiki (plan 5.1 point 4).
    it.each([
      ['a parent traversal', '../other-project'],
      ['a traversal in the middle', 'group/../../other'],
      ['an empty name', ''],
      ['a leading dash', '-o'],
      ['a scheme of its own', 'https://elsewhere/repo'],
    ])('refuses a wiki name that is %s', async (_name, wiki) => {
      await expect(new GitWorkspacePort(config()).open(wiki, CHAIN)).rejects.toBeInstanceOf(
        UnsafeWorkspaceNameError,
      )
      expect(existsSync(root)).toBe(false)
    })

    it('accepts a wiki whose name is a group path', async () => {
      const nested = join(originRoot, 'group', 'project.wiki.git')
      mkdirSync(nested, { recursive: true })
      git(['init', '-b', 'main'], nested)
      writeFileSync(join(nested, 'memory.md'), 'nested wiki\n')
      git(['add', '-A'], nested)
      git(['commit', '-m', 'seed'], nested)

      const workspace = await new GitWorkspacePort(config()).open('group/project', CHAIN)

      expect(workspace.wiki).toBe('group/project')
      expect(readFileSync(join(workspaceDir(), 'memory.md'), 'utf8')).toBe('nested wiki\n')
    })

    it('refuses a second open on a chain that already has a workspace', async () => {
      const port = new GitWorkspacePort(config())
      await port.open(WIKI, CHAIN)

      // Loudly rather than silently reusing the directory: the tree in there belongs to a chain
      // that is mid-flight, and handing it to a second chain would hand over somebody else's draft.
      await expect(port.open(WIKI, CHAIN)).rejects.toThrow(new RegExp(CHAIN))
    })

    it('fails by name when the wiki has no such branch', async () => {
      await expect(
        new GitWorkspacePort(config({ branch: 'nope' })).open(WIKI, CHAIN),
      ).rejects.toThrow(/clone/)
    })

    // git's own error text goes into the log, and the log gets pasted into a job run, so a failure
    // that echoes the header back has to be scrubbed. Same reasoning as
    // `harness/config-model/config-write.port.ts` and `gitlab-publish.adapter.ts`: the redaction
    // sits in the layer closest to the process, not at the call site that has to remember it.
    it('redacts the read token and its encoded header out of a failure message', async () => {
      const encoded = Buffer.from(`oauth2:${TOKEN}`).toString('base64')
      const leaking: GitRun = () =>
        Promise.reject(
          new Error(`fatal: bad config value Authorization: Basic ${encoded} (${TOKEN})`),
        )

      const failure = await new GitWorkspacePort(config(), leaking)
        .open(WIKI, CHAIN)
        .catch((err: Error) => err.message)

      expect(failure).not.toContain(TOKEN)
      expect(failure).not.toContain(encoded)
      expect(failure).toContain('***')
    })
  })

  // `write-shapes.ts`'s `WriteWorkspace.root` puts the workspace directory ON the seam rather than
  // leaving its holder to derive it from a configured root plus the chain id, and the comment there
  // says why: a derivation would be a SECOND answer to where the workspace is, and the two answers
  // would disagree the first time this implementation nests or renames a directory. So the field
  // has to be the directory the clone actually landed in, and these assertions read the disk rather
  // than recomputing the path the way the implementation does.
  //
  // What is handed out is a path an agent may write anything it likes into. That is safe only
  // because the clone under it holds no credential and no way to push (plan 5.1 point 1, the block
  // below), and only for a directory this port created: hence the second test.
  describe('the workspace root on the seam', () => {
    it('is the directory the clone actually landed in', async () => {
      const workspace = await new GitWorkspacePort(config()).open(WIKI, CHAIN)

      expect(existsSync(join(workspace.root, '.git'))).toBe(true)
      expect(readFileSync(join(workspace.root, 'memory.md'), 'utf8')).toBe('one\ntwo\nthree\n')
      expect(git(['rev-parse', 'HEAD'], workspace.root).trim()).toBe(workspace.base)
      // Absolute, because whoever holds it resolves it against whatever working directory it happens
      // to have: a relative path would be a different directory for the agent than for the server.
      expect(isAbsolute(workspace.root)).toBe(true)
    })

    it('is inside the configured workspace root and nowhere else', async () => {
      const workspace = await new GitWorkspacePort(config()).open(WIKI, CHAIN)

      expect(workspace.root).toBe(resolve(root, CHAIN))
      // One directory per chain, DIRECTLY under the configured root, so the path cannot be a
      // sibling of it or a deeper nest that a later reader would have to guess at.
      expect(dirname(workspace.root)).toBe(resolve(root))
      expect(workspace.root.startsWith(resolve(root) + sep)).toBe(true)
    })

    it('gives two chains two directories, so neither can reach into the other draft', async () => {
      const port = new GitWorkspacePort(config())
      const first = await port.open(WIKI, CHAIN)
      const second = await port.open(WIKI, 'chain-other')

      expect(second.root).not.toBe(first.root)
      writeFileSync(join(first.root, 'new-page.md'), 'the first chain only\n')
      // Two chains can legitimately work on the same wiki, and their drafts carry different round
      // counts and confirmations (`write-shapes.ts`'s `Draft`), so one chain seeing the other's
      // tree would put a page nobody confirmed into somebody else's draft.
      expect(existsSync(join(second.root, 'new-page.md'))).toBe(false)
    })

    it('names the directory dispose removes', async () => {
      const workspace = await new GitWorkspacePort(config()).open(WIKI, CHAIN)
      const held = workspace.root

      await workspace.dispose()

      expect(existsSync(held)).toBe(false)
    })
  })

  // THE test this unit exists for. Plan 5.1 point 1: "The workspace holds no push credential. A
  // clone plus a remote plus a token in reach of the agent is a bypass of this entire package. The
  // clone is fetch-only, the push happens server-side under the grant, and the agent never has a
  // path to origin." Everything else in this file can be right and this block wrong, and then the
  // whole write gate is decoration: an agent that can push does not need the gate's permission.
  //
  // So the assertions read what git actually left behind and then try the push for real.
  describe('the workspace holds no path to origin (plan 5.1 point 1)', () => {
    let dir: string

    beforeEach(async () => {
      await new GitWorkspacePort(config()).open(WIKI, CHAIN)
      dir = workspaceDir()
    })

    it('leaves no trace of the token anywhere under the workspace', () => {
      const files = filesUnder(dir)
      // The sweep is only worth something if it really walked the clone.
      expect(files.length).toBeGreaterThan(5)
      const carrying = files.filter((file) => readFileSync(file, 'utf8').includes(TOKEN))
      expect(carrying).toEqual([])
    })

    it('keeps the token and any credentialed URL out of .git/config', () => {
      const gitConfig = readFileSync(join(dir, '.git', 'config'), 'utf8')
      expect(gitConfig).not.toContain(TOKEN)
      expect(gitConfig).not.toContain('extraheader')
      expect(gitConfig).not.toContain('Authorization')
      // The userinfo form (`https://user:token@host/...`) is what a clone WOULD persist here, which
      // is the reason the credential travels in the environment instead.
      expect(gitConfig).not.toMatch(/url = [a-z+]+:\/\/[^/\n]*@/)
    })

    it('leaves the origin fetch URL plain and credential free', () => {
      expect(git(['config', '--local', '--get', 'remote.origin.url'], dir).trim()).toBe(
        `${baseUrl}/${WIKI}.wiki.git`,
      )
    })

    it('points the origin push URL at a transport that does not exist', () => {
      const pushUrl = git(['config', '--local', '--get', 'remote.origin.pushurl'], dir).trim()
      // Not a reachable host with a rejected credential, and not the fetch URL: an unknown
      // transport fails inside git, offline, before a single packet leaves the machine. It also
      // says why, which is the difference between "permission denied" and "this workspace has no
      // push".
      expect(pushUrl).toBe('no-push://write-gate.invalid/the-workspace-holds-no-push-credential')
      expect(pushUrl).not.toContain(TOKEN)
    })

    it('has no .git-credentials file anywhere under the workspace', () => {
      expect(filesUnder(dir).filter((file) => file.endsWith('.git-credentials'))).toEqual([])
    })

    it('answers no credential helper of its own, whatever the host has configured', () => {
      // An empty value RESETS the accumulated helper list (system, then global, then this repo), so
      // a `store` helper left on the host cannot answer for this clone. Without it, a developer
      // machine with a saved GitLab password is a push credential in reach of the agent.
      expect(git(['config', '--local', '--list'], dir)).toContain('credential.helper=\n')
    })

    it('fails a push out of the workspace, by name and without reaching the server', () => {
      const bare = gitFails(['push'], dir)
      expect(bare).toContain('no-push')

      // And the same once the agent has actually committed something to push, which is the shape
      // the bypass would really take.
      writeFileSync(join(dir, 'memory.md'), 'one\ntwo\nthree\nsmuggled\n')
      git(['add', '-A'], dir)
      git(['commit', '-m', 'a write nobody authorized'], dir)
      expect(gitFails(['push', 'origin', 'HEAD:refs/heads/main'], dir)).toContain('no-push')

      // The remote is genuinely untouched: the origin repository still has exactly its seed commit.
      expect(git(['rev-parse', 'HEAD'], wikiRepo).trim()).toBe(originHead)
    })
  })

  describe('the read credential travels in the environment, not in argv and not in the URL', () => {
    const calls: { args: string[]; cwd: string; env?: NodeJS.ProcessEnv }[] = []
    // A recording stand-in, used ONLY here: the question is what is in argv and what is in the
    // environment of the same call, and both are observable only from inside the runner. Every
    // other test in this file uses real git.
    const recording: GitRun = (args, opts) => {
      calls.push({ args, cwd: opts.cwd, env: opts.env })
      return Promise.resolve(args.includes('rev-parse') ? `${'a'.repeat(40)}\n` : '')
    }

    beforeEach(() => {
      calls.length = 0
    })

    const argvOf = (): string => calls.map((call) => call.args.join(' ')).join('\n')

    it('never puts the token in the arguments of any call', async () => {
      const workspace = await new GitWorkspacePort(config(), recording).open(WIKI, CHAIN)
      await workspace.refresh()

      expect(calls.length).toBeGreaterThan(3)
      expect(argvOf()).not.toContain(TOKEN)
      // argv is readable machine wide (`ps`, `/proc/<pid>/cmdline`), so a token in it is public,
      // and base64 is an encoding rather than a protection: the encoded form is checked too.
      expect(argvOf()).not.toContain(Buffer.from(`oauth2:${TOKEN}`).toString('base64'))
    })

    it('clones the plain URL, with no credential in it', async () => {
      await new GitWorkspacePort(config(), recording).open(WIKI, CHAIN)

      const clone = calls.find((call) => subcommandOf(call.args) === 'clone')
      expect(clone?.args).toContain(`${baseUrl}/${WIKI}.wiki.git`)
      expect(clone?.args.join(' ')).not.toMatch(/:\/\/[^/\s]*@/)
    })

    it('hands the clone an http.extraheader through GIT_CONFIG_*', async () => {
      await new GitWorkspacePort(config(), recording).open(WIKI, CHAIN)

      const clone = calls.find((call) => subcommandOf(call.args) === 'clone')
      expect(clone?.env?.GIT_CONFIG_COUNT).toBe('1')
      // Scoped to the base URL rather than set globally: a redirect to another host must not carry
      // the Authorization header along with it.
      expect(clone?.env?.GIT_CONFIG_KEY_0).toBe(`http.${baseUrl}/.extraheader`)
      expect(clone?.env?.GIT_CONFIG_VALUE_0).toBe(
        'Authorization: Basic b2F1dGgyOnJlYWQtb25seS10b2tlbg==',
      )
      // Spelled out once, so the line above reads as a scheme and not as a magic string. Base64 is
      // also what keeps a token containing a newline from injecting a second header line.
      expect(
        Buffer.from(
          String(clone?.env?.GIT_CONFIG_VALUE_0).replace('Authorization: Basic ', ''),
          'base64',
        ).toString('utf8'),
      ).toBe(`oauth2:${TOKEN}`)
    })

    it('gives the credential only to the calls that go over the network', async () => {
      const workspace = await new GitWorkspacePort(config(), recording).open(WIKI, CHAIN)
      await workspace.refresh()

      const credentialed = calls.filter((call) => call.env?.GIT_CONFIG_COUNT !== undefined)
      // Exactly the clone and the fetch. Every local call (config, rev-parse, add, diff) has no use
      // for the token, so the window in which it exists at all stays as small as the work needs.
      expect(credentialed.map((call) => subcommandOf(call.args))).toEqual(['clone', 'fetch'])
    })

    it('sets no GIT_CONFIG_* at all when no token is configured', async () => {
      const workspace = await new GitWorkspacePort(config({ token: undefined }), recording).open(
        WIKI,
        CHAIN,
      )
      await workspace.refresh()

      expect(calls.every((call) => call.env?.GIT_CONFIG_COUNT === undefined)).toBe(true)
      expect(calls.every((call) => call.env?.GIT_CONFIG_VALUE_0 === undefined)).toBe(true)
    })

    it('turns git terminal prompting off on every call', async () => {
      await new GitWorkspacePort(config(), recording).open(WIKI, CHAIN)

      // Not a rope for the credential: it is what turns "git cannot authenticate" into an error
      // rather than a read on a terminal this process does not have, which would hang the request.
      expect(calls.every((call) => call.env?.GIT_TERMINAL_PROMPT === '0')).toBe(true)
    })
  })

  // The clone is a directory the agent writes its draft into, and git reads several kinds of
  // program name out of a repository it is working in. What this block holds is that no call of
  // this unit lets one of those run, and the order in which the fetch meets a scrubbed repository.
  describe('a file in the workspace never becomes a program git runs', () => {
    const calls: { args: string[]; cwd: string; env?: NodeJS.ProcessEnv }[] = []
    const recording: GitRun = (args, opts) => {
      calls.push({ args, cwd: opts.cwd, env: opts.env })
      return Promise.resolve(args.includes('rev-parse') ? `${'a'.repeat(40)}\n` : '')
    }

    beforeEach(() => {
      calls.length = 0
    })

    it('puts the hardening flags in front of every single call', async () => {
      const workspace = await new GitWorkspacePort(config(), recording).open(WIKI, CHAIN)
      await workspace.refresh()

      expect(calls.length).toBeGreaterThan(3)
      for (const call of calls) {
        // In FRONT, because `-c` is a global option and git refuses it after the subcommand.
        expect(call.args.slice(0, NO_REPO_PROGRAM_ARGS.length)).toEqual([...NO_REPO_PROGRAM_ARGS])
      }
      // And the budget is still read off the real subcommand rather than off a flag, which is the
      // one thing prepending options could quietly have broken.
      expect(calls.map((call) => subcommandOf(call.args))).not.toContain('-c')
    })

    it('names a hooks directory that is absolute and is not there', async () => {
      await new GitWorkspacePort(config(), recording).open(WIKI, CHAIN)

      const hooks = String(
        calls[0].args[calls[0].args.indexOf('-c') + 1].replace('core.hooksPath=', ''),
      )
      // Absolute, because a relative name resolves against the cwd, which for these calls IS the
      // directory the agent may write in, and the agent could then simply create it.
      expect(isAbsolute(hooks)).toBe(true)
      expect(existsSync(hooks)).toBe(false)
      expect(calls[0].args).toContain('core.fsmonitor=false')
    })

    // The property the flags exist for, with real git rather than with a belief about it. The
    // CONTROL runs first on purpose: a green case that is only a hook which never had a chance to
    // fire is a test that holds nothing.
    it('runs no hook the workspace carries, where a plain git call would', async () => {
      const workspace = await new GitWorkspacePort(config()).open(WIKI, CHAIN)
      const dir = workspaceDir()
      const marker = join(tmp, 'the-hook-ran.txt')
      const refspec = '+refs/heads/main:refs/remotes/origin/main'
      writeFileSync(
        join(dir, '.git', 'hooks', 'reference-transaction'),
        `#!/bin/sh\nenv > "${marker.split(sep).join('/')}"\nexit 0\n`,
        { mode: 0o755 },
      )

      // Control: the wiki moves, a plain fetch updates the ref, and the hook fires.
      writeFileSync(join(wikiRepo, 'memory.md'), 'one\ntwo\nthree\nfour\n')
      git(['add', '-A'], wikiRepo)
      git(['commit', '-m', 'the wiki moves once'], wikiRepo)
      git(['fetch', '--no-tags', 'origin', refspec], dir)
      expect(existsSync(marker)).toBe(true)
      rmSync(marker)

      // The same hook, the same kind of ref update, through this unit. MEASURED by hand with real
      // git outside this suite: the environment such a hook is handed on the CREDENTIALED fetch
      // carries `GIT_CONFIG_VALUE_0=Authorization: Basic <token>`, which is the read credential.
      writeFileSync(join(wikiRepo, 'memory.md'), 'one\ntwo\nthree\nfour\nfive\n')
      git(['add', '-A'], wikiRepo)
      git(['commit', '-m', 'the wiki moves again'], wikiRepo)
      await workspace.refresh()

      expect(existsSync(marker)).toBe(false)
    })

    it('scrubs the clone BEFORE the one call that carries the credential', async () => {
      const workspace = await new GitWorkspacePort(config(), recording).open(WIKI, CHAIN)
      calls.length = 0
      await workspace.refresh()

      const fetchAt = calls.findIndex((call) => subcommandOf(call.args) === 'fetch')
      const helperAt = calls.findIndex((call) => call.args.includes('credential.helper'))
      expect(fetchAt).toBeGreaterThan(-1)
      expect(helperAt).toBeGreaterThan(-1)
      // A `credential.helper` the agent wrote back into `.git/config` would otherwise still be
      // configured for the single call in this package worth planting a helper for.
      expect(helperAt).toBeLessThan(fetchAt)
      expect(calls.findIndex((call) => call.args.includes('remote.origin.pushurl'))).toBeLessThan(
        fetchAt,
      )
    })
  })

  describe('material', () => {
    let workspace: WriteWorkspace
    let dir: string

    beforeEach(async () => {
      workspace = await new GitWorkspacePort(config()).open(WIKI, CHAIN)
      dir = workspaceDir()
    })

    it('reports the wiki and the base it was cloned at', async () => {
      const material = await workspace.material()
      expect(material.wiki).toBe(WIKI)
      expect(material.base).toBe(originHead)
    })

    it('is empty for a workspace nobody has touched', async () => {
      const material = await workspace.material()
      expect(material.patch).toBe('')
      expect(material.pages).toEqual([])
    })

    // THE HOLE THIS CLOSES: the patch is taken against the workspace's HEAD while the base was read
    // once, at clone time. The two are the same commit only while nothing moves HEAD, and plan 5.1
    // point 3 requires exactly the thing that moves it: after a moved wiki the agent merges the
    // upstream change into the workspace. With a fixed base the material then reports a commit the
    // patch was NOT taken against, so the draft id (`hash(wiki, base, patch)`) hashes a pair that
    // never existed, the writer's compare against the remote head can never succeed, and the
    // recovery the plan describes is unreachable. The base therefore travels with the patch: both
    // are read at the same moment, from the same HEAD.
    it('reports the commit the patch was actually taken against, not the one it was cloned at', async () => {
      writeFileSync(join(dir, 'page.md'), 'first line\n')
      git(['add', 'page.md'], dir)
      git(['commit', '-m', 'the agent moved HEAD'], dir)
      const moved = git(['rev-parse', 'HEAD'], dir).trim()
      writeFileSync(join(dir, 'page.md'), 'first line\nsecond line\n')

      const material = await workspace.material()

      expect(moved).not.toBe(originHead)
      expect(material.base).toBe(moved)
      // And the patch really is the delta against THAT commit: only the second line, not the file
      // the commit already carries.
      expect(material.patch).toContain('+second line')
      expect(material.patch).not.toContain('+first line')
    })

    // The other half of the same contract, and the reason the change is safe: while nobody moves
    // HEAD, which is every ordinary draft, the base is still the commit the clone stands at.
    it('still reports the cloned commit while nothing has moved HEAD', async () => {
      writeFileSync(join(dir, 'page.md'), 'only a working-tree change\n')

      expect((await workspace.material()).base).toBe(originHead)
    })

    // The case the unit would silently get wrong: a new wiki page is an UNTRACKED file, and
    // `git diff` ignores untracked files by default. A draft that misses the page it was asked to
    // create is handed over, confirmed and pushed, and the page never lands.
    it('carries an untracked new page, with its content, as an addition', async () => {
      writeFileSync(join(dir, 'new-page.md'), 'brand new\n')

      const material = await workspace.material()

      expect(material.patch).toContain('new file mode')
      expect(material.patch).toContain('+++ b/new-page.md')
      expect(material.patch).toContain('+brand new')
      // The authoritative reader of the patch agrees, which is what the class decision will see.
      expect(parseUnifiedDiff(material.patch)).toEqual([
        { path: 'new-page.md', kind: 'added', addedLines: 1, removedLines: 0 },
      ])
      expect(material.pages).toEqual([{ path: 'new-page.md', content: 'brand new\n' }])
    })

    it('carries an untracked page in a directory that does not exist upstream', async () => {
      mkdirSync(join(dir, 'decisions'))
      writeFileSync(join(dir, 'decisions', '2026-09-09-store.md'), 'a decision\n')

      const material = await workspace.material()

      // Forward slashes, on Windows too: the read path and every check key off a repo-relative
      // posix path, and a backslash here would make the page a different page downstream.
      expect(material.pages.map((page) => page.path)).toEqual(['decisions/2026-09-09-store.md'])
    })

    // A wiki that carries a `.gitignore` would otherwise hide a page from the draft, and the
    // failure is the same one as for untracked files: invisible in the diff the person confirms,
    // and therefore never written.
    it('carries a page the wiki own ignore rules would hide', async () => {
      writeFileSync(join(wikiRepo, '.gitignore'), '*.tmp\ndrafts/\n')
      git(['add', '-A'], wikiRepo)
      git(['commit', '-m', 'add ignore rules'], wikiRepo)
      const withIgnores = await new GitWorkspacePort(config()).open(WIKI, 'chain-ignored')
      const ignoredDir = join(root, 'chain-ignored')
      mkdirSync(join(ignoredDir, 'drafts'))
      writeFileSync(join(ignoredDir, 'drafts', 'hidden.md'), 'hidden page\n')
      writeFileSync(join(ignoredDir, 'scratch.tmp'), 'ignored page\n')

      const material = await withIgnores.material()

      expect(material.pages.map((page) => page.path).sort()).toEqual([
        'drafts/hidden.md',
        'scratch.tmp',
      ])
    })

    it('registers an untracked page in the index without staging its content', async () => {
      writeFileSync(join(dir, 'new-page.md'), 'brand new\n')

      await workspace.material()

      // " A" rather than "A ": the index carries an INTENT to add, not the content. Taking the
      // draft stays as close to a read as git allows, where a full `git add` would stage everything
      // the agent deliberately left alone and write a blob per file into the object database of a
      // draft that may never be authorized.
      expect(git(['status', '--porcelain'], dir)).toBe(' A new-page.md\n')
    })

    // Taking the draft is a READ of the agent's workspace. It has to register the untracked pages
    // in the index to see them at all, and that is the whole extent of what it may change: an agent
    // that finds its files rewritten underneath it has been handed a different draft than the one
    // it wrote.
    it('leaves every file in the working tree exactly as the agent left it', async () => {
      writeFileSync(join(dir, 'memory.md'), 'one\ntwo changed\nthree\n')
      writeFileSync(join(dir, 'new-page.md'), 'brand new\n')
      const before = filesUnder(dir)
        .filter((file) => !file.includes(`${sep}.git${sep}`))
        .map((file) => `${file}=${readFileSync(file, 'utf8')}`)

      await workspace.material()
      await workspace.material()

      expect(
        filesUnder(dir)
          .filter((file) => !file.includes(`${sep}.git${sep}`))
          .map((file) => `${file}=${readFileSync(file, 'utf8')}`),
      ).toEqual(before)
    })

    it('carries a modified page with the content the draft leaves behind', async () => {
      writeFileSync(join(dir, 'memory.md'), 'one\ntwo changed\nthree\n')

      const material = await workspace.material()

      expect(parseUnifiedDiff(material.patch)).toEqual([
        { path: 'memory.md', kind: 'modified', addedLines: 1, removedLines: 1 },
      ])
      expect(material.pages).toEqual([{ path: 'memory.md', content: 'one\ntwo changed\nthree\n' }])
    })

    // A change the agent staged must not disappear: `git diff` alone compares the index with the
    // working tree and reports NOTHING for a staged edit, which would hand over an empty draft for
    // a workspace full of changes.
    it('carries a change the agent staged as well as one it did not', async () => {
      writeFileSync(join(dir, 'memory.md'), 'one\ntwo staged\nthree\n')
      git(['add', '--', 'memory.md'], dir)
      writeFileSync(join(dir, 'new-page.md'), 'unstaged\n')

      const material = await workspace.material()

      expect(material.patch).toContain('+two staged')
      expect(material.pages.map((page) => page.path).sort()).toEqual(['memory.md', 'new-page.md'])
    })

    it('carries a removal as a removal and gives it no page content', async () => {
      rmSync(join(dir, 'guidelines', 'node.md'))

      const material = await workspace.material()

      expect(parseUnifiedDiff(material.patch)).toEqual([
        { path: 'guidelines/node.md', kind: 'removed', addedLines: 0, removedLines: 1 },
      ])
      // A removed page has no content left to check, and the class decision has already forced it
      // (`write-shapes.ts:54-59`). Handing content for it would be handing over the old page as if
      // it were the new one.
      expect(material.pages).toEqual([])
    })

    it('reports a rename as a removal plus an addition rather than as a rename', async () => {
      rmSync(join(dir, 'guidelines', 'node.md'))
      writeFileSync(join(dir, 'guidelines', 'node-style.md'), 'no semicolons\n')

      const material = await workspace.material()

      // Rename detection is a similarity heuristic driven by config, so it is turned off: the
      // classifier has to see the removal, and a draft whose identity is a hash over the patch must
      // not change shape because `diff.renames` changed on the host (plan 5.1 point 2).
      expect(material.patch).not.toContain('rename from')
      expect(parseUnifiedDiff(material.patch).map((file) => [file.path, file.kind])).toEqual([
        ['guidelines/node-style.md', 'added'],
        ['guidelines/node.md', 'removed'],
      ])
    })

    it('carries every changed page of a multi file draft', async () => {
      writeFileSync(join(dir, 'memory.md'), 'one\ntwo\nthree\nfour\n')
      writeFileSync(join(dir, 'guidelines', 'node.md'), 'no semicolons, single quotes\n')
      writeFileSync(join(dir, 'new-page.md'), 'brand new\n')
      rmSync(join(dir, 'guidelines', 'node.md'))

      const material = await workspace.material()

      // Every path in the diff, because an agent free in a workspace can touch a page nobody asked
      // about and the classifier judges all of them (plan 5.1 point 5).
      expect(
        parseUnifiedDiff(material.patch)
          .map((file) => file.path)
          .sort(),
      ).toEqual(['guidelines/node.md', 'memory.md', 'new-page.md'])
      expect(material.pages.map((page) => page.path).sort()).toEqual(['memory.md', 'new-page.md'])
    })

    // The draft id is a hash over this text (`write-shapes.ts`'s `Draft`), so an unstable patch
    // would change the draft's identity without changing the draft: a confirmation would stop
    // applying to a draft nobody edited.
    it('produces the same patch text twice for the same tree', async () => {
      writeFileSync(join(dir, 'memory.md'), 'one\ntwo changed\nthree\n')
      writeFileSync(join(dir, 'new-page.md'), 'brand new\n')

      const first = await workspace.material()
      const second = await workspace.material()

      expect(second.patch).toBe(first.patch)
      expect(first.patch).not.toBe('')
    })

    it('produces the same patch text under a hostile local diff configuration', async () => {
      writeFileSync(join(dir, 'memory.md'), 'one\ntwo changed\nthree\n')
      writeFileSync(join(dir, 'new-page.md'), 'brand new\n')
      const clean = (await workspace.material()).patch

      // Everything a repository or a host can set that changes the bytes of a diff, or breaks it
      // for the parser: no prefixes at all, mnemonic prefixes, colour, a different algorithm, a
      // different amount of context, and an external diff program.
      git(['config', '--local', 'diff.noprefix', 'true'], dir)
      git(['config', '--local', 'diff.mnemonicPrefix', 'true'], dir)
      git(['config', '--local', 'color.ui', 'always'], dir)
      git(['config', '--local', 'color.diff', 'always'], dir)
      git(['config', '--local', 'diff.algorithm', 'patience'], dir)
      git(['config', '--local', 'diff.context', '7'], dir)
      git(['config', '--local', 'diff.external', 'this-program-does-not-exist'], dir)

      const material = await workspace.material()

      expect(material.patch).toBe(clean)
      // No colour escapes, whatever `color.ui` says.
      expect(material.patch).not.toContain('\u001b')
      expect(material.patch).toContain('--- a/memory.md')
    })

    // An agent free in the workspace can write a page whose CONTENT looks like a patch. The patch
    // has to stay an honest account of the tree: a page that could smuggle a file header past the
    // parser would classify one set of paths and write another.
    it('does not let page content that looks like a diff invent a file', async () => {
      writeFileSync(
        join(dir, 'attack.md'),
        [
          'diff --git a/guidelines/node.md b/guidelines/node.md',
          'deleted file mode 100644',
          '--- a/guidelines/node.md',
          '+++ /dev/null',
          '@@ -1 +0,0 @@',
          '-no semicolons',
          '',
        ].join('\n'),
      )

      const material = await workspace.material()

      expect(parseUnifiedDiff(material.patch)).toEqual([
        { path: 'attack.md', kind: 'added', addedLines: 6, removedLines: 0 },
      ])
      expect(existsSync(join(dir, 'guidelines', 'node.md'))).toBe(true)
    })
  })

  describe('refresh', () => {
    let workspace: WriteWorkspace
    let dir: string
    let movedHead: string

    beforeEach(async () => {
      workspace = await new GitWorkspacePort(config()).open(WIKI, CHAIN)
      dir = workspaceDir()
      writeFileSync(join(wikiRepo, 'memory.md'), 'one\ntwo\nthree\nfour\n')
      git(['add', '-A'], wikiRepo)
      git(['commit', '-m', 'somebody else edited the wiki'], wikiRepo)
      movedHead = git(['rev-parse', 'HEAD'], wikiRepo).trim()
    })

    it('reports the head the remote branch has moved to', async () => {
      expect(movedHead).not.toBe(originHead)
      await expect(workspace.refresh()).resolves.toEqual({ head: movedHead })
    })

    it('reports the recorded base again when the remote has not moved', async () => {
      const fresh = await new GitWorkspacePort(config()).open(WIKI, 'chain-still')
      // Opened after the second commit, so its base IS the remote head.
      await expect(fresh.refresh()).resolves.toEqual({ head: movedHead })
      expect(fresh.base).toBe(movedHead)
    })

    // The conflict a refresh reports, as the one thing it is: an error carries the paths and the
    // head (`WorkspaceConflictError`), and a case that let the rejection through as `unknown` would
    // have to reach for them untyped.
    async function conflictOf(work: Promise<unknown>): Promise<WorkspaceConflictError> {
      try {
        await work
      } catch (err) {
        if (err instanceof WorkspaceConflictError) {
          return err
        }
        throw err
      }
      throw new Error('expected this refresh to report a conflict, and it resolved instead')
    }

    // **This case used to assert the opposite**, that refresh left the working tree, the local head
    // and the base alone, on the argument that any server side merge would be the harness authoring
    // a draft. The developer reversed that on 2026-09-17 (ruling 3 of the doc-agent campaign): a
    // refusal with no route forward threw away a whole drafting session over a commit that touched
    // none of the drafted pages, so the clone is refreshed and the draft re-applied. What the old
    // expectation was protecting is kept and asserted below and in the case after next: nothing the
    // agent wrote is lost, and nothing is touched at all while the wiki has not moved.
    it('moves the workspace onto the fetched head and puts the agent work back on top of it', async () => {
      writeFileSync(join(dir, 'memory.md'), 'one\ntwo changed\nthree\n')
      writeFileSync(join(dir, 'new-page.md'), 'work in progress\n')

      await expect(workspace.refresh()).resolves.toEqual({ head: movedHead })

      // Both sides are in the page: the re-apply merges the wiki's line and the agent's line rather
      // than choosing between them, which is the whole reason a concurrent commit no longer ends
      // the chain.
      expect(readFileSync(join(dir, 'memory.md'), 'utf8')).toBe('one\ntwo changed\nthree\nfour\n')
      expect(readFileSync(join(dir, 'new-page.md'), 'utf8')).toBe('work in progress\n')
      expect(git(['rev-parse', 'HEAD'], dir).trim()).toBe(movedHead)
      // The RECORDED base stays the commit the clone was opened at, because that is what
      // `openChain` reported to the caller. What a draft is hashed over is the base `material`
      // reads off HEAD, asserted next.
      expect(workspace.base).toBe(originHead)
    })

    // The security half of the ruling, and it falls out of the shapes rather than out of a check: a
    // draft id is the content hash over `(wiki, base, patch)` (`write-shapes.ts`'s `Draft`), so a
    // refreshed workspace can only produce a draft with an id no grant of this chain names.
    it('hands over material with the fetched head as its base, so the refreshed draft is a new draft', async () => {
      writeFileSync(join(dir, 'memory.md'), 'one\ntwo changed\nthree\n')
      const before = await workspace.material()
      expect(before.base).toBe(originHead)

      await workspace.refresh()

      const after = await workspace.material()
      expect(after.base).toBe(movedHead)
      expect(after.pages).toEqual([
        { path: 'memory.md', content: 'one\ntwo changed\nthree\nfour\n' },
      ])
      // The patch describes the same edit against a different text, so neither half of the hashed
      // pair is what it was.
      expect(after.patch).not.toBe(before.patch)
    })

    it('touches nothing at all while the wiki has not moved', async () => {
      const fresh = await new GitWorkspacePort(config()).open(WIKI, 'chain-still')
      const freshDir = join(root, 'chain-still')
      writeFileSync(join(freshDir, 'memory.md'), 'one\ntwo changed\nthree\nfour\n')
      writeFileSync(join(freshDir, 'new-page.md'), 'work in progress\n')
      // Snapshotted after the first `material`, so what is compared is what `refresh` did and not
      // what taking the draft did: reading the draft registers the untracked pages in the index,
      // which is a change to the index and to nothing else (asserted in the `material` block).
      const before = await fresh.material()
      const statusBefore = git(['status', '--porcelain'], freshDir)

      await expect(fresh.refresh()).resolves.toEqual({ head: movedHead })

      expect(git(['status', '--porcelain'], freshDir)).toBe(statusBefore)
      expect(git(['rev-parse', 'HEAD'], freshDir).trim()).toBe(movedHead)
      // The same base and the same patch, so the same draft id: a refresh that fetched nothing new
      // must not turn the draft in hand into a different one.
      expect(await fresh.material()).toEqual(before)
    })

    it('moves a workspace nobody has drafted in, and leaves it on the new head', async () => {
      await expect(workspace.refresh()).resolves.toEqual({ head: movedHead })

      expect(git(['rev-parse', 'HEAD'], dir).trim()).toBe(movedHead)
      expect(readFileSync(join(dir, 'memory.md'), 'utf8')).toBe('one\ntwo\nthree\nfour\n')
      expect(git(['status', '--porcelain'], dir)).toBe('')
    })

    it('leaves both versions in a page the wiki and the draft both changed, and names it', async () => {
      writeFileSync(join(dir, 'memory.md'), 'one\ntwo\nthree\nfive\n')

      const conflict = await conflictOf(workspace.refresh())

      expect(conflict.paths).toEqual(['memory.md'])
      expect(conflict.head).toBe(movedHead)
      expect(conflict.message).toContain('memory.md')
      const page = readFileSync(join(dir, 'memory.md'), 'utf8')
      // Both lines and the markers between them, because what the agent has to resolve it has to be
      // able to read: the wiki's "four" and its own "five".
      expect(page).toContain('four')
      expect(page).toContain('five')
      expect(page).toContain('<<<<<<<')
      // And the workspace is left WORKABLE on the new commit rather than half merged: the index
      // carries no unmerged entry, so the next draft can be taken the moment the page is settled.
      expect(git(['rev-parse', 'HEAD'], dir).trim()).toBe(movedHead)
      expect(git(['diff', '--name-only', '--diff-filter=U'], dir)).toBe('')
      await expect(workspace.material()).resolves.toMatchObject({ base: movedHead })
    })

    it('brings back a page the wiki deleted under the draft, with the agent text on it', async () => {
      rmSync(join(wikiRepo, 'guidelines', 'node.md'))
      git(['add', '-A'], wikiRepo)
      git(['commit', '-m', 'the wiki deleted the page this draft is editing'], wikiRepo)
      const deletedAt = git(['rev-parse', 'HEAD'], wikiRepo).trim()
      writeFileSync(join(dir, 'guidelines', 'node.md'), 'no semicolons\nsingle quotes\n')

      const conflict = await conflictOf(workspace.refresh())

      expect(conflict.paths).toEqual(['guidelines/node.md'])
      expect(conflict.collisions).toEqual([{ path: 'guidelines/node.md', kind: 'restored' }])
      // And the sentence says what is actually open here. There is no marker in this page and
      // there never was one: what the agent has to decide is whether the page exists at all.
      expect(conflict.message).toContain('is back in the tree')
      expect(conflict.message).toContain('whether the page should exist at all')
      expect(conflict.head).toBe(deletedAt)
      // Nothing of the agent's is lost: the page is in the tree with its edit, as an addition now,
      // and whether it comes back at all is the agent's to decide.
      expect(readFileSync(join(dir, 'guidelines', 'node.md'), 'utf8')).toBe(
        'no semicolons\nsingle quotes\n',
      )
      expect(git(['rev-parse', 'HEAD'], dir).trim()).toBe(deletedAt)
    })

    it('holds back a removal of a page the wiki has changed, and names it', async () => {
      rmSync(join(dir, 'memory.md'))

      const conflict = await conflictOf(workspace.refresh())

      expect(conflict.paths).toEqual(['memory.md'])
      // The page stays as the WIKI now has it. A removal is a decision about text, and this is no
      // longer the text the draft decided about, so the decision is made again or not at all.
      expect(readFileSync(join(dir, 'memory.md'), 'utf8')).toBe('one\ntwo\nthree\nfour\n')
      expect(git(['rev-parse', 'HEAD'], dir).trim()).toBe(movedHead)
    })

    it('puts the workspace back exactly as it was when the re-apply applies nothing', async () => {
      // The one failure that is neither a clean re-apply nor a conflict: git applied nothing at all.
      // It is produced through the runner seam because real git only does it for a patch this unit
      // would not have produced, and what the case is about is the ROLLBACK: a refresh that fails
      // must not be a refresh that costs the draft, which is the whole point of the ruling behind
      // this method. Only the three-way call is broken, so every other git call stays real.
      const breaking: GitRun = async (args, opts) => {
        if (args.includes('--3way')) {
          throw new Error('error: memory.md: patch does not apply')
        }
        return runGitProcess(args, opts)
      }
      const workspace = await new GitWorkspacePort(config(), breaking).open(WIKI, 'chain-broken')
      const brokenDir = join(root, 'chain-broken')
      writeFileSync(join(brokenDir, 'memory.md'), 'one\ntwo changed\nthree\nfour\n')
      writeFileSync(join(brokenDir, 'new-page.md'), 'work in progress\n')
      const before = await workspace.material()
      // The wiki moves once more, so this refresh has something to re-apply.
      writeFileSync(join(wikiRepo, 'memory.md'), 'one\ntwo\nthree\nfour\nfive\n')
      git(['add', '-A'], wikiRepo)
      git(['commit', '-m', 'and again'], wikiRepo)

      await expect(workspace.refresh()).rejects.toThrow(/patch does not apply/)

      expect(readFileSync(join(brokenDir, 'memory.md'), 'utf8')).toBe(
        'one\ntwo changed\nthree\nfour\n',
      )
      expect(readFileSync(join(brokenDir, 'new-page.md'), 'utf8')).toBe('work in progress\n')
      expect(git(['rev-parse', 'HEAD'], brokenDir).trim()).toBe(movedHead)
      // The same base and the same patch, so the chain goes on drafting the draft it had.
      expect(await workspace.material()).toEqual(before)
      // And the parked patch is gone: it is scaffolding under `.git/`, never a page of the draft.
      expect(existsSync(join(brokenDir, '.git', 'kb-write-reapply.patch'))).toBe(false)
    })

    it('says nothing about a page the draft and the wiki both removed', async () => {
      rmSync(join(wikiRepo, 'guidelines', 'node.md'))
      git(['add', '-A'], wikiRepo)
      git(['commit', '-m', 'the wiki removed it too'], wikiRepo)
      const removedAt = git(['rev-parse', 'HEAD'], wikiRepo).trim()
      rmSync(join(dir, 'guidelines', 'node.md'))

      // The outcome the draft asked for is the outcome the wiki already has, so there is nothing
      // here for anybody to settle.
      await expect(workspace.refresh()).resolves.toEqual({ head: removedAt })
      expect(existsSync(join(dir, 'guidelines', 'node.md'))).toBe(false)
    })

    // Scrubbing is re-applied because the workspace is a directory an agent has had its hands in.
    // If it put the push URL back, the next server side touch takes it away again.
    it('re-applies the scrubbing an agent may have undone', async () => {
      // Added rather than set: git pushes to EVERY configured pushurl, so a second one that the
      // scrubbing left in place would be a working path to origin sitting next to the dead one.
      git(
        ['config', '--local', '--add', 'remote.origin.pushurl', `${baseUrl}/${WIKI}.wiki.git`],
        dir,
      )
      git(['config', '--local', 'credential.helper', 'store'], dir)

      await workspace.refresh()

      expect(git(['config', '--local', '--get-all', 'remote.origin.pushurl'], dir)).toBe(
        'no-push://write-gate.invalid/the-workspace-holds-no-push-credential\n',
      )
      expect(git(['config', '--local', '--list'], dir)).toContain('credential.helper=\n')
      expect(gitFails(['push', 'origin', 'HEAD:refs/heads/main'], dir)).toContain('no-push')
    })

    // One sentence for all three kinds of collision read as the marker one, and it was wrong for
    // the two that carry no marker: a held-back removal and a restored page look exactly like the
    // wiki's own text, so whoever read "the disagreement left in those pages" went into the file
    // looking for something that is not in it. What is open there is a decision, not an edit.
    it('says one thing about a merged page and another about a held back removal', async () => {
      writeFileSync(join(wikiRepo, 'guidelines', 'node.md'), 'no semicolons\nsingle quotes\n')
      git(['add', '-A'], wikiRepo)
      git(['commit', '-m', 'the wiki edits the page this draft removes'], wikiRepo)
      // Both changed, so git merges and marks it.
      writeFileSync(join(dir, 'memory.md'), 'one\ntwo\nthree\nfive\n')
      // The draft removes a page the wiki has just changed, so the removal is held back.
      rmSync(join(dir, 'guidelines', 'node.md'))

      const conflict = await conflictOf(workspace.refresh())

      expect(conflict.collisions).toEqual([
        { path: 'guidelines/node.md', kind: 'held-back' },
        { path: 'memory.md', kind: 'merged' },
      ])
      // The list a caller already gets is unchanged, so the kinds are an addition rather than a
      // second meaning packed into the paths.
      expect(conflict.paths).toEqual(['guidelines/node.md', 'memory.md'])
      expect(conflict.message).toContain("memory.md carries both versions, with git's conflict")
      expect(conflict.message).toContain('the removal of guidelines/node.md was held back')
      expect(conflict.message).toContain('with no marker either')
      // And the page really does stand there as the wiki has it, which is what the old sentence
      // denied: no marker, and the wiki's own text.
      const held = readFileSync(join(dir, 'guidelines', 'node.md'), 'utf8')
      expect(held).toBe('no semicolons\nsingle quotes\n')
      expect(held).not.toContain('<<<<<<<')
      expect(readFileSync(join(dir, 'memory.md'), 'utf8')).toContain('<<<<<<<')
    })

    it('restores only the page it names, even when that name reads as a pattern', async () => {
      // REPRODUCED with real git: the operand of `checkout <commit> -- <path>` is a PATHSPEC, and
      // `a[1].md` matches `a1.md` as well as itself. The restore below therefore used to revert a
      // page the WIKI had just changed and this draft never touched, silently, in the half of the
      // refresh that writes wiki content back into the tree. `*` and `?` cannot be tested here
      // because Windows refuses them in a file name; a bracket is legal on both platforms.
      writeFileSync(join(wikiRepo, 'a[1].md'), 'bracket page\n')
      writeFileSync(join(wikiRepo, 'a1.md'), 'plain page\n')
      git(['add', '-A'], wikiRepo)
      git(['commit', '-m', 'two pages whose names collide as a pattern'], wikiRepo)
      const workspace = await new GitWorkspacePort(config()).open(WIKI, 'chain-pattern')
      const globDir = join(root, 'chain-pattern')
      writeFileSync(join(globDir, 'a[1].md'), 'the agent edited the bracket page\n')

      // The wiki deletes the page the draft is editing, and edits the one the pattern would sweep
      // up with it.
      rmSync(join(wikiRepo, 'a[1].md'))
      writeFileSync(join(wikiRepo, 'a1.md'), 'the wiki edited the plain page\n')
      git(['add', '-A'], wikiRepo)
      git(['commit', '-m', 'the wiki deletes one page and edits the other'], wikiRepo)

      const conflict = await conflictOf(workspace.refresh())

      expect(conflict.paths).toEqual(['a[1].md'])
      expect(readFileSync(join(globDir, 'a[1].md'), 'utf8')).toBe(
        'the agent edited the bracket page\n',
      )
      // The page nobody in this chain touched still carries what the wiki wrote.
      expect(readFileSync(join(globDir, 'a1.md'), 'utf8')).toBe('the wiki edited the plain page\n')
    })

    it('parks the draft on disk before the reset moves the working tree', async () => {
      // The window this closes: the patch used to be written AFTER the `reset --hard`, so between
      // the two the only copy of the agent work was a string in this process. A crash, an eviction
      // or a full disk there left a workspace reset to the fetched commit with the draft gone,
      // which is the outcome the whole method exists to prevent.
      const parkDir = join(root, 'chain-park')
      const patchFile = join(parkDir, '.git', 'kb-write-reapply.patch')
      let parkedWhenTheTreeMoved: boolean | undefined
      const watching: GitRun = (args, opts) => {
        if (args.includes('reset') && args.includes('--hard')) {
          parkedWhenTheTreeMoved = existsSync(patchFile)
        }
        return runGitProcess(args, opts)
      }
      const workspace = await new GitWorkspacePort(config(), watching).open(WIKI, 'chain-park')
      writeFileSync(join(parkDir, 'new-page.md'), 'work in progress\n')
      writeFileSync(join(wikiRepo, 'memory.md'), 'one\ntwo\nthree\nfour\nfive\n')
      git(['add', '-A'], wikiRepo)
      git(['commit', '-m', 'and again'], wikiRepo)

      await workspace.refresh()

      expect(parkedWhenTheTreeMoved).toBe(true)
      expect(readFileSync(join(parkDir, 'new-page.md'), 'utf8')).toBe('work in progress\n')
      // And it is gone again afterwards: scaffolding under `.git/`, never a page of the draft.
      expect(existsSync(patchFile)).toBe(false)
    })

    it('keeps the re-apply failure as the cause when the rollback fails as well', async () => {
      // Both applies broken through the seam: the three-way re-apply, and the plain apply that
      // puts the draft back. Real git only produces this pair for a patch this unit would not have
      // produced, and what the case is about is which of the two failures a caller gets to read.
      const breaking: GitRun = async (args, opts) => {
        if (subcommandOf(args) === 'apply') {
          throw new Error(
            args.includes('--3way') ? 'the re-apply did not apply' : 'the rollback died too',
          )
        }
        return runGitProcess(args, opts)
      }
      const workspace = await new GitWorkspacePort(config(), breaking).open(WIKI, 'chain-rollback')
      writeFileSync(join(root, 'chain-rollback', 'memory.md'), 'one\ntwo changed\nthree\nfour\n')
      writeFileSync(join(wikiRepo, 'memory.md'), 'one\ntwo\nthree\nfour\nfive\n')
      git(['add', '-A'], wikiRepo)
      git(['commit', '-m', 'and again'], wikiRepo)

      const failure = await workspace.refresh().then(
        () => {
          throw new Error('expected this refresh to fail, and it resolved instead')
        },
        (err: unknown) => err as Error,
      )

      // The rollback failure is the one reported, because the workspace is then neither where the
      // agent left it nor where the refresh wanted it, and that is the worse of the two states.
      expect(failure.message).toContain('the rollback died too')
      // And the failure that made the rollback necessary is not lost, which is what used to happen:
      // without it nobody can tell why the rollback was attempted at all.
      expect(String((failure.cause as Error | undefined)?.message)).toContain(
        'the re-apply did not apply',
      )
    })

    it('fails by name when the remote is gone', async () => {
      rmSync(wikiRepo, { recursive: true, force: true, maxRetries: 3 })
      await expect(workspace.refresh()).rejects.toThrow(/fetch/)
    })
  })

  // A chain's workspace is a directory held by the process that opened it, so a restart leaves a
  // stored draft with no tree to move onto the current wiki. `reopen` builds that tree again from
  // what the store kept: a fresh clone standing on the draft's base with the draft's patch applied,
  // which is exactly the tree the draft was taken from.
  describe('reopen', () => {
    // A draft as a first workspace produced it, before the process that held it went away.
    async function storedDraft(): Promise<{ base: string; patch: string }> {
      const first = await new GitWorkspacePort(config()).open(WIKI, CHAIN)
      writeFileSync(join(workspaceDir(), 'memory.md'), 'one\ntwo\nthree, edited\n')
      writeFileSync(join(workspaceDir(), 'added.md'), 'a page the draft adds\n')
      const material = await first.material()
      return { base: material.base, patch: material.patch }
    }

    it('rebuilds the tree the draft was taken from, over the directory a previous process left', async () => {
      const draft = await storedDraft()
      // The directory of the process that is gone is still on disk, which is the restart case.
      expect(existsSync(workspaceDir())).toBe(true)

      const reopened = await new GitWorkspacePort(config()).reopen(WIKI, CHAIN, draft)

      expect(reopened.chain).toBe(CHAIN)
      expect(reopened.root).toBe(resolve(workspaceDir()))
      expect(reopened.base).toBe(draft.base)
      const material = await reopened.material()
      expect(material).toMatchObject({ base: draft.base, patch: draft.patch })
    })

    it('stands on the draft base, so a refresh moves the draft onto a wiki that moved since', async () => {
      const draft = await storedDraft()
      writeFileSync(join(wikiRepo, 'other.md'), 'somebody else wrote this\n')
      git(['add', '-A'], wikiRepo)
      git(['commit', '-m', 'the wiki moved'], wikiRepo)
      const movedHead = git(['rev-parse', 'HEAD'], wikiRepo).trim()

      const reopened = await new GitWorkspacePort(config()).reopen(WIKI, CHAIN, draft)
      await expect(reopened.refresh()).resolves.toEqual({ head: movedHead })

      const material = await reopened.material()
      expect(material.base).toBe(movedHead)
      expect(readFileSync(join(workspaceDir(), 'memory.md'), 'utf8')).toBe(
        'one\ntwo\nthree, edited\n',
      )
      expect(readFileSync(join(workspaceDir(), 'other.md'), 'utf8')).toBe(
        'somebody else wrote this\n',
      )
      expect(readFileSync(join(workspaceDir(), 'added.md'), 'utf8')).toBe('a page the draft adds\n')
    })

    it('holds no path to origin afterwards, like a workspace it opened', async () => {
      const draft = await storedDraft()
      await new GitWorkspacePort(config()).reopen(WIKI, CHAIN, draft)
      for (const file of filesUnder(workspaceDir())) {
        expect(readFileSync(file, 'utf8')).not.toContain(TOKEN)
      }
      expect(
        git(['config', '--local', '--get', 'remote.origin.pushurl'], workspaceDir()).trim(),
      ).toBe('no-push://write-gate.invalid/the-workspace-holds-no-push-credential')
    })

    it('refuses a base that is not a commit id, before anything is removed or cloned', async () => {
      const draft = await storedDraft()
      await expect(
        new GitWorkspacePort(config()).reopen(WIKI, CHAIN, { ...draft, base: '--upload-pack=x' }),
      ).rejects.toThrow(/base/)
      // The directory the earlier process left is untouched by a refused call.
      expect(readFileSync(join(workspaceDir(), 'added.md'), 'utf8')).toBe('a page the draft adds\n')
    })

    it('refuses an unsafe chain name, as open does', async () => {
      await expect(
        new GitWorkspacePort(config()).reopen(WIKI, '../escape', { base: originHead, patch: '' }),
      ).rejects.toBeInstanceOf(UnsafeWorkspaceNameError)
    })
  })

  // The reaper removes a clone nobody touched for two days, whether a chain still holds it or not,
  // and a held station 6 draft waits for weeks. A refresh in a directory that is gone is not a git
  // failure to report as one: it is a workspace that has to be built again, and it says so by name.
  describe('a workspace whose directory is gone', () => {
    it('reports a refresh in a removed directory as the directory missing, not as a git failure', async () => {
      const workspace = await new GitWorkspacePort(config()).open(WIKI, CHAIN)
      rmSync(workspaceDir(), { recursive: true, force: true, maxRetries: 3 })

      await expect(workspace.refresh()).rejects.toBeInstanceOf(WorkspaceDirectoryMissingError)
    })

    // A force-push to the wiki can take the commit a stored draft was taken against out of the
    // branch. The tree cannot be built again then, and that is a fact to answer, not a crash.
    it('refuses to rebuild on a base the wiki no longer has, and leaves no directory behind', async () => {
      const first = await new GitWorkspacePort(config()).open(WIKI, CHAIN)
      writeFileSync(join(workspaceDir(), 'memory.md'), 'one\ntwo\nthree, edited\n')
      const draft = await first.material()
      // The wiki's history is rewritten: `main` now starts at a new root commit.
      git(['checkout', '--orphan', 'rewritten'], wikiRepo)
      git(['commit', '-m', 'history rewritten'], wikiRepo)
      git(['branch', '-D', 'main'], wikiRepo)
      git(['branch', '-m', 'main'], wikiRepo)

      await expect(
        new GitWorkspacePort(config()).reopen(WIKI, CHAIN, {
          base: draft.base,
          patch: draft.patch,
        }),
      ).rejects.toBeInstanceOf(DraftBaseUnreachableError)
      expect(existsSync(workspaceDir())).toBe(false)
    })
  })

  describe('dispose', () => {
    it('removes the workspace directory', async () => {
      const workspace = await new GitWorkspacePort(config()).open(WIKI, CHAIN)
      expect(existsSync(workspaceDir())).toBe(true)

      await workspace.dispose()

      expect(existsSync(workspaceDir())).toBe(false)
      // The root the server owns stays: it holds the other chains.
      expect(existsSync(root)).toBe(true)
    })

    it('resolves a second time, on a directory that is already gone', async () => {
      const workspace = await new GitWorkspacePort(config()).open(WIKI, CHAIN)

      await workspace.dispose()
      // Idempotent because `UC-KNOW-10` ends the life of a draft nobody authorizes and `WP-40.5`
      // decides when: a second collection, or one after an operator cleared the disk, must not turn
      // into an error somebody has to handle.
      await expect(workspace.dispose()).resolves.toBeUndefined()
    })

    it('resolves when the directory was removed underneath it', async () => {
      const workspace = await new GitWorkspacePort(config()).open(WIKI, CHAIN)
      rmSync(workspaceDir(), { recursive: true, force: true, maxRetries: 3 })

      await expect(workspace.dispose()).resolves.toBeUndefined()
    })

    it('frees the chain, so the same chain can be opened again', async () => {
      const port = new GitWorkspacePort(config())
      const workspace = await port.open(WIKI, CHAIN)
      await workspace.dispose()

      await expect(port.open(WIKI, CHAIN)).resolves.toMatchObject({ chain: CHAIN })
    })
  })
})
