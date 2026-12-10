import { ForbiddenException } from '@nestjs/common'
import type { ConnectorDescriptor } from '../registry/descriptor'
import type { BackendConnector, CallContext, ToolDef, ToolResult } from '../registry/spi'
import { ConnectorRuntime } from './connector-runtime'

const desc: ConnectorDescriptor = {
  id: 'spy',
  kind: 'connector',
  contractVersion: '1.0.0',
  displayName: 'spy',
  location: 'local',
  status: 'enabled',
  capabilities: ['spy.thing.read', 'spy.thing.write'],
  tags: [],
  mode: 'native',
}

// A counting fake connector so we can assert exactly how often the backend was actually hit.
class SpyConnector implements BackendConnector {
  reads = 0
  writes = 0
  fail = false

  descriptor(): ConnectorDescriptor {
    return desc
  }
  tools(): ToolDef[] {
    return [
      { name: 'spy.thing.read', kind: 'read', action: 'thing.read', title: 'read' },
      { name: 'spy.thing.write', kind: 'write', action: 'thing.write', title: 'write' },
    ]
  }
  invoke(tool: string, input: Record<string, unknown> | undefined): Promise<ToolResult> {
    if (this.fail) {
      return Promise.reject(new Error('down'))
    }
    if (tool === 'spy.thing.write') {
      this.writes++
    } else {
      this.reads++
    }
    return Promise.resolve({ tool, outcome: 'ok', data: { tool, input, n: this.reads } })
  }
}

const ctx: CallContext = { identity: { username: 'wang', role: 'CN Developer' } }
const runtime = (inner: SpyConnector) =>
  new ConnectorRuntime(inner, {
    ttlMs: 1000,
    clock: () => 0,
    resilience: {
      timeoutMs: 1000,
      maxRetries: 0,
      baseDelayMs: 1,
      failureThreshold: 1,
      resetMs: 100,
      clock: () => 0,
      rng: () => 0,
    },
  })

describe('ConnectorRuntime', () => {
  it('serves a repeated read from cache (one backend hit)', async () => {
    const inner = new SpyConnector()
    const rt = runtime(inner)
    await rt.invoke('spy.thing.read', { id: '1' }, ctx)
    await rt.invoke('spy.thing.read', { id: '1' }, ctx)
    expect(inner.reads).toBe(1)
  })

  it('treats different args as different cache entries', async () => {
    const inner = new SpyConnector()
    const rt = runtime(inner)
    await rt.invoke('spy.thing.read', { id: '1' }, ctx)
    await rt.invoke('spy.thing.read', { id: '2' }, ctx)
    expect(inner.reads).toBe(2)
  })

  it('bypasses the cache for a fresh read and does not populate it', async () => {
    const inner = new SpyConnector()
    const rt = runtime(inner)
    await rt.invoke('spy.thing.read', { id: '1' }, { ...ctx, fresh: true })
    await rt.invoke('spy.thing.read', { id: '1' }, { ...ctx, fresh: true })
    expect(inner.reads).toBe(2)
    expect(rt.cacheSize).toBe(0)
  })

  it('invalidates cached reads after a write so the next read re-hits the backend', async () => {
    const inner = new SpyConnector()
    const rt = runtime(inner)
    await rt.invoke('spy.thing.read', { id: '1' }, ctx) // miss -> cached (reads=1)
    await rt.invoke('spy.thing.write', { id: '1' }, ctx) // write -> invalidate
    await rt.invoke('spy.thing.read', { id: '1' }, ctx) // miss again (reads=2)
    expect(inner.reads).toBe(2)
    expect(inner.writes).toBe(1)
  })

  it('trips its own breaker on backend failure (degradation isolated to this connector)', async () => {
    const inner = new SpyConnector()
    inner.fail = true
    const rt = runtime(inner)
    await expect(rt.invoke('spy.thing.read', {}, ctx)).rejects.toThrow('down')
    expect(rt.breakerState).toBe('open')
  })

  it('preserves the wrapped connector’s descriptor and tools (replaceability seam intact)', () => {
    const rt = runtime(new SpyConnector())
    expect(rt.descriptor().id).toBe('spy')
    expect(rt.tools().map((t) => t.name)).toEqual(['spy.thing.read', 'spy.thing.write'])
  })
})

const mueller: CallContext = { identity: { username: 'mueller', role: 'DE Developer' } }
const resilience = {
  timeoutMs: 1000,
  maxRetries: 2,
  baseDelayMs: 1,
  failureThreshold: 9,
  resetMs: 100,
  clock: () => 0,
  rng: () => 0,
}

