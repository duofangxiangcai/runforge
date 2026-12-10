import { ForbiddenException, Injectable, InternalServerErrorException } from '@nestjs/common'

// An SSH credential as presented to the proxy at connect time. `value` is the actual secret (a
// password, or a private-key PEM); it lives only server-side and is never placed on a profile, a
// result, an error, or a log (DESIGN-0022 §Risks / credential custody).
export interface TerminalCredential {
  kind: 'password' | 'key'
  value: string
}

// Credential custody port for the terminal. Profiles hold only an opaque `authRef`; the real secret is
// stored out-of-band and resolved by reference at connect. Two bindings: in-memory (tests) and
// `EncryptedCredentialStore` (Postgres + AES-GCM, a later task).
//
// Both `provide` and `resolve` are owner-scoped: an `authRef` belongs to whoever first stored it.
// `provide` refuses (throws) rather than silently reassigning ownership on a re-store by a different
// owner; `resolve` returns `undefined` — never the secret — when the caller is not that owner, so a
// profile pointed at someone else's authRef cannot be used to open a session with their credential.
//
// There is deliberately no unscoped existence probe. A `has(authRef)` beside an owner-scoped
// `resolve` answers "does this credential exist" about any owner's credential to any caller, and it
// had no production caller to scope — so it is removed rather than given an `owner` parameter. An
// unused accessor that leaks by construction is the shape the next caller reaches for.
export abstract class CredentialStore {
  abstract provide(
    authRef: string,
    owner: string,
    secret: TerminalCredential,
    now: string,
  ): Promise<void>
  abstract resolve(authRef: string, owner: string): Promise<TerminalCredential | undefined>
}

@Injectable()
/** @public test-support: imported by credential-store.spec.ts, terminal.controller.spec.ts and others */
export class InMemoryCredentialStore extends CredentialStore {
  private readonly secrets = new Map<string, TerminalCredential>()
  private readonly owners = new Map<string, string>()

  async provide(
    authRef: string,
    owner: string,
    secret: TerminalCredential,
    _now: string,
  ): Promise<void> {
    const existingOwner = this.owners.get(authRef)
    if (existingOwner !== undefined && existingOwner !== owner) {
      throw new ForbiddenException(`authRef ${authRef} is already owned by another user`)
    }
    this.secrets.set(authRef, { ...secret })
    this.owners.set(authRef, owner)
  }

  async resolve(authRef: string, owner: string): Promise<TerminalCredential | undefined> {
    const secret = this.secrets.get(authRef)
    if (!secret) {
      throw new InternalServerErrorException(`No credential provisioned for authRef: ${authRef}`)
    }
    if (this.owners.get(authRef) !== owner) {
      return undefined
    }
    return { ...secret }
  }
}
