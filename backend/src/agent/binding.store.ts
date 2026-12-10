import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common'
import type { BindingDefault, Capability } from './agent-shape'
import { AGENT_STATE, InMemoryAgentState, type AgentStatePort } from './agent-state.port'

// The back-office default bindings store (DESIGN-0015 §Data model `binding_default`). The live state
// is in memory; every `set()` is written through `AgentStatePort` (Postgres in a deployment) and read
// back once at bootstrap, so an admin's override survives a restart. Seeds only fill what no stored
// override replaces. Keyed by capability; one default per task type. Seeded with sensible demo defaults
// that reference the REQ-0020 mock agents + REQ-0023 prompt entry points.
@Injectable()
export class BindingStore implements OnApplicationBootstrap {
  private readonly logger = new Logger(BindingStore.name)
  private readonly defaults = new Map<Capability, BindingDefault>()
  private writes: Promise<void> = Promise.resolve()

  constructor(
    @Optional()
    @Inject(AGENT_STATE)
    private readonly state: AgentStatePort = new InMemoryAgentState(),
  ) {
    this.seed()
  }

  // Overlay the stored overrides on the seeds. A failing database is logged, not fatal: the seeds
  // keep the feature usable, and the next `set()` writes through again.
  async onApplicationBootstrap(): Promise<void> {
    try {
      await this.state.ensureTables()
      for (const b of await this.state.loadBindings()) {
        this.defaults.set(b.capability, copy(b))
      }
    } catch (err) {
      this.logger.error(`Could not load stored agent bindings: ${String(err)}`)
    }
  }

  // Every read hands out a copy: the store is the only owner of its state, so a caller mutating
  // what it got back (or its `skills`) cannot rewrite a default or its provenance past `set()`.
  list(): BindingDefault[] {
    return [...this.defaults.values()]
      .map(copy)
      .sort((a, b) => a.capability.localeCompare(b.capability))
  }

  get(capability: Capability): BindingDefault | undefined {
    const found = this.defaults.get(capability)
    return found ? copy(found) : undefined
  }

  // Upsert a default (back-office edit). `updatedAt`/`updatedBy` carry provenance — config that steers
  // AI behaviour is change-tracked even though there is no delete (a default is replaced, never removed).
  // The shape is validated at the HTTP boundary (`agent.controller.ts`); the store copies on the way
  // in as well as out, so the caller's object stays the caller's.
  //
  // Durable or visible: the memory value applies at once (sync callers see it), but the returned
  // promise settles only after the write reached the port, and on a failed write the previous value
  // is restored and a 503 thrown, so memory never diverges from what a restart would bring back.
  async set(binding: BindingDefault): Promise<BindingDefault> {
    const stored = copy(binding)
    const previous = this.defaults.get(binding.capability)
    this.defaults.set(binding.capability, stored)
    // In call order, so two quick edits of one capability cannot land in the database reversed.
    const write = this.writes.then(() => this.state.saveBinding(stored))
    this.writes = write.catch(() => {})
    try {
      await write
    } catch (err) {
      this.logger.error(`Could not persist binding "${stored.capability}": ${String(err)}`)
      if (this.defaults.get(binding.capability) === stored) {
        if (previous) this.defaults.set(binding.capability, previous)
        else this.defaults.delete(binding.capability)
      }
      throw new ServiceUnavailableException('The binding could not be saved; nothing was changed')
    }
    return copy(binding)
  }

  // Resolves once every `set()` so far has reached the port (tests, graceful shutdown).
  flush(): Promise<void> {
    return this.writes
  }

  private seed(): void {
    const at = '2026-06-08T00:00:00Z'
    const seeds: BindingDefault[] = [
      {
        capability: 'diagram',
        agentId: 'diagram-agent',
        promptRef: 'diagram',
        skills: ['mermaid'],
        // `false` on purpose: the bound diagram-agent is a `mock` agent, which runs on the cloud
        // text-gen seam when one is available, and AI diagrams are meant to come from it (L-0123).
        localOnly: false,
        updatedAt: at,
        updatedBy: 'system',
      },
      {
        capability: 'code-review',
        agentId: 'review-agent-v1',
        promptRef: 'code-review',
        skills: ['gitlab'],
        localOnly: false,
        updatedAt: at,
        updatedBy: 'system',
      },
    ]
    for (const s of seeds) {
      this.defaults.set(s.capability, s)
    }
  }
}

function copy(binding: BindingDefault): BindingDefault {
  return { ...binding, skills: [...binding.skills] }
}