describe('ConnectorRuntime with per-user backends', () => {
  it('does not share cached reads between principals', async () => {
    const inner = new SpyConnector()
    const rt = runtime(inner)
    await rt.invoke('spy.thing.read', { id: '1' }, ctx)
    await rt.invoke('spy.thing.read', { id: '1' }, mueller)
    expect(inner.reads).toBe(2)
    await rt.invoke('spy.thing.read', { id: '1' }, ctx)
    expect(inner.reads).toBe(2) // the first principal's entry is still its own
  })

  it('never retries a write', async () => {
    class FlakyWrite extends SpyConnector {
      attempts = 0
      invoke(tool: string, input: Record<string, unknown> | undefined): Promise<ToolResult> {
        if (tool === 'spy.thing.write') {
          this.attempts++
          return Promise.reject(new Error('timeout'))
        }
        return super.invoke(tool, input)
      }
    }
    const inner = new FlakyWrite()
    const rt = new ConnectorRuntime(inner, { ttlMs: 1000, clock: () => 0, resilience })
    await expect(rt.invoke('spy.thing.write', { id: '1' }, ctx)).rejects.toThrow('timeout')
    expect(inner.attempts).toBe(1)
  })

  it('drops cached reads even when the write failed (a timed-out write may have landed)', async () => {
    class FailsWrite extends SpyConnector {
      invoke(tool: string, input: Record<string, unknown> | undefined): Promise<ToolResult> {
        return tool === 'spy.thing.write'
          ? Promise.reject(new Error('boom'))
          : super.invoke(tool, input)
      }
    }
    const rt = new ConnectorRuntime(new FailsWrite(), {
      ttlMs: 1000,
      clock: () => 0,
      resilience: { ...resilience, maxRetries: 0 },
    })
    await rt.invoke('spy.thing.read', { id: '1' }, ctx)
    await expect(rt.invoke('spy.thing.write', { id: '1' }, ctx)).rejects.toThrow('boom')
    expect(rt.cacheSize).toBe(0)
  })

  it('does not count a 4xx answer toward the breaker', async () => {
    class Denies extends SpyConnector {
      invoke(): Promise<ToolResult> {
        return Promise.reject(new ForbiddenException('no permission'))
      }
    }
    const rt = runtime(new Denies()) // failureThreshold 1: one counted failure would open it
    await expect(rt.invoke('spy.thing.read', { id: '1' }, ctx)).rejects.toThrow('no permission')
    expect(rt.breakerState).toBe('closed')
    await expect(rt.invoke('spy.thing.read', { id: '2' }, mueller)).rejects.toThrow('no permission')
  })
})

// `this.kinds` is a snapshot taken in the constructor. A tool missing from it — renamed upstream,
// added after the snapshot, or simply declared without a kind — used to be read as a cacheable READ,
// because the test was `kind === 'write'` and `undefined === 'write'` is false. A write that is
// missing from the snapshot was therefore cached, and every later call was served the first call's
// result: the backend is never told about the second write. Only a tool the connector explicitly
// declares `read` may be cached.
describe('ConnectorRuntime does not fail open on an undeclared tool', () => {
  class UndeclaredConnector implements BackendConnector {
    calls = 0
    descriptor(): ConnectorDescriptor {
      return desc
    }
    tools(): ToolDef[] {
      return [{ name: 'spy.thing.read', kind: 'read', action: 'thing.read', title: 'read' }]
    }
    invoke(tool: string, _input: Record<string, unknown> | undefined): Promise<ToolResult> {
      this.calls++
      return Promise.resolve({ tool, outcome: 'ok', data: { n: this.calls } })
    }
  }

  const undeclaredRuntime = (inner: UndeclaredConnector) =>
    new ConnectorRuntime(inner, {
      ttlMs: 1000,
      clock: () => 0,
      resilience: {
        timeoutMs: 1000,
        maxRetries: 0,
        baseDelayMs: 1,
        failureThreshold: 1,
        resetMs: 100,
      },
    })

  it('reaches the backend every time for a tool that is not in the snapshot', async () => {
    const inner = new UndeclaredConnector()
    const rt = undeclaredRuntime(inner)
    await rt.invoke('spy.thing.renamed', { a: 1 }, ctx)
    await rt.invoke('spy.thing.renamed', { a: 1 }, ctx)
    expect(inner.calls).toBe(2)
  })

  it('caches nothing for a tool that is not in the snapshot', async () => {
    const inner = new UndeclaredConnector()
    const rt = undeclaredRuntime(inner)
    await rt.invoke('spy.thing.renamed', { a: 1 }, ctx)
    expect(rt.cacheSize).toBe(0)
  })

  it('still caches a tool the connector DOES declare read', async () => {
    const inner = new UndeclaredConnector()
    const rt = undeclaredRuntime(inner)
    await rt.invoke('spy.thing.read', { a: 1 }, ctx)
    await rt.invoke('spy.thing.read', { a: 1 }, ctx)
    expect(inner.calls).toBe(1)
  })
})
