import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, join } from 'node:path'
import { harnessChildEnv } from '../kb/write/git-run'
import { isolatedGitEnv } from './git-fixture'
import { tempDir } from './temp-dir'

// TEST HELPER. A git repository served over git's dumb HTTP protocol by a server that DEMANDS a
// credential the way GitLab does (401 plus a Basic challenge until `oauth2:<password>` arrives).
// A clone through it only succeeds when git really obtained the password, which a clone from a
// local path can never show: git asks no credential helper for a path.
export interface GitAuthServer {
  // `http://127.0.0.1:<port>`, no trailing slash.
  origin: string
  // The clone URL of the served project.
  url: string
  root: string
  close(): Promise<void>
}

// Through the backend's child-env allowlist like every other spawn under backend/src. The host's git
// config layers are switched off on top of that: a fixture repository must not pick up a developer's
// `user.name`, `commit.gpgsign` or hooks path.
const gitWith =
  (env: NodeJS.ProcessEnv) =>
  (args: string[]): string =>
    execFileSync('git', args, { stdio: 'pipe', env }).toString()

export async function startGitAuthServer(opts: {
  password: string
  projectPath?: string
  branch?: string
}): Promise<GitAuthServer> {
  const projectPath = opts.projectPath ?? 'p'
  const branch = opts.branch ?? 'develop'
  const { GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM } = isolatedGitEnv()
  const git = gitWith({ ...harnessChildEnv(), GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM })
  const root = tempDir('git-auth-server-')
  const source = join(root, 'source')
  git(['init', '--initial-branch', branch, source])
  git(['-C', source, 'config', 'user.email', 'fixture@example.com'])
  git(['-C', source, 'config', 'user.name', 'Fixture'])
  writeFileSync(join(source, 'README.md'), 'base\n')
  git(['-C', source, 'add', '-A'])
  git(['-C', source, 'commit', '-m', 'chore: base'])
  const bare = join(root, 'served', `${projectPath}.git`)
  mkdirSync(dirname(bare), { recursive: true })
  git(['clone', '--bare', source, bare])
  git(['-C', bare, 'update-server-info'])

  const expected = `Basic ${Buffer.from(`oauth2:${opts.password}`).toString('base64')}`
  const server: Server = createServer((req, res) => {
    if (req.headers.authorization !== expected) {
      res.statusCode = 401
      res.setHeader('WWW-Authenticate', 'Basic realm="test"')
      res.end()
      return
    }
    const path = join(root, 'served', decodeURIComponent((req.url ?? '/').split('?')[0]))
    try {
      res.end(readFileSync(path))
    } catch {
      res.statusCode = 404
      res.end()
    }
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return {
    origin,
    url: `${origin}/${projectPath}.git`,
    root,
    close: async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    },
  }
}

// Every file under `dir` whose bytes contain `needle`.
export function filesHolding(dir: string, needle: string): string[] {
  const hits: string[] = []
  for (const name of readdirSync(dir)) {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) hits.push(...filesHolding(path, needle))
    else if (readFileSync(path).includes(needle)) hits.push(path)
  }
  return hits
}
