// DESIGN-0023 (REQ-0023) — the prompt query service's data model and the one piece of real logic it
// has: a keyed lookup by `entry_point` (+ `locale`) with a deterministic `en` fallback. Deliberately
// tiny — no descriptor/registry, no `mock|real` seam. `en` is the authoritative default; a missing
// requested locale falls back to it; a missing `en` for an entry point is a clear not-found error
// (and a maintenance gap to fix). This module is pure (no DB, no I/O) so the fallback is unit-tested.

// The capabilities whose prompts are resolved here (DESIGN-0023 §Data model — the `entry_point`
// column). The stored text is cast to this union once, in the Postgres repository's `toPrompt`.
export type EntryPoint =
  | 'diagram'
  | 'test-gen'
  | 'code-review'
  | 'commit'
  | 'ticket-create-assist'
  | 'kb-assistant'

// English-authoritative; `en` is required per entry point (the fallback target). Other locales are
// optional and fall back to `en` (REQ-0023: requested → en, no richer negotiation).
export const LOCALES = ['en', 'zh', 'de'] as const
export type Locale = (typeof LOCALES)[number]

// The one test for "is this a supported locale", so an edge that narrows untrusted input reads the
// same list the type is built from.
export function isLocale(value: unknown): value is Locale {
  return (LOCALES as readonly unknown[]).includes(value)
}

export const FALLBACK_LOCALE: Locale = 'en'

// One row of the `prompt` table. `source` + `updated_by` + `updated_at` carry change provenance even
// though authoring is external (DESIGN-0023 §Risks — a prompt is config that steers AI behaviour).
export interface Prompt {
  entryPoint: EntryPoint
  locale: Locale
  content: string
  updatedAt: string // ISO-8601
  updatedBy: string // who/what last set it (provenance)
  source: PromptSource // where it was authored/synced from
}

export type PromptSource = 'db' | 'gitlab'

// What a lookup returns: the resolved content plus whether the requested locale was served directly
// or via the `en` fallback — so a caller (and the audit) can see a locale gap without it being an
// error.
export interface ResolvedPrompt {
  entryPoint: EntryPoint
  requestedLocale: Locale
  locale: Locale // the locale actually served (== requested, or `en` when it fell back)
  content: string
  source: PromptSource
  updatedAt: string
  fellBack: boolean // true when the requested locale was absent and `en` was used
}

// Raised when neither the requested locale nor `en` exists for an entry point. A clear, caller-facing
// signal (and a flagged maintenance gap), never a silent empty prompt.
export class PromptNotFoundError extends Error {
  constructor(
    readonly entryPoint: string,
    readonly requestedLocale: Locale,
  ) {
    super(`No prompt for entry_point="${entryPoint}" (locale "${requestedLocale}" nor "en")`)
    this.name = 'PromptNotFoundError'
  }
}

// The pure lookup: pick the row for (entry_point, requested locale); if absent, the `en` row; if that
// is absent too, throw. Operates on an already-fetched candidate set for one entry point, so the same
// logic is reused whether rows came from the cache, the repository, or a test fixture.
export function resolvePrompt(
  rows: readonly Prompt[],
  entryPoint: string,
  requestedLocale: Locale,
): ResolvedPrompt {
  const exact = rows.find((r) => r.entryPoint === entryPoint && r.locale === requestedLocale)
  const row = exact ?? rows.find((r) => r.entryPoint === entryPoint && r.locale === FALLBACK_LOCALE)
  if (!row) {
    throw new PromptNotFoundError(entryPoint, requestedLocale)
  }
  return {
    entryPoint: row.entryPoint,
    requestedLocale,
    locale: row.locale,
    content: row.content,
    source: row.source,
    updatedAt: row.updatedAt,
    fellBack: row.locale !== requestedLocale,
  }
}
