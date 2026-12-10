import { describe, expect, it } from 'vitest'
import mainSource from './main.ts?raw'

// main.ts mounts the whole application and cannot be imported by a spec. What matters about it here
// is one wiring fact: the global 401 hook is installed in production, after Pinia exists (the hook
// reaches the auth store) and before the app mounts (so the first data call is already covered).
// Every match is anchored to a whole statement line, so a comment mentioning the call does not
// satisfy it.
function lineIndex(pattern: RegExp): number {
  const match = pattern.exec(mainSource)
  return match ? match.index : -1
}

describe('main.ts wiring', () => {
  it('installs the 401 hook after Pinia and before the app mounts', () => {
    const pinia = lineIndex(/^app\.use\(createPinia\(\)\)\s*$/m)
    const hook = lineIndex(/^installUnauthorizedHook\(\)\s*$/m)
    const mount = lineIndex(/^app\.mount\('#app'\)\s*$/m)
    expect(pinia).toBeGreaterThan(-1)
    expect(hook).toBeGreaterThan(pinia)
    expect(mount).toBeGreaterThan(hook)
    expect(mainSource).toMatch(
      /^import \{ installUnauthorizedHook \} from '\.\/auth\/unauthorizedHook'\s*$/m,
    )
  })
})
