import type { ConnectionProfile } from './connection-profile'

// Audit-record shaping for the SSH lifecycle (DESIGN-0022 §Backend "audit ssh.connect | ssh.exec |
// ssh.close — actor, action, target host, timestamp, outcome"). Pure: turns a profile + an outcome
// into the `target` string and the non-secret `detail` payload that rides the REQ-0021 audit record.
//
// **A credential is never shaped in** — only the host, port and (least-privilege) ssh user. The
// semantic SSH outcome (`ok | refused | closed | over-limit`) lives in `detail.sshOutcome` because the
// shared `AuditOutcome` enum is ok|denied|error; the governance envelope still stamps that top-level.

export type SshOutcome = 'ok' | 'refused' | 'closed' | 'over-limit'

export interface SshAuditShape {
  target: string // "host:port" — the server, never a credential
  detail: Record<string, unknown>
}

export function shapeSshAudit(
  profile: Pick<ConnectionProfile, 'host' | 'port' | 'sshUser'>,
  outcome: SshOutcome,
  extra?: { reason?: string; command?: string },
): SshAuditShape {
  const detail: Record<string, unknown> = {
    sshOutcome: outcome,
    host: profile.host,
    port: profile.port,
    sshUser: profile.sshUser,
  }
  if (extra?.reason !== undefined) {
    detail.reason = extra.reason
  }
  if (extra?.command !== undefined) {
    // Best-effort command marker only (DESIGN-0022 §Alternatives — a raw PTY is a byte stream, not
    // discrete commands; full per-command audit is host-side auditd, behind the seam).
    detail.command = extra.command
  }
  // An IPv6 literal is bracketed (RFC 3986), else `::1` + 22 would read as `::1:22`.
  const host = profile.host.includes(':') ? `[${profile.host}]` : profile.host
  return { target: `${host}:${profile.port}`, detail }
}
