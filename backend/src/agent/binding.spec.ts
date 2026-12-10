import { ServiceUnavailableException } from '@nestjs/common'
import type { BindingDefault } from './agent-shape'
import { mockExtensions } from '../core/registry/mock-extensions'
import { BindingUnresolvableError, resolveBinding } from './binding'
import { InMemoryAgentState } from './agent-state.port'
import { BindingStore } from './binding.store'

const def: BindingDefault = {
  capability: 'diagram',
  agentId: 'diagram-agent',
  promptRef: 'diagram',
  skills: ['mermaid'],
  localOnly: true,
  updatedAt: '2026-06-08T00:00:00Z',
  updatedBy: 'system',
}

describe('resolveBinding (override → default)', () => {
  it('uses the type default when no override is given', () => {
    const r = resolveBinding('diagram', def)
    expect(r).toMatchObject({ agentId: 'diagram-agent', promptRef: 'diagram', localOnly: true })
    expect(r.skills).toEqual(['mermaid'])
  })

  it('lets a per-task override win field-by-field, inheriting the rest', () => {
    const r = resolveBinding('diagram', def, { agentId: 'review-agent-v1' })
    expect(r.agentId).toBe('review-agent-v1') // overridden
    expect(r.promptRef).toBe('diagram') // inherited
    expect(r.skills).toEqual(['mermaid']) // inherited
  })

  it('treats an explicit empty skills override as a replacement, not an inherit', () => {
    const r = resolveBinding('diagram', def, { skills: [] })
    expect(r.skills).toEqual([])
  })

  it('resolves from a complete override even with no default', () => {
    const r = resolveBinding('test-gen', undefined, { agentId: 'a', promptRef: 'test-gen' })
    expect(r).toMatchObject({ agentId: 'a', promptRef: 'test-gen', skills: [], localOnly: false })
  })

  // L-0123: the bound mock agent runs on the cloud text-gen seam, so neither may claim local-only.
  it('seeds the diagram default and its mock agent without a local-only claim', () => {
    expect(new BindingStore().get('diagram')).toMatchObject({
      agentId: 'diagram-agent',
      localOnly: false,
    })
    const agent = mockExtensions().find((d) => d.id === 'diagram-agent')
    expect(agent).toBeDefined()
    expect(agent).not.toHaveProperty('localOnly')
  })

  it('throws when neither a default nor a complete override exists', () => {
    expect(() => resolveBinding('commit', undefined)).toThrow(BindingUnresolvableError)
    expect(() => resolveBinding('commit', undefined, { agentId: 'a' })).toThrow(
      BindingUnresolvableError,
    )
  })
})

describe('resolveBinding — blank overrides and aliasing', () => {
  it('lets a blank override field fall through to the default instead of failing resolution', () => {
    const r = resolveBinding('diagram', def, { agentId: '', promptRef: '   ' })
    expect(r).toMatchObject({ agentId: 'diagram-agent', promptRef: 'diagram' })
  })

  it('copies skills, so mutating the default afterwards cannot rewrite the snapshot', () => {
    const skills = ['mermaid']
    const r = resolveBinding('diagram', { ...def, skills })
    skills.push('injected')
    expect(r.skills).toEqual(['mermaid'])
  })
})

describe('BindingStore — the store owns its state', () => {
  it('hands out copies from get() and list()', () => {
    const store = new BindingStore()
    ;(store.get('diagram')!.skills as string[]).push('injected')
    ;(store.list()[0].skills as string[]).push('injected')
    store.get('diagram')!.agentId = 'tampered'
    expect(store.get('diagram')).toMatchObject({ agentId: 'diagram-agent', skills: ['mermaid'] })
    expect(store.list().every((b) => !b.skills.includes('injected'))).toBe(true)
  })

  it('stores a copy of what set() was given', async () => {
    const store = new BindingStore()
    const input = { ...def, skills: ['mermaid'] }
    await store.set(input)
    input.agentId = 'tampered'
    input.skills.push('injected')
    expect(store.get('diagram')).toMatchObject({ agentId: 'diagram-agent', skills: ['mermaid'] })
  })
})

describe('BindingStore persistence', () => {
  it('keeps an admin override across a restart', async () => {
    const state = new InMemoryAgentState()
    const before = new BindingStore(state)
    await before.set({ ...def, agentId: 'review-agent-v1', localOnly: false, updatedBy: 'admin' })
    await before.flush()

    const after = new BindingStore(state)
    expect(after.get('diagram')!.agentId).toBe('diagram-agent') // seed until loaded
    await after.onApplicationBootstrap()
    expect(after.get('diagram')).toMatchObject({ agentId: 'review-agent-v1', updatedBy: 'admin' })
    expect(after.get('code-review')!.updatedBy).toBe('system') // untouched seed stays
  })
})

describe('BindingStore.set durability', () => {
  it('fails with 503 and keeps the previous value when the write fails', async () => {
    const state = new InMemoryAgentState()
    const store = new BindingStore(state)
    jest.spyOn(state, 'saveBinding').mockRejectedValueOnce(new Error('db down'))
    await expect(store.set({ ...def, agentId: 'review-agent-v1' })).rejects.toBeInstanceOf(
      ServiceUnavailableException,
    )
    expect(store.get('diagram')!.agentId).toBe('diagram-agent')
    await expect(store.set({ ...def, agentId: 'review-agent-v1' })).resolves.toBeDefined()
    expect(store.get('diagram')!.agentId).toBe('review-agent-v1')
  })
})
