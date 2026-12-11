import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gitCallEnv, gitChildEnv, runBoundedGit } from '../../../../core/kb/write/git-run'
import { mask } from '../mask'
import { ExtPortError, type RawResponse } from '../types'

// The backend's own git, for the two pushes EXT does under the gitlab-git bot identity (EXT §4.6,
// G-EXT-1): bounded (runBoundedGit), credential in a scoped extraheader env, never in argv or URL.

export interface GitOpsConfig {
  baseUrl: string
  token: string
  botName: string
  botEmail: string
}

export type GitRunner = typeof runBoundedGit

// Trailer keys only the server writes. A Unit branch commit carrying one is refused (K-130).
export const SERVER_TRAILERS = ['Wb-Run', 'Wb-Station', 'Wb-Plan', 'AI-Contribution']

export class GitOps {
  constructor(
    private readonly cfg: GitOpsConfig,
    private readonly run: GitRunner = runBoundedGit,
  ) {}

  remote(project: string): string {
    return `${this.cfg.baseUrl}/${project}.git`
  }

  async withScratch<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), 'wb-ext-git-'))
    try {
      await this.git(dir, ['init', '--bare', '-q'])
      return await fn(dir)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  async git(
    dir: string,
    args: string[],
    opts: {
      network?: boolean
      signal?: AbortSignal
      input?: string
      latin1?: boolean
      env?: NodeJS.ProcessEnv
    } = {},
  ): Promise<string> {
    const env = gitChildEnv({
      ...(opts.network
        ? gitCallEnv({ baseUrl: this.cfg.baseUrl, token: this.cfg.token }, true)
        : {}),
      ...opts.env,
    })
    const { stdout } = await this.run(args, {
      cwd: dir,
      env,
      timeoutMs: opts.network ? 60_000 : 15_000,
      what: args[0],
      maxBuffer: 256 * 1024 * 1024,
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.input !== undefined ? { input: opts.input } : {}),
      ...(opts.latin1 ? { encoding: 'latin1' as const } : {}),
    })
    return stdout
  }

  async writeFile(dir: string, name: string, data: Uint8Array): Promise<string> {
    const p = join(dir, name)
    await writeFile(p, data)
    return p
  }

  async remoteHead(
    dir: string,
    project: string,
    branch: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const out = await this.git(dir, ['ls-remote', this.remote(project), `refs/heads/${branch}`], {
      network: true,
      signal,
    })
    return out.split(/\s+/)[0] ?? ''
  }

  async defaultBranch(dir: string, project: string, signal?: AbortSignal): Promise<string> {
    const out = await this.git(dir, ['ls-remote', '--symref', this.remote(project), 'HEAD'], {
      network: true,
      signal,
    })
    const m = /^ref:\s+refs\/heads\/(\S+)\s+HEAD/m.exec(out)
    if (!m) throw new ExtPortError('core/external:malformed', `${project} has no default branch`)
    return m[1]
  }

  // Deterministic rewrite (same input → same sha): tree kept, author = committer = bot, both dates =
  // the original author date, agent trailers removed, server trailers appended.
  async rewrite(
    dir: string,
    base: string,
    head: string,
    trailers: Record<string, string>,
  ): Promise<string> {
    const list = (
      await this.git(dir, ['rev-list', '--reverse', '--topo-order', `${base}..${head}`])
    )
      .split('\n')
      .filter(Boolean)
    let parent = base
    const block = Object.entries(trailers)
      .map(([k, v]) => `${k}: ${v}`)
      .join('\n')
    for (const c of list) {
      const tree = (await this.git(dir, ['rev-parse', `${c}^{tree}`])).trim()
      const msg = await this.git(dir, ['log', '-1', '--format=%B', c])
      const date = (await this.git(dir, ['log', '-1', '--format=%aI', c])).trim()
      const body = stripTrailers(msg)
      const message = block ? `${body}\n\n${block}\n` : `${body}\n`
      parent = (
        await this.git(dir, ['commit-tree', tree, '-p', parent, '-F', '-'], {
          input: message,
          env: {
            GIT_AUTHOR_NAME: this.cfg.botName,
            GIT_AUTHOR_EMAIL: this.cfg.botEmail,
            GIT_AUTHOR_DATE: date,
            GIT_COMMITTER_NAME: this.cfg.botName,
            GIT_COMMITTER_EMAIL: this.cfg.botEmail,
            GIT_COMMITTER_DATE: date,
          },
        })
      ).trim()
    }
    return parent
  }

  // force-with-lease push; `expect` '' = the branch must not exist. 'stale' = the lease did not hold.
  async push(
    dir: string,
    project: string,
    sha: string,
    branch: string,
    expect: string,
    signal?: AbortSignal,
  ): Promise<'pushed' | 'stale'> {
    try {
      await this.git(
        dir,
        [
          'push',
          '--porcelain',
          this.remote(project),
          `${sha}:refs/heads/${branch}`,
          `--force-with-lease=refs/heads/${branch}:${expect}`,
        ],
        { network: true, signal },
      )
      return 'pushed'
    } catch (err) {
      if (/stale info|\[rejected\]|fetch first|non-fast-forward/i.test(textOf(err))) return 'stale'
      throw err
    }
  }
}

