import { describe, expect, it } from 'vitest'
import { emptyDraft, validateProfileDraft } from './validation'
import type { ProfileDraft } from './contract'

const valid: ProfileDraft = {
  label: 'Build',
  host: 'build01',
  port: 22,
  sshUser: 'ci',
  authMethod: 'key',
  authRef: 'ssh-build01',
  hostKeyPolicy: 'strict',
}

describe('validateProfileDraft', () => {
  it('passes a well-formed authRef-only draft', () => {
    expect(validateProfileDraft(valid)).toEqual({})
  })

  it('flags missing required fields', () => {
    const errs = validateProfileDraft({ ...valid, label: '', host: '', authRef: '' })
    expect(errs.label).toBeDefined()
    expect(errs.host).toBeDefined()
    expect(errs.authRef).toBeDefined()
  })

  it('bounds the port', () => {
    expect(validateProfileDraft({ ...valid, port: 0 }).port).toBeDefined()
    expect(validateProfileDraft({ ...valid, port: 99999 }).port).toBeDefined()
  })

  it('refuses an inlined credential smuggled onto the draft', () => {
    const dirty = { ...valid, password: 'hunter2' } as unknown as ProfileDraft
    expect(validateProfileDraft(dirty)._credential).toBeDefined()
    expect(Object.keys(validateProfileDraft(dirty)).length).toBeGreaterThan(0)
  })

  it('refuses an inlined credential whatever its key casing', () => {
    for (const key of ['Password', 'PRIVATEKEY', 'Secret']) {
      const dirty = { ...valid, [key]: 'hunter2' } as unknown as ProfileDraft
      expect(validateProfileDraft(dirty)._credential).toBeDefined()
    }
  })

  it('emptyDraft is a strict, port-22 starting point', () => {
    const d = emptyDraft()
    expect(d.port).toBe(22)
    expect(d.hostKeyPolicy).toBe('strict')
  })
})
