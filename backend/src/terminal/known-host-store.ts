import { Injectable } from '@nestjs/common'

// Persistence for trusted SSH host keys (DESIGN §3 `terminal_known_host`). Owner-scoped: a trusted key
// is remembered per (owner, host) and strict hosts are provisioned out-of-band. The proxy reads `get`
// before connecting and `trust`s on a tofu first sight. Durability across restarts is the production
// binding's job (`PostgresKnownHostStore`); there is no expiry or revocation API, and `now` only
// records when a key was first trusted.
export abstract class KnownHostStore {
  abstract get(owner: string, host: string): Promise<string | undefined>
  abstract trust(owner: string, host: string, key: string, now: string): Promise<void>
}

// Test-only and process-local: never bound in TerminalModule, loses everything on restart, never
// evicts, and ignores `now`. The key is JSON-encoded so no (owner, host) pair can collide with another.
@Injectable()
/** @public test-support: imported by known-host-store.spec.ts, ssh2-proxy.spec.ts */
export class InMemoryKnownHostStore extends KnownHostStore {
  private readonly keys = new Map<string, string>()
  private k(owner: string, host: string) {
    return JSON.stringify([owner, host])
  }
  async get(owner: string, host: string): Promise<string | undefined> {
    return this.keys.get(this.k(owner, host))
  }
  async trust(owner: string, host: string, key: string, _now: string): Promise<void> {
    this.keys.set(this.k(owner, host), key)
  }
}