export function stripTrailers(message: string): string {
  const paras = message.trimEnd().split(/\n\s*\n/)
  const last = paras[paras.length - 1] ?? ''
  const lines = last.split('\n').filter((l) => l.trim())
  if (
    paras.length > 1 &&
    lines.length > 0 &&
    lines.every((l) => /^[A-Za-z][A-Za-z0-9-]*:\s/.test(l))
  )
    paras.pop()
  return paras.join('\n\n').trimEnd()
}

export function trailerKeys(message: string): string[] {
  const paras = message.trimEnd().split(/\n\s*\n/)
  if (paras.length < 2) return []
  return (paras[paras.length - 1] ?? '')
    .split('\n')
    .map((l) => /^([A-Za-z][A-Za-z0-9-]*):\s/.exec(l)?.[1])
    .filter((k): k is string => !!k)
}

function textOf(err: unknown): string {
  const e = err as { stderr?: unknown; message?: unknown }
  return `${typeof e?.stderr === 'string' ? e.stderr : ''} ${typeof e?.message === 'string' ? e.message : String(err)}`
}

// A failed git call as the wrapper understands it: auth → 401/403 status, hook → hook-rejected,
// connection/5xx → a transport error (refused flagged), anything else → malformed.
export function gitFailure(err: unknown): RawResponse<never> {
  const t = textOf(err)
  if (/pre-receive hook declined|remote rejected|GL-HOOK-ERR/i.test(t)) {
    throw new ExtPortError('core/external:hook-rejected', mask(t.slice(0, 500)))
  }
  const http = /returned error: (\d{3})|HTTP (\d{3})/i.exec(t)
  const status = http
    ? Number(http[1] ?? http[2])
    : /Authentication failed|could not read Username/i.test(t)
      ? 401
      : undefined
  if (status === 401 || status === 403 || status === 404)
    return { ok: false, status, error: mask(t.slice(0, 500)) }
  if (
    (status && status >= 500) ||
    /Could not resolve host|Connection refused|timed out|Failed to connect|Connection reset|early EOF/i.test(
      t,
    )
  ) {
    const e = new Error(mask(t.slice(0, 500))) as Error & { code?: string }
    if (/Connection refused|Failed to connect/i.test(t)) e.code = 'ECONNREFUSED'
    throw e
  }
  if (/timed out after|TimeoutError/i.test(t)) {
    const e = new Error('git timed out')
    e.name = 'TimeoutError'
    throw e
  }
  throw new ExtPortError('core/external:malformed', mask(t.slice(0, 500)))
}
