import { isIP } from 'node:net'
import { lookup } from 'node:dns/promises'
import type { Pool } from 'pg'
import type { ClusterPort, ExecStream } from '../../edges/ext/ports/cluster/cluster.port'
import type { CapConfig } from './cap.config'
import type { DebugTerminalPort, TerminalStream, TerminalTarget } from './cap.types'

// DebugTerminalPort (CAP §2, K-097, F-089): transport only; HAC checks the AccountRole and records
// the stream (D-13.5). A failure here goes back to HAC's caller only: no Workspace failure reason,
// no oob, no Attempt/Run state (inv 15).

// Loopback and link-local, checked after DNS resolution (K-097).
export function forbiddenAddress(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^::ffff:/, '')
  if (isIP(v) === 4) {
    const [a, b] = v.split('.').map(Number)
    return a === 127 || (a === 169 && b === 254) || a === 0
  }
  return v === '::1' || v === '::' || /^fe[89ab][0-9a-f]:/.test(v)
}

export class DebugTerminalService implements DebugTerminalPort {
  private readonly open_ = new Map<
    string,
    Set<{ sock: ExecStream; end: (why: 'released' | 'actor' | 'error') => void }>
  >()

  constructor(
    private readonly pool: Pool,
    private readonly cluster: ClusterPort,
    private readonly cfg: CapConfig,
    private readonly resolve: (host: string) => Promise<string[]> = async (h) =>
      (await lookup(h, { all: true })).map((a) => a.address),
  ) {}

  async checkTarget(target: TerminalTarget): Promise<void> {
    if (target.kind === 'workspace') return
    const allowed = this.cfg.terminal.sshAllow.some(
      (a) => a === target.host || a === `${target.host}:${target.port}`,
    )
    if (!allowed) throw new Error(`ssh target ${target.host} is not in terminal.sshAllow`)
    if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535)
      throw new Error('invalid ssh port')
    const ips = await this.resolve(target.host)
    if (ips.length === 0 || ips.some(forbiddenAddress))
      throw new Error(`ssh target ${target.host} resolves to a loopback or link-local address`)
  }

  async open(
    workspaceId: string,
    target: TerminalTarget,
    _actor: { accountId: string },
  ): Promise<TerminalStream> {
    const { rows } = await this.pool.query<{
      name: string
      state: string
      kind: string
      attempt_id: string | null
      impl: string
    }>(`select name, state, kind, attempt_id, impl from workspace where id = $1`, [workspaceId])
    const ws = rows[0]
    if (!ws || ws.state !== 'ready' || ws.impl !== 'pod')
      throw new Error('terminal: Workspace is not a ready Pod')
    if (ws.kind === 'attempt' && ws.attempt_id) {
      const hasView = (
        await this.pool.query<{ v: string | null }>(
          `select to_regclass('vex_attempt_view')::text as v`,
        )
      ).rows[0].v
      if (!hasView)
        throw new Error('terminal: Visit lease cannot be checked (vex_attempt_view missing)')
      const lease = await this.pool.query(
        `select 1 from vex_attempt_view where attempt_id = $1 and lease_holder is not null`,
        [ws.attempt_id],
      )
      if ((lease.rowCount ?? 0) === 0) throw new Error('terminal: no live Visit lease')
    }
    await this.checkTarget(target)
    // An Attempt Pod's shell runs as the Agent uid (the worktree is the Agent's; /harness/token stays the
    // runner's alone, D-13.1): what a human types there has no more rights than the Agent had.
    const agentShell = [
      'setpriv',
      `--reuid=${this.cfg.runner.uid}`,
      `--regid=${this.cfg.runner.gid}`,
      '--clear-groups',
      'env',
      'HOME=/home/agent',
      'sh',
    ]
    const cmd =
      target.kind === 'ssh'
        ? ['ssh', '-p', String(target.port), '--', target.host]
        : ws.kind === 'attempt'
          ? agentShell
          : ['sh']
    const r = await this.cluster.exec(this.cfg.namespace, ws.name, cmd, {
      correlation: { podName: ws.name },
    })
    if (!r.ok) throw new Error(`terminal: exec failed (${r.reason})`)
    const sock = r.value
    let resolveClosed!: (v: 'released' | 'actor' | 'error') => void
    const closed = new Promise<'released' | 'actor' | 'error'>((res) => (resolveClosed = res))
    let settled = false
    const set = this.open_.get(workspaceId) ?? new Set()
    this.open_.set(workspaceId, set)
    const entry = {
      sock,
      end: (why: 'released' | 'actor' | 'error') => {
        if (settled) return
        settled = true
        set.delete(entry)
        resolveClosed(why)
        sock.close()
      },
    }
    set.add(entry)
    const stdout = new ReadableStream<Uint8Array>({
      start(controller) {
        sock.onFrame((f) => {
          if (!settled && (f[0] === 1 || f[0] === 2))
            controller.enqueue(new Uint8Array(f.subarray(1)))
        })
        sock.onClose(() => {
          entry.end('actor')
          try {
            controller.close()
          } catch {
            // already closed
          }
        })
        sock.onError(() => entry.end('error'))
      },
    })
    const stdin = new WritableStream<Uint8Array>({
      write(chunk) {
        sock.send(0, Buffer.from(chunk))
      },
      close() {
        entry.end('actor')
      },
    })
    return { stdin, stdout, closed }
  }

  // Called by release before the Workspace is deleted (K-097).
  async closeAllFor(workspaceId: string): Promise<void> {
    for (const e of [...(this.open_.get(workspaceId) ?? [])]) e.end('released')
    this.open_.delete(workspaceId)
  }
}
