import { isCapabilityId } from './descriptor'
import type { Descriptor } from './descriptor'
import { parseSemver } from './version'

import { isRecord } from '../util/is-record'
// Pure descriptor validation (DESIGN-0014-D §Registry behaviour — "validate each manifest against the
// descriptor schema; refuse a malformed manifest"). Returns *all* errors at once (no throw, no partial
// acceptance) so a manifest is either wholly valid or wholly refused. This is the schema gate the
// registry runs before version-gating; kept a pure function so it is unit-tested without a container.

export type ValidationResult =
  | { ok: true; descriptor: Descriptor }
  | { ok: false; errors: string[] }

const KINDS = new Set(['connector', 'agent'])
const LOCATIONS = new Set(['local', 'cloud'])
const STATUSES = new Set(['enabled', 'disabled', 'deprecated'])
const CONNECTOR_MODES = new Set(['native', 'federated'])
const AGENT_PROVIDERS = new Set(['claude', 'openai', 'openai-compatible', 'local', 'mock'])
const EXECUTORS = new Set(['mock', 'real'])

const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string')

export function validateDescriptor(raw: unknown): ValidationResult {
  const errors: string[] = []
  if (!isRecord(raw)) {
    return { ok: false, errors: ['descriptor must be an object'] }
  }

  validateEnvelope(raw, errors)

  // Kind-specific block.
  if (typeof raw.kind !== 'string' || !KINDS.has(raw.kind)) {
    errors.push('kind must be connector | agent')
  } else if (raw.kind === 'connector') {
    validateConnectorBlock(raw, errors)
  } else {
    validateAgentBlock(raw, errors)
  }

  // The assertion is sound only because the OPTIONAL and nested fields are checked too. It used to
  // be a double assertion over an envelope check alone: `writeScope`, `restBase`, `model`,
  // `endpoint`, `localOnly` and `replacedBy` were never inspected, so a manifest could carry any of
  // them at any type and still be handed downstream as a well-typed Descriptor — where reading
  // `descriptor.writeScope.allow` throws on a value this function declared sound.
  return errors.length === 0
    ? { ok: true, descriptor: raw as unknown as Descriptor }
    : { ok: false, errors }
}

// The shared envelope every descriptor carries, whatever its kind.
function validateEnvelope(raw: Record<string, unknown>, errors: string[]): void {
  if (typeof raw.id !== 'string' || raw.id.length === 0) errors.push('id is required')
  if (typeof raw.contractVersion !== 'string' || parseSemver(raw.contractVersion) === null) {
    errors.push('contractVersion must be semver (x.y.z)')
  }
  if (typeof raw.displayName !== 'string' || raw.displayName.length === 0) {
    errors.push('displayName is required')
  }
  if (typeof raw.location !== 'string' || !LOCATIONS.has(raw.location)) {
    errors.push('location must be local | cloud')
  }
  if (typeof raw.status !== 'string' || !STATUSES.has(raw.status)) {
    errors.push('status must be enabled | disabled | deprecated')
  }
  validateReferences(raw, errors)
  validateCapabilities(raw.capabilities, errors)
  if (!isStringArray(raw.tags)) errors.push('tags must be a string array')
}

// The references a descriptor may carry: its successor and its credential reference.
function validateReferences(raw: Record<string, unknown>, errors: string[]): void {
  if (raw.status === 'deprecated' && (typeof raw.replacedBy !== 'string' || !raw.replacedBy)) {
    errors.push('a deprecated descriptor must name its replacedBy successor')
  }
  if (raw.authRef !== undefined && typeof raw.authRef !== 'string') {
    errors.push('authRef must be a string reference')
  }
  // Checked independently of the `deprecated` rule above: that rule says a deprecated descriptor
  // must NAME a successor, this one says the field is a string wherever it appears at all.
  if (raw.replacedBy !== undefined && typeof raw.replacedBy !== 'string') {
    errors.push('replacedBy must be a string id')
  }
}

function validateCapabilities(value: unknown, errors: string[]): void {
  if (!isStringArray(value) || value.length === 0) {
    errors.push('capabilities must be a non-empty string array')
  } else {
    for (const cap of value) {
      if (!isCapabilityId(cap)) errors.push(`capability id is not namespaced: ${cap}`)
    }
  }
}

function validateConnectorBlock(raw: Record<string, unknown>, errors: string[]): void {
  if (typeof raw.mode !== 'string' || !CONNECTOR_MODES.has(raw.mode)) {
    errors.push('connector mode must be native | federated')
    return
  }
  if (raw.mode === 'federated') {
    // A federated connector re-exposes an upstream under a namespace, filtered to a whitelist —
    // an empty/absent whitelist would mean "unrestricted", which the design forbids.
    if (typeof raw.upstream !== 'string' || !raw.upstream)
      errors.push('federated: upstream required')
    if (typeof raw.namespace !== 'string' || !raw.namespace) {
      errors.push('federated: namespace required')
    }
    if (!isStringArray(raw.whitelist) || raw.whitelist.length === 0) {
      errors.push('federated: a non-empty whitelist is required (no implicit allow-all)')
    }
  } else if (typeof raw.impl !== 'string' || !raw.impl) {
    errors.push('native: impl required')
  }
  if (raw.restBase !== undefined && typeof raw.restBase !== 'string') {
    errors.push('restBase must be a string base URL')
  }
  validateWriteScope(raw.writeScope, errors)
}

// The bounded relay-writes a connector may perform. Both members are required once the field is
// present at all: `enabled` without `allow` is a connector that may write an unspecified set, which
// is the implicit allow-all the federated whitelist rule refuses one line up.
function validateWriteScope(value: unknown, errors: string[]): void {
  if (value === undefined) {
    return
  }
  if (!isRecord(value)) {
    errors.push('writeScope must be an object with enabled and allow')
    return
  }
  if (typeof value.enabled !== 'boolean') errors.push('writeScope.enabled must be a boolean')
  if (!isStringArray(value.allow)) errors.push('writeScope.allow must be a string array')
}

function validateAgentBlock(raw: Record<string, unknown>, errors: string[]): void {
  if (typeof raw.provider !== 'string' || !AGENT_PROVIDERS.has(raw.provider)) {
    errors.push('agent provider is not recognised')
  }
  if (typeof raw.executorProvider !== 'string' || !EXECUTORS.has(raw.executorProvider)) {
    errors.push('agent executorProvider must be mock | real')
  }
  if (!isStringArray(raw.toolset) || raw.toolset.length === 0) {
    errors.push('agent toolset must be a non-empty string array')
  }
  if (raw.model !== undefined && typeof raw.model !== 'string') {
    errors.push('agent model must be a string')
  }
  if (raw.endpoint !== undefined && typeof raw.endpoint !== 'string') {
    errors.push('agent endpoint must be a string base URL')
  }
  if (raw.localOnly !== undefined && typeof raw.localOnly !== 'boolean') {
    errors.push('agent localOnly must be a boolean')
  }
}
