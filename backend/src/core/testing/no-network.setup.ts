// Jest `setupFiles` entry: no spec may reach a non-loopback host. A model call that escapes a mock
// would be a paid call, so the real send paths are wrapped to fail loudly instead:
//   - `globalThis.fetch` (Node's built-in client has its own dispatcher, out of reach from here),
//   - `http(s).request` / `http(s).get`,
//   - undici's global dispatcher (the `undici` package, which the backend imports directly).
// Loopback (127.0.0.0/8, ::1, localhost) stays open: the mock upstream and the bridge listen there.
// `import = require` hands over the real CJS module object; `import * as` would give a read-only
// namespace copy, and the wrappers below have to replace the properties on the module itself.
/* eslint-disable @typescript-eslint/no-require-imports */
import http = require('node:http')
import https = require('node:https')
import { Agent, buildConnector, setGlobalDispatcher } from 'undici'

export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase()
  return (
    h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h) || h === '::ffff:127.0.0.1'
  )
}

function refuse(host: string): never {
  throw new Error(`no-network guard: spec tried to reach non-loopback host "${host}"`)
}

function check(host: string): void {
  if (!isLoopbackHost(host)) refuse(host)
}

function hostOf(input: unknown): string | undefined {
  if (typeof input === 'string') {
    try {
      return new URL(input).hostname
    } catch {
      return undefined
    }
  }
  if (input instanceof URL) return input.hostname
  if (input && typeof input === 'object') {
    const o = input as { url?: string; hostname?: string; host?: string; socketPath?: string }
    if (o.socketPath) return 'localhost'
    if (typeof o.url === 'string') return hostOf(o.url)
    // `host` may carry a port ("example.com:80"); `hostname` wins when both are set.
    const raw = o.hostname ?? o.host
    if (typeof raw === 'string') return raw.replace(/:\d+$/, '')
    return 'localhost'
  }
  return undefined
}

const realFetch = globalThis.fetch
globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  try {
    const host = hostOf(input)
    if (host) check(host)
  } catch (e) {
    return Promise.reject(e)
  }
  return realFetch(input, init)
}) as typeof fetch

for (const mod of [http, https] as const) {
  for (const name of ['request', 'get'] as const) {
    const real = mod[name] as (...a: unknown[]) => unknown
    ;(mod as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
      const host = hostOf(args[0])
      if (host) check(host)
      return real.apply(mod, args)
    }
  }
}

const connector = buildConnector({})
setGlobalDispatcher(
  new Agent({
    connect: (opts, cb) => {
      if (isLoopbackHost(String(opts.hostname))) return connector(opts, cb)
      // undici's connector contract: report through the callback, never throw.
      cb(
        new Error(`no-network guard: spec tried to reach non-loopback host "${opts.hostname}"`),
        null,
      )
    },
  }),
)
