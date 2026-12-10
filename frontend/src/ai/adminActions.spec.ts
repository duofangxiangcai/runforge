import { describe, expect, it } from 'vitest'
import providerController from '../../../backend/src/core/ai-provider/api/ai-provider.controller.ts?raw'
import adminController from '../../../backend/src/core/ai-provider/api/gateway-admin.controller.ts?raw'

// Every non-GET route of the `/ai-providers` controllers must be reachable from the UI: each is
// mapped to the store action that calls it, and that action must be called by a component that
// also has a UiButton or a dropdown command. A route nobody mapped reds here, so a new write
// route cannot ship without a button (I-24; same raw-text pattern as contractMirrors.crosscheck).
const components = import.meta.glob(['@/ai/*.vue', '@/views/AiProvidersView.vue'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>

/** controller handler name -> store action (stores/aiProviders.ts) */
const HANDLER_ACTION: Record<string, string> = {
  create: 'save',
  update: 'save',
  setCredential: 'setCredential',
  disable: 'disable',
  remove: 'remove',
  test: 'test',
  putGroup: 'setGroupRoute',
  putRoute: 'setRoute',
  undoRoute: 'undoRoute',
  clearRoute: 'clearRoute',
  settings: 'setVerificationMode',
  takeOver: 'takeOverLock',
  clearBlock: 'clearBlock',
  setPrices: 'savePrices',
}

const WRITE_ROUTE = /@(Post|Put|Patch|Delete)\(([^)]*)\)\s*(?:@\w+\([^)]*\)\s*)*async\s+(\w+)/g

function writeRoutes(text: string) {
  return [...text.matchAll(WRITE_ROUTE)].map((m) => ({ verb: m[1], path: m[2], handler: m[3] }))
}

/** Routes whose handler has no mapped action, or whose action no component wires to a button. */
function unreachable(controllerText: string, sources: string[]): string[] {
  return writeRoutes(controllerText).flatMap(({ verb, path, handler }) => {
    const route = `${verb.toUpperCase()} ${path} (${handler})`
    const action = HANDLER_ACTION[handler]
    if (!action) return [`${route}: no store action mapped`]
    const wired = sources.some(
      (s) => new RegExp(`store\\.${action}\\(`).test(s) && /<el-button|command|@click/.test(s),
    )
    return wired ? [] : [`${route}: store.${action} is not called from a component with a button`]
  })
}

describe('every write route of /ai-providers has a button', () => {
  const sources = Object.values(components)

  it('finds the routes and the components', () => {
    expect(writeRoutes(providerController).length).toBeGreaterThanOrEqual(6)
    expect(writeRoutes(adminController).length).toBeGreaterThanOrEqual(8)
    expect(sources.length).toBeGreaterThan(0)
  })

  it('maps and wires every non-GET route', () => {
    expect([
      ...unreachable(providerController, sources),
      ...unreachable(adminController, sources),
    ]).toEqual([])
  })

  it('reds on a route nobody mapped', () => {
    const fake = `${adminController}\n@Access('authenticated')\n@Post('x')\nasync extra() {}`
    expect(unreachable(fake, sources)).toEqual(["POST 'x' (extra): no store action mapped"])
  })

  it('reds on a mapped action no component calls', () => {
    expect(unreachable(adminController, [])).not.toEqual([])
  })
})
