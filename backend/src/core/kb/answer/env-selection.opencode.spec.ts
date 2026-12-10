import * as opencodeText from '../../textgen/opencode-text'
import { SecretStore } from '../../secrets/secret-store'
import { chooseProvider, openCodeTextModel, selectStreamer } from './env-selection'

const KEYS = [
  'KB_ANSWER_PROVIDER',
  'TEXTGEN_OPENCODE_MODEL',
  'HARNESS_OPENCODE_API_KEY',
  'HARNESS_OPENCODE_PROVIDER',
]
const saved: Record<string, string | undefined> = {}
const secrets = new SecretStore()
const noBin = () => null

function setEnv(values: Record<string, string | undefined>): void {
  for (const k of KEYS) {
    if (values[k] === undefined) delete process.env[k]
    else process.env[k] = values[k]
  }
}

describe('opencode provider selection', () => {
  beforeEach(() => {
    for (const k of KEYS) saved[k] = process.env[k]
  })
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  const ready = {
    KB_ANSWER_PROVIDER: 'opencode',
    TEXTGEN_OPENCODE_MODEL: 'openrouter/x/y',
    HARNESS_OPENCODE_API_KEY: 'k',
    HARNESS_OPENCODE_PROVIDER: 'openrouter',
  }
  const all = () => [selectStreamer(secrets, noBin)]

  it('auto-detection never picks opencode', () => {
    expect(chooseProvider(undefined, true, false)).toBe('cli')
    expect(chooseProvider(undefined, false, true)).toBe('anthropic')
    expect(chooseProvider('opencode', true, true)).toBe('opencode')
    setEnv({ TEXTGEN_OPENCODE_MODEL: 'm', HARNESS_OPENCODE_API_KEY: 'k' })
    expect(openCodeTextModel()).toBeNull()
    expect(all().every((s) => s === null)).toBe(true)
  })

  it('picks the claude CLI, not opencode, when unset and a binary is found', () => {
    setEnv({ TEXTGEN_OPENCODE_MODEL: 'm', HARNESS_OPENCODE_API_KEY: 'k' })
    const spy = jest.spyOn(opencodeText, 'createOpenCodeTextStreamer')
    expect(selectStreamer(secrets, () => '/usr/bin/claude')).not.toBeNull()
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('serves tool-less answers over HTTP', () => {
    setEnv(ready)
    const spy = jest.spyOn(opencodeText, 'createOpenCodeTextStreamer')
    expect(selectStreamer(secrets, noBin)).not.toBeNull()
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('has no HTTP streamer when the key belongs to another provider', () => {
    setEnv({ ...ready, HARNESS_OPENCODE_PROVIDER: 'opencode-go' })
    expect(selectStreamer(secrets, noBin)).toBeNull()
  })

  it('treats a whitespace-only key as missing', () => {
    setEnv({ ...ready, HARNESS_OPENCODE_API_KEY: '  ' })
    expect(openCodeTextModel()).toBeNull()
  })

  it('returns the streamer when model and key are set', () => {
    setEnv(ready)
    expect(all().every((s) => s !== null)).toBe(true)
  })

  it.each(['TEXTGEN_OPENCODE_MODEL', 'HARNESS_OPENCODE_API_KEY'])('is null without %s', (name) => {
    setEnv({ ...ready, [name]: '' })
    expect(openCodeTextModel()).toBeNull()
    expect(all().every((s) => s === null)).toBe(true)
  })
})
