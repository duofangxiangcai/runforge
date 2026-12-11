import { connect } from 'node:net'

// Start-up egress probe (RNR §1.3, K-131): every allowed host reachable, the canary not.
// An entry is `host`, `host:port` or a URL; the default port is 443 (80 for http://).

export function hostPort(entry: string): { host: string; port: number } {
  if (/^[a-z]+:\/\//i.test(entry)) {
    const u = new URL(entry)
    return { host: u.hostname, port: Number(u.port) || (u.protocol === 'http:' ? 80 : 443) }
  }
  const m = /^(.+):(\d+)$/.exec(entry)
  return m ? { host: m[1], port: Number(m[2]) } : { host: entry, port: 443 }
}

export function reachable(entry: string, timeoutMs = 3000): Promise<boolean> {
  const { host, port } = hostPort(entry)
  return new Promise((done) => {
    const s = connect({ host, port })
    const end = (v: boolean) => {
      s.destroy()
      done(v)
    }
    s.setTimeout(timeoutMs, () => end(false))
    s.on('connect', () => end(true))
    s.on('error', () => end(false))
  })
}

export async function probeEgress(
  p: { allow: string[]; canary: string },
  probe = reachable,
): Promise<{ ok: true } | { ok: false; detail: string }> {
  const [canaryOpen, ...allowed] = await Promise.all([
    probe(p.canary),
    ...p.allow.map((a) => probe(a)),
  ])
  if (canaryOpen) return { ok: false, detail: `canary ${p.canary} reachable` }
  const blocked = p.allow.filter((_, i) => !allowed[i])
  return blocked.length
    ? { ok: false, detail: `allowed host(s) unreachable: ${blocked.join(', ')}` }
    : { ok: true }
}
