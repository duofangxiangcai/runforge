import type { ConnectorDescriptor } from '../registry/descriptor'
import type { BackendConnector, CallContext, ToolDef, ToolResult } from '../registry/spi'
import { ReadCache } from './read-cache'
import { ResilientRunner, type ResilienceOptions } from './resilience'

// The connector-axis NFR wrapper (DESIGN-0014-B §Non-functional). Decorates **any** `BackendConnector`
// (native or federated) with the two cross-cutting guarantees the axis requires, without the connector
// knowing about either:
//   - **reads** are served from a short-TTL cache keyed by `{connector, tool, args}` (the double-hop
//     mitigation); a `fresh` call bypasses it,
//   - **all** calls run through a per-connector circuit-breaker + timeout + retry (degradation is
//     isolated to the one backend),
//   - a **write invalidates** the connector's cached reads, so a create/advance/post is immediately
//     visible to the next read.
// It is itself a `BackendConnector`, so it drops in transparently wherever a connector is expected —
// the replaceability seam is preserved (external ids/capabilities are the wrapped connector's).
export class ConnectorRuntime implements BackendConnector {
  private readonly cache: ReadCache
  private readonly runner: ResilientRunner
  private readonly kinds: Map<string, ToolDef['kind']>

  constructor(
    private readonly inner: BackendConnector,
    opts: { ttlMs: number; resilience: ResilienceOptions; clock?: () => number },
  ) {
    const id = inner.descriptor().id
    this.cache = new ReadCache({ ttlMs: opts.ttlMs, clock: opts.clock })
    this.runner = new ResilientRunner(id, opts.resilience)
    this.kinds = new Map(inner.tools().map((t) => [t.name, t.kind]))
  }

  descriptor(): ConnectorDescriptor {
    return this.inner.descriptor()
  }

  tools(): ToolDef[] {
    return this.inner.tools()
  }

  async invoke(
    tool: string,
    input: Record<string, unknown> | undefined,
    ctx: CallContext,
  ): Promise<ToolResult> {
    const connectorId = this.inner.descriptor().id
    // `kinds` is a snapshot from the constructor: a tool renamed upstream, added later or declared
    // without a kind is absent from it. Reading that absence as a READ cached a missing write and
    // served every later call the first one's result. Only a declared read is cacheable or retried;
    // anything else is treated as a write.
    const isRead = this.kinds.get(tool) === 'read'
    const isWrite = !isRead
    const fresh = ctx.fresh === true
    // The principal is part of the key: each user reads the backend with their own credential, so one
    // user's cached answer is never another user's answer.
    const cacheKey = ReadCache.key(connectorId, tool, {
      principal: ctx.identity.username,
      input,
    })

    if (isRead && !fresh) {
      const cached = this.cache.get(cacheKey)
      if (cached.hit) {
        return cached.value as ToolResult
      }
      const result = await this.runner.run(() => this.inner.invoke(tool, input, ctx))
      this.cache.set(cacheKey, result)
      return result
    }

    try {
      // A write is attempted once: a timeout does not cancel the call in flight, so a retry could
      // perform it twice.
      return await this.runner.run(() => this.inner.invoke(tool, input, ctx), { retry: !isWrite })
    } finally {
      // Also when the write failed: a timed-out write may have landed.
      if (isWrite) {
        this.cache.invalidateConnector(connectorId)
      }
    }
  }

  get breakerState() {
    return this.runner.breakerState
  }

  get cacheSize(): number {
    return this.cache.size
  }
}
