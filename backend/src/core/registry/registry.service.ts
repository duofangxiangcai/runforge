import { Injectable } from '@nestjs/common'
import type { Descriptor } from './descriptor'
import { validateDescriptor } from './descriptor.validation'
import { isContractCompatible } from './version'
import { byCodeUnit } from '../order.util'

// The error a manifest is refused with — clean, no partial register (DESIGN-0014-D §Registry).
export class DescriptorRejectedError extends Error {
  constructor(
    readonly id: string,
    readonly reasons: string[],
  ) {
    super(`Descriptor refused (${id || 'unknown'}): ${reasons.join('; ')}`)
    this.name = 'DescriptorRejectedError'
  }
}

// The extension registry (DESIGN-0014-D §Registry behaviour). Loads descriptors (from manifests at
// boot — config-driven), and for each one **validates** the schema then **version-gates** the
// contract major, refusing an incompatible or malformed manifest outright (no partial register).
// Once loaded it:
//   - **hides** `disabled` extensions from clients (`list`/`capabilities`),
//   - keeps `deprecated` extensions **resolvable** (`resolve`) so existing bindings survive, with
//     their `replacedBy` successor still discoverable, but out of the curated `list`,
//   - exposes the combined curated surface to the transport.
// Whitelist filtering of federated *tools* is enforced by the FederatedConnector; the registry gates
// the *descriptors*.
@Injectable()
export class RegistryService {
  private readonly descriptors = new Map<string, Descriptor>()

  // Validate → version-gate → register. Throws DescriptorRejectedError on any failure so nothing
  // half-valid ever enters the registry. A duplicate id is a rejection, not a silent overwrite.
  register(raw: unknown): Descriptor {
    const result = validateDescriptor(raw)
    if (!result.ok) {
      const id = typeof (raw as { id?: unknown })?.id === 'string' ? (raw as { id: string }).id : ''
      throw new DescriptorRejectedError(id, result.errors)
    }
    const descriptor = result.descriptor
    if (!isContractCompatible(descriptor.contractVersion)) {
      throw new DescriptorRejectedError(descriptor.id, [
        `incompatible contractVersion ${descriptor.contractVersion} (unsupported major)`,
      ])
    }
    if (this.descriptors.has(descriptor.id)) {
      throw new DescriptorRejectedError(descriptor.id, ['duplicate id already registered'])
    }
    this.descriptors.set(descriptor.id, descriptor)
    return descriptor
  }

  // Load many; the first refusal aborts (a manifest set is all-or-nothing at boot).
  //
  // "All-or-nothing" has to be enforced, not just stated: `register` mutates the map as it goes, so
  // a refusal on manifest #3 used to leave #1 and #2 registered and hand the caller a half-loaded
  // registry with no way to learn which ids got in. Roll back to what this CALL found, not to
  // empty: `registerAll` may be invoked on a registry that already holds descriptors, and clearing
  // those would turn one refused manifest into the loss of every earlier one.
  registerAll(raws: unknown[]): void {
    const before = new Set(this.descriptors.keys())
    try {
      for (const raw of raws) {
        this.register(raw)
      }
    } catch (err) {
      for (const id of [...this.descriptors.keys()]) {
        if (!before.has(id)) {
          this.descriptors.delete(id)
        }
      }
      throw err
    }
  }

  // Validate → version-gate → REPLACE. The runtime-managed path (REQ-0030): an AI provider's model
  // descriptors are re-derived on every save, so an existing id is replaced rather than rejected.
  // Boot manifests keep using register()/registerAll (strict — a duplicate id is a bug there).
  upsert(raw: unknown): Descriptor {
    const result = validateDescriptor(raw)
    if (!result.ok) {
      const id = typeof (raw as { id?: unknown })?.id === 'string' ? (raw as { id: string }).id : ''
      throw new DescriptorRejectedError(id, result.errors)
    }
    const descriptor = result.descriptor
    if (!isContractCompatible(descriptor.contractVersion)) {
      throw new DescriptorRejectedError(descriptor.id, [
        `incompatible contractVersion ${descriptor.contractVersion} (unsupported major)`,
      ])
    }
    this.descriptors.set(descriptor.id, descriptor)
    return descriptor
  }

  // Unregister a managed descriptor (REQ-0030 provider/model delete). Returns whether it existed.
  remove(id: string): boolean {
    return this.descriptors.delete(id)
  }

  // The curated surface clients see: enabled extensions only — `disabled` and `deprecated` are both
  // out of the list (disabled is unreachable; deprecated is reachable only by direct resolve).
  list(): Descriptor[] {
    return [...this.descriptors.values()].filter((d) => d.status === 'enabled')
  }

  // Resolve a single extension by id. `enabled` and `deprecated` resolve (deprecated so a stale
  // binding still works); `disabled` and unknown ids resolve to undefined (hidden + unreachable).
  resolve(id: string): Descriptor | undefined {
    const d = this.descriptors.get(id)
    if (!d || d.status === 'disabled') {
      return undefined
    }
    return d
  }

  // The combined, de-duplicated capability surface across all curated extensions.
  capabilities(): string[] {
    const all = new Set<string>()
    for (const d of this.list()) {
      for (const cap of d.capabilities) {
        all.add(cap)
      }
    }
    return [...all].sort(byCodeUnit)
  }

  has(id: string): boolean {
    return this.descriptors.has(id)
  }

  clear(): void {
    this.descriptors.clear()
  }
}
