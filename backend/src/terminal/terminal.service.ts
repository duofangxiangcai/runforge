import { BadRequestException, ForbiddenException, Injectable, Inject } from '@nestjs/common'
import { AuditStore } from '../core/audit/audit.store'
import { GovernanceService } from '../core/governance/governance.service'
import type { Identity } from '../core/governance/identity'
import { parseEnvNumber } from '../core/util/env-number'
import { errorMessage } from '../core/util/error-message'
import { CredentialStore, TerminalCredential } from './credential-store'
import type { ConnectionProfile } from './connection-profile'
import { TargetRefusedError } from './target-policy'
import { ProfileValidationError, validateProfileInput } from './connection-profile'
import { ProfileStore } from './profile-store'
import { canOpenSession, DEFAULT_GLOBAL_CAP, DEFAULT_PER_USER_LIMIT } from './session-limits'
import type { SessionLimits } from './session-limits'
import { shapeSshAudit } from './ssh-audit'
import { HostKeyMismatchError, SSH_PROXY } from './ssh-proxy.port'
import type { SshProxyPort } from './ssh-proxy.port'
import type { SshChannel } from './ssh-channel'

// Outcome surfaced to the client when a session may not open (no credential ever leaks).
export class SessionLimitError extends ForbiddenException {}
export class HostKeyRefusedError extends ForbiddenException {}

export interface OpenSessionResult {
  sessionId: string
  profileId: string
  banner: string
}

interface ActiveSession {
  owner: string
  profile: ConnectionProfile
  channel: SshChannel
}

// DESIGN-0022 leaves the bounds to ops, so they are read from the environment; an unset or
// malformed value keeps the default rather than failing boot.
export function sessionLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): SessionLimits {
  const rules = { integer: true, min: 1 }
  return {
    perUserLimit: parseEnvNumber(
      env.TERMINAL_SESSION_PER_USER_LIMIT,
      DEFAULT_PER_USER_LIMIT,
      rules,
    ),
    globalCap: parseEnvNumber(env.TERMINAL_SESSION_GLOBAL_CAP, DEFAULT_GLOBAL_CAP, rules),
  }
}

// The terminal service — the governance spine for connection profiles + real SSH sessions
// (DESIGN-0022 §Proposed design). Profile CRUD + credential custody ride `GovernanceService.govern()`
// (bounded writes, audited); session connect/close are audited via the shared REQ-0021 feed with the
// host (never a credential) as the target. **Real actions are human-channel only** — an agent-driven
// identity (`via: 'agent'`) is refused before anything happens (DESIGN-0022 §Risks "never `ai-auto`").
@Injectable()
export class TerminalService {
  private readonly active = new Map<string, ActiveSession>()
  // Owners of opens that passed the limit check and are still connecting. They count against the
  // limits, or concurrent opens would all pass the check on the same stale count.
  private readonly opening: string[] = []
  private readonly limits: SessionLimits = sessionLimitsFromEnv()

  constructor(
    private readonly profiles: ProfileStore,
    private readonly credentials: CredentialStore,
    private readonly gov: GovernanceService,
    private readonly audit: AuditStore,
    @Inject(SSH_PROXY) private readonly proxy: SshProxyPort,
  ) {}

  // --- Profile CRUD (owner-scoped, governed) -------------------------------------------------

  listProfiles(identity: Identity): Promise<ConnectionProfile[]> {
    return this.gov.govern({ identity, action: 'terminal.profile.list' }, () =>
      this.profiles.list(identity.username),
    )
  }

  // Validate a profile body, mapping the pure validator's error to a 400 (an inlined credential or a
  // malformed field is the client's fault, not a server error).
  private validate(body: unknown) {
    try {
      return validateProfileInput(body)
    } catch (err) {
      if (err instanceof ProfileValidationError) {
        throw new BadRequestException(err.message)
      }
      throw err
    }
  }

  async createProfile(identity: Identity, body: unknown, now: string): Promise<ConnectionProfile> {
    const input = this.validate(body) // refuses any inlined credential
    return this.gov.govern(
      { identity, action: 'terminal.profile.create', write: true, target: input.host },
      () => this.profiles.create(identity.username, input, now),
    )
  }

  async updateProfile(
    identity: Identity,
    id: string,
    body: unknown,
    now: string,
  ): Promise<ConnectionProfile> {
    const input = this.validate(body)
    return this.gov.govern(
      { identity, action: 'terminal.profile.update', write: true, target: id },
      () => this.profiles.update(identity.username, id, input, now),
    )
  }

  removeProfile(identity: Identity, id: string): Promise<void> {
    // Deleting your own local connection config — audited, but not a federated-backend write, so it is
    // not on the bounded-write allow-list (the owner-scoped store is the guard).
    return this.gov.govern({ identity, action: 'terminal.profile.delete', target: id }, () =>
      this.profiles.remove(identity.username, id),
    )
  }

  // --- Credential custody (governed write into the secret store) -----------------------------

  // Store a credential out-of-band and yield its opaque `authRef` (DESIGN-0022 §ConnectionSettings
  // "store credential action that writes to the secret store and yields an authRef"). The secret is
  // never persisted on a profile, returned, or audited — only the (non-secret) authRef is.
  async storeCredential(
    identity: Identity,
    authRef: string,
    secret: TerminalCredential,
    now: string,
  ): Promise<{ authRef: string }> {
    this.assertHumanChannel(identity)
    if (!authRef.trim()) {
      throw new ForbiddenException('authRef is required')
    }
    return this.gov.govern(
      { identity, action: 'terminal.credential.store', write: true, target: authRef },
      async () => {
        await this.credentials.provide(authRef, identity.username, secret, now)
        return { authRef }
      },
    )
  }

