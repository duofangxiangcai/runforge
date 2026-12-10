import { PromptService } from './prompt.service'
import { PromptNotFoundError } from './prompt-shape'
import type { Prompt } from './prompt-shape'
import type { PromptRepository } from './prompt-repository'

// A counting repository to prove the cache hits the store only on a miss (DESIGN-0023 §Non-functional
// — read-mostly + cached).
class CountingRepository implements PromptRepository {
  calls = 0
  constructor(private readonly rows: Prompt[]) {}
  byEntryPoint(entryPoint: string): readonly Prompt[] {
    this.calls += 1
    return this.rows.filter((r) => r.entryPoint === entryPoint)
  }
  ruleCount(): number {
    return new Set(this.rows.map((r) => r.entryPoint)).size
  }
}

const enRow: Prompt = {
  entryPoint: 'diagram',
  locale: 'en',
  content: 'EN diagram prompt',
  updatedAt: '2026-06-01T00:00:00Z',
  updatedBy: 'team',
  source: 'gitlab',
}

describe('PromptService', () => {
  it('defaults the locale to en when none is given', () => {
    const service = new PromptService(new CountingRepository([enRow]))
    expect(service.lookup('diagram').locale).toBe('en')
  })

  it('caches a resolved pair — the repository is hit only on a miss', () => {
    const repo = new CountingRepository([enRow])
    const service = new PromptService(repo)

    service.lookup('diagram', 'en')
    service.lookup('diagram', 'en')
    expect(repo.calls).toBe(1)
    expect(service.cacheSize).toBe(1)
  })

  it('caches the en-fallback result under the requested locale (repeat gaps stay free)', () => {
    const repo = new CountingRepository([enRow])
    const service = new PromptService(repo)

    const first = service.lookup('diagram', 'zh')
    const second = service.lookup('diagram', 'zh')
    expect(first.fellBack).toBe(true)
    expect(second.content).toBe('EN diagram prompt')
    expect(repo.calls).toBe(1)
  })

  it('propagates a clear not-found for an unknown entry point', () => {
    const service = new PromptService(new CountingRepository([enRow]))
    expect(() => service.lookup('does-not-exist')).toThrow(PromptNotFoundError)
  })

  it('ruleCount counts distinct entry points, collapsing locale variants', () => {
    const deRow: Prompt = { ...enRow, locale: 'de', content: 'DE diagram prompt' }
    const commitRow: Prompt = { ...enRow, entryPoint: 'commit', content: 'EN commit prompt' }
    // diagram(en) + diagram(de) + commit(en) → 2 distinct rules
    const service = new PromptService(new CountingRepository([enRow, deRow, commitRow]))
    expect(service.ruleCount()).toBe(2)
  })
})
