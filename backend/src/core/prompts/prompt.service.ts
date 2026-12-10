import { Injectable } from '@nestjs/common'
import type { PromptRepository } from './prompt-repository'
import { FALLBACK_LOCALE, resolvePrompt } from './prompt-shape'
import type { Locale, ResolvedPrompt } from './prompt-shape'

// `core/prompts` — the one implementation behind every face (DESIGN-0023 §Faces). In-stack callers
// (executor / agent-binding / ticket-assist) use it as a library call (no network hop, REQ-0029); the
// thin REST controller and the gateway `prompt.read` resource are just thin shells over `lookup`.
//
// Read-mostly + cached: prompts change rarely, so a resolved (entry_point, locale) is memoised and the
// repository is hit only on a cache miss (DESIGN-0023 §Non-functional). The cache key is the
// *requested* pair, so an `en`-fallback result is cached under the requested locale too — repeats of a
// locale gap stay free. There is no write path and no invalidation: the repository loads its rows at
// bootstrap, so an external prompt edit takes effect at the next restart (DESIGN-0023 §Risks).
@Injectable()
export class PromptService {
  private readonly cache = new Map<string, ResolvedPrompt>()

  constructor(private readonly repository: PromptRepository) {}

  // Resolve a capability's prompt by entry point (+ optional locale, default `en`). Returns the
  // resolved content with provenance and a `fellBack` flag; throws `PromptNotFoundError` when neither
  // the requested locale nor `en` exists (a clear maintenance gap, never a silent empty prompt).
  lookup(entryPoint: string, locale: Locale = FALLBACK_LOCALE): ResolvedPrompt {
    const key = `${entryPoint}::${locale}`
    const cached = this.cache.get(key)
    if (cached) {
      return cached
    }
    const resolved = resolvePrompt(this.repository.byEntryPoint(entryPoint), entryPoint, locale)
    this.cache.set(key, resolved)
    return resolved
  }

  // Visible for tests / observability: how many resolved (entry_point, locale) pairs are memoised.
  get cacheSize(): number {
    return this.cache.size
  }

  // Number of distinct governed prompt rules (entry points). Backs the AI-Ops "ruleset" KPI (#12) —
  // a read-only library call, no network hop, like every other consumer of this service.
  ruleCount(): number {
    return this.repository.ruleCount()
  }
}