  // --- SSH session lifecycle (human-channel only, audited) -----------------------------------

  async openSession(identity: Identity, profileId: string): Promise<OpenSessionResult> {
    this.assertHumanChannel(identity)
    const profile = await this.profiles.get(identity.username, profileId) // owner-scoped or 404

    const activeForOwner =
      [...this.active.values()].filter((s) => s.owner === identity.username).length +
      this.opening.filter((owner) => owner === identity.username).length
    const decision = canOpenSession(
      this.active.size + this.opening.length,
      activeForOwner,
      this.limits,
    )
    if (!decision.allowed) {
      this.auditSsh(identity, profile, 'ssh.connect', 'over-limit', { reason: decision.reason })
      throw new SessionLimitError(
        decision.reason === 'global-cap'
          ? 'The terminal proxy is at its global session capacity; try again shortly'
          : 'You have reached your concurrent-session limit',
      )
    }

    // Resolve the credential by reference, server-side only — it is used to authenticate and never
    // returned to the client (DESIGN-0022 §Risks "credential exposure"). Owner-scoped: a profile
    // pointed at another user's authRef (however it got there) must not open a session with their
    // credential — resolve() returns undefined for a wrong-owner authRef, which becomes the 403
    // below. That does still distinguish "unknown authRef" from "not yours": an authRef nothing
    // ever provisioned throws instead (credential-store.ts's resolve()), which is a separate,
    // undecided question rather than something this line's behaviour claims to close.
    this.opening.push(identity.username)
    try {
      const credential = await this.credentials.resolve(profile.authRef, identity.username)
      if (!credential) {
        throw new ForbiddenException(
          `Forbidden: authRef ${profile.authRef} is not owned by ${identity.username}`,
        )
      }

      const result = await this.proxy.open(profile, credential)
      this.active.set(result.sessionId, {
        owner: identity.username,
        profile,
        channel: result.channel,
      })
      this.auditSsh(identity, profile, 'ssh.connect', 'ok', { reason: `hostKey=${result.hostKey}` })
      return { sessionId: result.sessionId, profileId, banner: result.banner }
    } catch (err) {
      // Every refused connect is on the audit feed, not only the host-key mismatch.
      this.auditSsh(identity, profile, 'ssh.connect', 'refused', {
        reason: errorMessage(err),
      })
      if (err instanceof TargetRefusedError) throw new ForbiddenException(err.message)
      if (err instanceof HostKeyMismatchError) {
        throw new HostKeyRefusedError(`Host key mismatch — refusing to connect: ${err.message}`)
      }
      throw err
    } finally {
      this.opening.splice(this.opening.indexOf(identity.username), 1)
    }
  }

  // Human-channel only, like `openSession`. The owner check below does NOT cover this: per
  // DESIGN-0014-A the agent acts UNDER the user's identity, so an agent-driven principal carries the
  // same `username` and passes it. Tearing a live human terminal down is a real terminal action.
  //
  // Safe for the gateway's teardown paths: `terminal.gateway.ts` closes 4403 on an agent identity
  // before it ever opens a session, so the identity its `teardown` closes with is always a human
  // one. The HTTP route (`terminal.controller.ts`) is the caller this now refuses, and refusing it
  // is the point — it is a user-initiated close, not a cleanup path.
  async closeSession(identity: Identity, sessionId: string): Promise<void> {
    this.assertHumanChannel(identity)
    const session = this.active.get(sessionId)
    // Only the owner may close their session; an unknown/foreign id is a silent no-op (no leak).
    if (session?.owner !== identity.username) {
      return
    }
    // A failed dispose still frees the slot: the entry would otherwise count against the limits and
    // stay reachable through takeChannel for good.
    try {
      await this.proxy.close(sessionId)
    } finally {
      this.active.delete(sessionId)
      this.auditSsh(identity, session.profile, 'ssh.close', 'closed')
    }
  }

  activeCount(): number {
    return this.active.size
  }

  // The gateway fetches the live channel for a session it just opened (owner-scoped). Returns
  // undefined for an unknown/foreign session id (no existence leak across owners).
  //
  // Human-channel only, for the same reason as `closeSession`: the owner check is satisfied by an
  // agent-driven principal acting under the user's own identity, and handing it the live `SshChannel`
  // would give it a real, unattended terminal.
  takeChannel(identity: Identity, sessionId: string): SshChannel | undefined {
    this.assertHumanChannel(identity)
    const s = this.active.get(sessionId)
    if (s?.owner !== identity.username) return undefined
    return s.channel
  }

  // --- internals -----------------------------------------------------------------------------

  private assertHumanChannel(identity: Identity): void {
    if (identity.via === 'agent') {
      throw new ForbiddenException(
        'Real terminal actions are human-channel only and can never run ai-auto',
      )
    }
  }

  private auditSsh(
    identity: Identity,
    profile: ConnectionProfile,
    action: 'ssh.connect' | 'ssh.close',
    outcome: 'ok' | 'refused' | 'closed' | 'over-limit',
    extra?: { reason?: string },
  ): void {
    const { target, detail } = shapeSshAudit(profile, outcome, extra)
    this.audit.append({
      actor: identity.username,
      action,
      target,
      outcome: outcome === 'ok' || outcome === 'closed' ? 'ok' : 'denied',
      axis: 'connector',
      detail,
    })
  }
}
