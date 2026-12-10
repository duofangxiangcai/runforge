import raw from './kb-owners.json'

// Who owns a knowledge layer and who is the KB owner of a wiki (design 2026-10-08-knowledge-owners-
// and-confluence-selection §1). Freshness reports, drift candidates and the Confluence selection
// need an addressee; this file is where one is recorded. `unassigned` is the explicit empty value:
// an owner is a person decision, and nothing in code or tooling fills the slot.

export const UNASSIGNED = 'unassigned'
export const LAYERS = ['L1', 'L2', 'L3', 'machinery', 'L5'] as const
export type Layer = (typeof LAYERS)[number]

export interface KbOwners {
  version: 1
  layers: Record<Layer, { owner: string }>
  wikis: { wiki: string; kbOwner: string; products: string[] }[]
}

function checkOwner(value: unknown, where: string, errors: string[]): void {
  if (typeof value !== 'string' || value.trim() === '' || value !== value.trim()) {
    errors.push(`${where}: owner must be a non-empty trimmed string or "${UNASSIGNED}"`)
  }
}

// Returns every problem found, so one run reports the whole file.
export function validateKbOwners(input: unknown): string[] {
  const errors: string[] = []
  const doc = input as Partial<KbOwners> | null
  if (!doc || typeof doc !== 'object') {
    return ['the mapping must be an object']
  }
  if (doc.version !== 1) {
    errors.push('version must be 1')
  }
  const layers = (doc.layers ?? {}) as Record<string, { owner?: unknown }>
  for (const layer of LAYERS) {
    if (!layers[layer]) {
      errors.push(`layers.${layer} is missing`)
    } else {
      checkOwner(layers[layer].owner, `layers.${layer}`, errors)
    }
  }
  for (const key of Object.keys(layers)) {
    if (!(LAYERS as readonly string[]).includes(key)) {
      errors.push(`layers.${key} is not a known layer`)
    }
  }
  if (!Array.isArray(doc.wikis)) {
    errors.push('wikis must be a list')
    return errors
  }
  const seen = new Set<string>()
  doc.wikis.forEach((w, i) => {
    const where = `wikis[${i}]`
    if (typeof w?.wiki !== 'string' || !w.wiki) {
      errors.push(`${where}: wiki must be a non-empty string`)
    } else if (seen.has(w.wiki)) {
      errors.push(`${where}: wiki "${w.wiki}" appears twice`)
    } else {
      seen.add(w.wiki)
    }
    checkOwner(w?.kbOwner, where, errors)
    if (!Array.isArray(w?.products) || w.products.some((p) => typeof p !== 'string' || !p)) {
      errors.push(`${where}: products must be a list of non-empty strings`)
    }
  })
  return errors
}

export function loadKbOwners(input: unknown = raw): KbOwners {
  const errors = validateKbOwners(input)
  if (errors.length) {
    throw new Error(`kb-owners.json is invalid:\n- ${errors.join('\n- ')}`)
  }
  return input as KbOwners
}

// The slots still waiting for a person, as "layer L1" / "wiki workbench-demo/general-wiki" labels.
export function openOwnerSlots(owners: KbOwners): string[] {
  return [
    ...LAYERS.filter((l) => owners.layers[l].owner === UNASSIGNED).map((l) => `layer ${l}`),
    ...owners.wikis.filter((w) => w.kbOwner === UNASSIGNED).map((w) => `wiki ${w.wiki}`),
  ]
}

export function kbOwnerOf(owners: KbOwners, wiki: string): string | undefined {
  const owner = owners.wikis.find((w) => w.wiki === wiki)?.kbOwner
  return owner === undefined || owner === UNASSIGNED ? undefined : owner
}
