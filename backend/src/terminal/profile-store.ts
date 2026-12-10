import { Injectable, NotFoundException } from '@nestjs/common'
import type { ConnectionProfile, ProfileInput } from './connection-profile'

// Owner-scoped persistence port for connection profiles (DESIGN §4). Async so a Postgres binding fits
// behind the same methods. Holds NO credential — a profile only ever carries an `authRef`. Every
// read/write is owner-scoped (defence in depth): you cannot touch a profile you do not own.
export abstract class ProfileStore {
  abstract list(owner: string): Promise<ConnectionProfile[]>
  abstract get(owner: string, id: string): Promise<ConnectionProfile>
  abstract create(owner: string, input: ProfileInput, now: string): Promise<ConnectionProfile>
  abstract update(
    owner: string,
    id: string,
    input: ProfileInput,
    now: string,
  ): Promise<ConnectionProfile>
  abstract remove(owner: string, id: string): Promise<void>
}

// In-memory realization — the unit-test / offline stand-in behind the same port. It copies on the
// way in and out, like the SQL binding's explicit column list, so a caller can neither mutate stored
// state through a returned object nor smuggle extra keys (or override id/owner/createdAt) via input.
function pick(input: ProfileInput): ProfileInput {
  const { label, host, port, sshUser, authMethod, authRef, hostKeyPolicy } = input
  return { label, host, port, sshUser, authMethod, authRef, hostKeyPolicy }
}

@Injectable()
/** @public test-support: imported by terminal.controller.spec.ts, terminal.service.spec.ts */
export class InMemoryProfileStore extends ProfileStore {
  private readonly byId = new Map<string, ConnectionProfile>()
  private seq = 0

  async list(owner: string): Promise<ConnectionProfile[]> {
    return [...this.byId.values()].filter((p) => p.owner === owner).map((p) => ({ ...p }))
  }

  async get(owner: string, id: string): Promise<ConnectionProfile> {
    const profile = this.byId.get(id)
    if (!profile || profile.owner !== owner) {
      throw new NotFoundException(`Profile not found: ${id}`)
    }
    return { ...profile }
  }

  async create(owner: string, input: ProfileInput, now: string): Promise<ConnectionProfile> {
    const id = `prof-${++this.seq}`
    const profile: ConnectionProfile = { ...pick(input), id, owner, createdAt: now, updatedAt: now }
    this.byId.set(id, profile)
    return { ...profile }
  }

  async update(
    owner: string,
    id: string,
    input: ProfileInput,
    now: string,
  ): Promise<ConnectionProfile> {
    const existing = await this.get(owner, id)
    const updated: ConnectionProfile = { ...existing, ...pick(input), updatedAt: now }
    this.byId.set(id, updated)
    return { ...updated }
  }

  async remove(owner: string, id: string): Promise<void> {
    await this.get(owner, id)
    this.byId.delete(id)
  }
}
