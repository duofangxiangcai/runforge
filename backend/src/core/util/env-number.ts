/**
 * The one reading of a numeric environment variable.
 *
 * The house rule, written once: a value nobody could have meant falls back to the default instead
 * of being read as something else. A typo read as `0` would silently disable a guard, or wipe a
 * workspace, so unset, blank, non-numeric, non-finite and out-of-range all return `fallback`, and
 * the caller decides what the fallback is (a number, or `undefined` for "the binding decides").
 *
 * Accepted text is whatever `Number()` accepts in full (`'30'`, `' 30 '`, `'1e3'`, `'0.5'`), never a
 * prefix: `parseInt`'s `'12abc'` -> `12` is a typo, not a request for 12. The one exception is a
 * radix prefix: `Number()` reads `'0x10'` as 16, `'0b101'` as 5 and `'0o17'` as 15, and nobody
 * writes a minute count or a budget that way on purpose, so those fall back too.
 */
export interface EnvNumberRules {
  /** Reject fractions. Default: fractions are allowed. */
  integer?: boolean
  /** Smallest accepted value. Default: no lower bound (negatives are accepted). */
  min?: number
  /** With `min`, make the bound exclusive, so `{ min: 0, exclusive: true }` means "positive". */
  exclusive?: boolean
  /** Largest accepted value, inclusive. Default: no upper bound. */
  max?: number
}

const RADIX_PREFIX = /^\s*0[xbo]/i

export function parseEnvNumber<F>(
  raw: string | undefined,
  fallback: F,
  rules: EnvNumberRules = {},
): number | F {
  if (raw === undefined || raw.trim() === '') return fallback
  if (RADIX_PREFIX.test(raw)) return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  if (rules.integer === true && !Number.isInteger(n)) return fallback
  if (rules.min !== undefined && (rules.exclusive === true ? n <= rules.min : n < rules.min)) {
    return fallback
  }
  if (rules.max !== undefined && n > rules.max) return fallback
  return n
}

/** A number greater than zero (timeouts, intervals, budgets where `0` would mean "break"). */
export function parsePositiveEnv<F>(raw: string | undefined, fallback: F): number | F {
  return parseEnvNumber(raw, fallback, { min: 0, exclusive: true })
}

/** A whole number of at least zero, where an explicit `0` is a real setting (usually "off"). */
export function parseWholeNonNegativeEnv<F>(raw: string | undefined, fallback: F): number | F {
  return parseEnvNumber(raw, fallback, { integer: true, min: 0 })
}
