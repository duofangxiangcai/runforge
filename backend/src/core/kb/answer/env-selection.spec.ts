import { chooseProvider, selectStreamer } from './env-selection'
import { SecretStore } from '../../secrets/secret-store'

describe('chooseProvider (API key first)', () => {
  it('honors an explicit env override regardless of what is available', () => {
    expect(chooseProvider('template', true, true)).toBe('template')
    expect(chooseProvider('anthropic', false, false)).toBe('anthropic')
    expect(chooseProvider('cli', false, false)).toBe('cli')
  })

  it('ignores an unrecognised env value and auto-selects', () => {
    expect(chooseProvider('bogus', true, true)).toBe('anthropic')
  })

  it('prefers the API key over the local CLI when both exist', () => {
    expect(chooseProvider(undefined, true, true)).toBe('anthropic')
    expect(chooseProvider('cli', true, true)).toBe('cli')
  })

  it('uses the local CLI when the claude binary is found and there is no key', () => {
    expect(chooseProvider(undefined, true, false)).toBe('cli')
  })

  it('falls back to the API key when no CLI is found but a key exists', () => {
    expect(chooseProvider(undefined, false, true)).toBe('anthropic')
  })

  it('falls back to the template when neither CLI nor key is available', () => {
    expect(chooseProvider(undefined, false, false)).toBe('template')
  })
})

describe('selectStreamer', () => {
  it('returns a streamer when a claude bin is found (CLI-first, no key needed)', () => {
    const secrets = new SecretStore()
    const streamer = selectStreamer(secrets, () => 'claude')
    expect(typeof streamer).toBe('function')
  })

  it('returns a streamer from the API key when no CLI but a key exists', () => {
    const secrets = new SecretStore()
    secrets.provide('anthropic.api-key', { kind: 'token', value: 'sk-test' })
    const streamer = selectStreamer(secrets, () => null)
    expect(typeof streamer).toBe('function')
  })

  it('returns null when neither CLI nor key is available', () => {
    const secrets = new SecretStore()
    expect(selectStreamer(secrets, () => null)).toBeNull()
  })
})
