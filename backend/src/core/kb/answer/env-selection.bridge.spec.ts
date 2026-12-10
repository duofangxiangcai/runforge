import { SecretStore } from '../../secrets/secret-store'
import * as opencodeText from '../../textgen/opencode-text'
import { bridgeTextModel, chooseProvider, selectStreamer } from './env-selection'

const KEYS = [
  'KB_ANSWER_PROVIDER',
  'TEXTGEN_BRIDGE_MODEL',
  'MODEL_BRIDGE_URL',
  'MODEL_BRIDGE_TOKEN',
]
const saved: Record<string, string | undefined> = {}
const secrets = new SecretStore()
const claude = () => '/usr/bin/claude'

function setEnv(values: Record<string, string | undefined>): void {
  for (const k of KEYS) {
    if (values[k] === undefined) delete process.env[k]
    else process.env[k] = values[k]
  }
}

const ready = {
  KB_ANSWER_PROVIDER: 'bridge',
  MODEL_BRIDGE_URL: 'http://127.0.0.1:3002/api/model-bridge/v1',
  MODEL_BRIDGE_TOKEN: 't',
}

describe('bridge provider selection (KB_ANSWER_PROVIDER=bridge)', () => {
  beforeEach(() => {
    for (const k of KEYS) saved[k] = process.env[k]
  })
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k]
      else process.env[k] = saved[k]
    }
  })

  it('is chosen only when named, never by auto-detection', () => {
    expect(chooseProvider('bridge', true, true)).toBe('bridge')
    setEnv({ ...ready, KB_ANSWER_PROVIDER: undefined })
    expect(bridgeTextModel()).toBeNull()
  })

  it('names bridge/sonnet by default and TEXTGEN_BRIDGE_MODEL when set', () => {
    setEnv(ready)
    expect(bridgeTextModel()).toBe('bridge/sonnet')
    setEnv({ ...ready, TEXTGEN_BRIDGE_MODEL: 'haiku' })
    expect(bridgeTextModel()).toBe('bridge/haiku')
  })

  it('serves tool-less text over HTTP, even with a claude CLI on the box, and never via opencode', () => {
    setEnv(ready)
    const spy = jest.spyOn(opencodeText, 'createOpenCodeTextStreamer')
    expect(selectStreamer(secrets, claude)).not.toBeNull()
    expect(spy).not.toHaveBeenCalled()
    spy.mockRestore()
  })

  it('is unavailable, not substituted, when the bridge URL or token is missing', () => {
    setEnv({ ...ready, MODEL_BRIDGE_TOKEN: undefined })
    expect(selectStreamer(secrets, claude)).toBeNull()
    setEnv({ ...ready, MODEL_BRIDGE_URL: undefined })
    expect(selectStreamer(secrets, claude)).toBeNull()
  })
})
