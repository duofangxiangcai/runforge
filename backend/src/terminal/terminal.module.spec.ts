import { ConfigService } from '@nestjs/config'
import { TERMINAL_MASTER_KEY } from './encrypted-credential-store'
import { TerminalModule } from './terminal.module'

interface FactoryProvider {
  provide: unknown
  useFactory?: (...args: never[]) => unknown
}

// This module used to parse TERMINAL_SECRET_KEY with `config.getOrThrow`, which runs while the
// module is being CONSTRUCTED. A deployment that had not configured the terminal feature therefore
// did not get a disabled terminal — it got a service that would not start, and the only symptom
// was a clean Helm install, an Argo CD reporting `Synced`, and a container crash-looping on the
// name of an environment variable. On the target platform there is no settled path for a Secret to
// reach the namespace yet, so "not configured" is the expected first state, not a mistake.
//
// Read off the module's OWN provider metadata rather than re-declaring the factory here: a helper
// that is correct but no longer wired into this module would pass a test of the helper and still
// crash the Pod.
const masterKeyFactory = (): ((config: ConfigService) => unknown) => {
  const providers = (Reflect.getMetadata('providers', TerminalModule) ?? []) as FactoryProvider[]
  const found = providers.find((p) => p && p.provide === TERMINAL_MASTER_KEY)
  if (!found?.useFactory) {
    throw new Error('TerminalModule declares no factory for TERMINAL_MASTER_KEY')
  }
  return found.useFactory as (config: ConfigService) => unknown
}

// Both accessors, so a module still calling `getOrThrow` fails with the PRODUCTION message rather
// than "getOrThrow is not a function" — the point of the test is the symptom, not the stub.
const configWith = (value: string | undefined) =>
  ({
    get: (name: string) => (name === 'TERMINAL_SECRET_KEY' ? value : undefined),
    getOrThrow: (name: string) => {
      const v = name === 'TERMINAL_SECRET_KEY' ? value : undefined
      if (v === undefined) throw new Error(`Configuration key "${name}" does not exist`)
      return v
    },
  }) as unknown as ConfigService

describe('TerminalModule master key wiring', () => {
  it('starts with no key when TERMINAL_SECRET_KEY is unset', () => {
    expect(masterKeyFactory()(configWith(undefined))).toBeNull()
  })

  it('parses a configured key into the 32 bytes AES-256 wants', () => {
    expect(masterKeyFactory()(configWith('a'.repeat(64)))).toHaveLength(32)
  })

  it('still refuses to start on a key that is present but malformed', () => {
    expect(() => masterKeyFactory()(configWith('nope'))).toThrow(/TERMINAL_SECRET_KEY/)
  })
})
