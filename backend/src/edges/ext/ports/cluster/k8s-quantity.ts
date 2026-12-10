// Kubernetes resource quantities (`2`, `500m`, `3Gi`, `18757652Ki`, `1e9`), the subset the API
// server writes for cpu and memory. Binary suffixes are powers of 1024, decimal ones of 1000.
const SUFFIX: Record<string, number> = {
  Ki: 2 ** 10,
  Mi: 2 ** 20,
  Gi: 2 ** 30,
  Ti: 2 ** 40,
  Pi: 2 ** 50,
  Ei: 2 ** 60,
  n: 1e-9,
  u: 1e-6,
  m: 1e-3,
  '': 1,
  k: 1e3,
  M: 1e6,
  G: 1e9,
  T: 1e12,
  P: 1e15,
  E: 1e18,
}

// Built from its three parts: an optional sign and the number, an optional exponent, a suffix.
const NUMBER = /\+?(\d+(?:\.\d*)?|\.\d+)/
const EXPONENT = /(?:[eE]([+-]?\d+))?/
const SUFFIX_PATTERN = /(Ki|Mi|Gi|Ti|Pi|Ei|n|u|m|k|M|G|T|P|E)?/
const QUANTITY = new RegExp(`^${NUMBER.source}${EXPONENT.source}${SUFFIX_PATTERN.source}$`)

/** The quantity's value in base units (cores, bytes), or `null` when it is not a quantity. */
export function parseQuantity(raw: string | undefined | null): number | null {
  if (typeof raw !== 'string') return null
  const m = QUANTITY.exec(raw.trim())
  if (!m) return null
  const value = Number(m[1]) * 10 ** Number(m[2] ?? 0) * SUFFIX[m[3] ?? '']
  return Number.isFinite(value) ? value : null
}

/** A cpu quantity in millicores, rounded up the way the scheduler counts it. */
export function cpuMilli(raw: string | undefined | null): number | null {
  const cores = parseQuantity(raw)
  return cores === null ? null : Math.ceil(cores * 1000 - 1e-9)
}

/** A memory quantity in bytes. */
export function memoryBytes(raw: string | undefined | null): number | null {
  const bytes = parseQuantity(raw)
  return bytes === null ? null : Math.ceil(bytes)
}
