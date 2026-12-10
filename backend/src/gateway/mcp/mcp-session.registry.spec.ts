import { Logger } from '@nestjs/common'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { MAX_MCP_SESSIONS, McpSessionRegistry } from './mcp-session.registry'
import type { ToolGatewayService } from '../tool-gateway.service'

const gateway = {
  list: () => [],
  invoke: async () => ({ tool: 't', outcome: 'ok', data: null }),
} as unknown as ToolGatewayService

describe('McpSessionRegistry', () => {
  it('returns nothing for an unknown or absent session id', () => {
    const reg = new McpSessionRegistry(gateway)
    expect(reg.get('nope')).toBeUndefined()
    expect(reg.get(undefined)).toBeUndefined()
    expect(reg.get('')).toBeUndefined()
    expect(reg.size).toBe(0)
  })

  // The id is minted by the SDK while it handles `initialize`, so a transport that has only just
  // been opened is not addressable yet — registration happens in the callback, one request later.
  // The registered-and-addressable half is proven over real HTTP in mcp.controller.spec.ts.
  it('opens a transport that is not registered until a session id exists', async () => {
    const reg = new McpSessionRegistry(gateway)
    const transport = await reg.open()
    expect(transport).toBeDefined()
    expect(transport.sessionId).toBeUndefined()
    expect(reg.size).toBe(0)
    // Not `closeAll`: it only sees REGISTERED transports, and this one never became a session.
    await reg.discardIfUnopened(transport)
  })

  // Without this the registry would hand back a transport nobody is listening on: every request
  // would parse fine and answer nothing. `Server.connect()` is what installs the message handler,
  // so its presence is the observable proof a server was attached.
  it('connects an MCP server to the transport it opens', async () => {
    const reg = new McpSessionRegistry(gateway)
    const transport = await reg.open()
    expect(typeof transport.onmessage).toBe('function')
    await reg.discardIfUnopened(transport)
  })

  // This used to be called 'closeAll drops every session' and could not fail: `open()` on its own
  // registers NOTHING (the id only exists once the SDK has handled `initialize`), so `closeAll` here
  // iterates an empty map, and `size === 0` was already true before it was called — the loop inside
  // `closeAll` was unobserved by every assertion in this file. It still is, because it takes real
  // sessions to see it: that half is pinned over real HTTP in mcp.controller.spec.ts, 'closeAll, on
  // shutdown'. What this file CAN see is the call site — that Nest's shutdown hook delegates at all,
  // which an empty `onModuleDestroy` body satisfied just as well as the real one.
  it('delegates the Nest shutdown hook to closeAll', async () => {
    const reg = new McpSessionRegistry(gateway)
    const closeAll = jest.spyOn(reg, 'closeAll')
    const stranded = await reg.open()
    await expect(reg.onModuleDestroy()).resolves.toBeUndefined()
    expect(closeAll).toHaveBeenCalledTimes(1)
    // The transport `open()` returned never became a session, so `closeAll` could not see it — that
    // is exactly what `discardIfUnopened` exists for, and it is how this suite avoids leaking it.
    await reg.discardIfUnopened(stranded)
  })

  // The endpoint is unauthenticated by the §6 ruling, and every session holds a Server plus a
  // transport for as long as the process lives. A client that never sends DELETE (a crashed editor,
  // a killed Pod) leaves one behind, so the count has to be bounded by something.
  it('declares a session ceiling', () => {
    expect(MAX_MCP_SESSIONS).toBeGreaterThan(0)
    expect(Number.isInteger(MAX_MCP_SESSIONS)).toBe(true)
  })

  // The two pools (UC-HARN-11): the actual eviction-isolation behaviour needs a session that is
  // REGISTERED, and `open()` on its own never registers one — the comments on the tests above are
  // explicit that registration only happens once the SDK has handled a real `initialize` over HTTP.
  // A same-file test that skipped that (calling `open()` then reading `transport.sessionId`
  // synchronously) would find `sessionId` still `undefined` and prove nothing. That real behaviour —
  // an agent burst cannot evict an editor session, and eviction within the agent pool stays within
  // it — is pinned over real HTTP in mcp.controller.spec.ts, 'the session ceiling' describe block,
  // the same place the single-pool LRU-vs-FIFO distinction is already pinned for the same reason.
  //
  // What IS a same-file, no-HTTP fact: the constructor takes two independent caps rather than one,
  // and `size` still reports the total across both pools with no session opened at all.
  it('accepts two independent pool caps, with size starting at zero across both', () => {
    const registry = new McpSessionRegistry(gateway, { maxAgentSessions: 2, maxEditorSessions: 1 })
    expect(registry.size).toBe(0)
  })
})

describe('McpSessionRegistry failure paths', () => {
  afterEach(() => {
    jest.restoreAllMocks()
    delete process.env.MCP_AGENT_SESSIONS
  })

  // `typeof null === 'object'`: a null owner used to throw on `owner.kind` instead of searching
  // both pools the way an omitted one does.
  it('treats a null owner like an omitted one', () => {
    const reg = new McpSessionRegistry(gateway)
    expect(reg.get('nope', null as never)).toBeUndefined()
  })

  // A rejected connect used to leave the transport and its Server unclosed and unregistered: the
  // caller never gets it back, so it never reaches discardIfUnopened.
  it('closes the transport when connecting the server fails', async () => {
    jest
      .spyOn(StreamableHTTPServerTransport.prototype, 'start')
      .mockRejectedValue(new Error('connect failed'))
    const close = jest.spyOn(StreamableHTTPServerTransport.prototype, 'close')
    const reg = new McpSessionRegistry(gateway)
    await expect(reg.open()).rejects.toThrow('connect failed')
    expect(close).toHaveBeenCalledTimes(1)
    expect(reg.size).toBe(0)
  })

  it('logs a failed close of an unopened transport instead of swallowing it', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const reg = new McpSessionRegistry(gateway)
    const transport = await reg.open()
    jest.spyOn(transport, 'close').mockRejectedValue(new Error('close failed'))
    await reg.discardIfUnopened(transport)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('close failed'))
  })

  it('warns at boot when the two pools add up past MAX_MCP_SESSIONS', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    process.env.MCP_AGENT_SESSIONS = '480'
    new McpSessionRegistry(gateway)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('total 496'))
  })

  it('stays quiet at the default pool sizes', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    new McpSessionRegistry(gateway)
    expect(warn).not.toHaveBeenCalled()
  })
})
