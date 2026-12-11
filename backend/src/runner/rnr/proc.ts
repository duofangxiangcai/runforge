import { spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'

export interface RunOpts {
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  stdin?: string
  uid?: number
  gid?: number
  maxBytes?: number // per stream; the tail is kept
}
export interface RunOut {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
  timedOut: boolean
  spawnError?: string
}

/** Runs a command to completion. Never throws: a spawn failure comes back as `spawnError`. */
export function run(cmd: string, args: readonly string[], opts: RunOpts = {}): Promise<RunOut> {
  const max = opts.maxBytes ?? 8 * 1024 * 1024
  return new Promise((resolve) => {
    let out = ''
    let err = ''
    let timedOut = false
    const keep = (acc: string, chunk: Buffer) => {
      const s = acc + chunk.toString('utf8')
      return s.length > max ? s.slice(s.length - max) : s
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        uid: opts.uid,
        gid: opts.gid,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (e) {
      resolve({ code: null, signal: null, stdout: '', stderr: '', timedOut, spawnError: String(e) })
      return
    }
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true
          child.kill('SIGKILL')
        }, opts.timeoutMs)
      : null
    child.stdout?.on('data', (c: Buffer) => (out = keep(out, c)))
    child.stderr?.on('data', (c: Buffer) => (err = keep(err, c)))
    child.on('error', (e) => {
      if (timer) clearTimeout(timer)
      resolve({
        code: null,
        signal: null,
        stdout: out,
        stderr: err,
        timedOut,
        spawnError: String(e),
      })
    })
    child.on('close', (code, signal) => {
      if (timer) clearTimeout(timer)
      resolve({ code, signal, stdout: out, stderr: err, timedOut })
    })
    child.stdin?.on('error', () => undefined)
    child.stdin?.end(opts.stdin ?? '')
  })
}

/** The Agent uid (RNR inv 5) with its home: everything Agent-controlled is touched with these rights only. */
export interface AgentIds {
  uid: number
  gid: number
  home: string
}

const AS_AGENT_MAX = 1024 * 1024 * 1024

/**
 * Reads a file the Agent could have planted or swapped (journal, deliverables, outputs, bundles) with the
 * Agent uid's rights: a symlink to /harness/token reads as EACCES, never as the token (D-13.1).
 */
export async function readAs(path: string, ids?: AgentIds): Promise<Buffer> {
  if (!ids) return readFileSync(path)
  const r = await run('base64', ['-w0', path], {
    uid: ids.uid,
    gid: ids.gid,
    maxBytes: AS_AGENT_MAX,
    env: { PATH: '/usr/bin:/bin' },
  })
  if (r.code !== 0)
    throw new Error(`read ${path} as agent: ${(r.spawnError ?? r.stderr).trim().slice(-200)}`)
  return Buffer.from(r.stdout, 'base64')
}

/** Writes into Agent-owned places (worktree, home) as the Agent uid, so a planted symlink leads nowhere. */
export async function writeAs(
  path: string,
  content: string | Buffer,
  ids?: AgentIds,
): Promise<void> {
  const script = 'mkdir -p "$(dirname "$1")" && base64 -d > "$1"'
  const r = await run('sh', ['-c', script, 'sh', path], {
    ...(ids ? { uid: ids.uid, gid: ids.gid } : {}),
    stdin: Buffer.from(content).toString('base64'),
    env: { PATH: '/usr/bin:/bin' },
  })
  if (r.code !== 0)
    throw new Error(`write ${path}: ${(r.spawnError ?? r.stderr).trim().slice(-200)}`)
}

/** Regular files under `dir` (symlinks are never followed, not even `dir` itself), listed as the Agent uid. */
export async function filesAs(dir: string, ids?: AgentIds): Promise<string[]> {
  const r = await run('find', ['-P', dir, '-type', 'f', '-print0'], {
    ...(ids ? { uid: ids.uid, gid: ids.gid } : {}),
    env: { PATH: '/usr/bin:/bin' },
  })
  return r.stdout.split('\0').filter(Boolean) // unreadable subtrees are just absent
}
