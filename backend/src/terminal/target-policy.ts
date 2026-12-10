import { promises as dns } from 'node:dns'
import { BlockList, isIP } from 'node:net'

// Which hosts a terminal profile may point the backend's SSH client at (the backend dials out on the
// user's behalf, so an unchecked host is an SSRF/pivot primitive into whatever the backend can reach).
//
// Two layers:
//  - ALWAYS refused, whatever the env says: loopback, link-local (incl. the 169.254.169.254 cloud
//    metadata address) and the unspecified address.
//  - TERMINAL_ALLOWED_TARGETS, a comma-separated allowlist of hostnames and/or IPs/CIDRs, each with
//    an optional `:port` (IPv6 with a port is bracketed: `[fd00::/8]:22`). Unset or blank means no
//    allowlist: every target outside the always-refused ranges stays reachable, as before.

export class TargetRefusedError extends Error {}

export const ALLOWED_TARGETS_ENV = 'TERMINAL_ALLOWED_TARGETS'

const NEVER = new BlockList()
NEVER.addSubnet('127.0.0.0', 8, 'ipv4')
NEVER.addSubnet('169.254.0.0', 16, 'ipv4')
NEVER.addSubnet('0.0.0.0', 8, 'ipv4') // "this host": the unspecified address and its neighbours
NEVER.addAddress('::1', 'ipv6')
NEVER.addAddress('::', 'ipv6')
NEVER.addSubnet('fe80::', 10, 'ipv6')

interface Entry {
  host?: string // lowercase hostname
  net?: BlockList // single-rule list for an IP or CIDR
  port?: number
}

export function parseAllowedTargets(raw: string | undefined): Entry[] {
  return (raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map(parseEntry)
}

function parseEntry(token: string): Entry {
  let addr = token
  let port: number | undefined
  const bracket = /^\[(.+)\](?::(\d+))?$/.exec(token)
  if (bracket) {
    addr = bracket[1]
    port = bracket[2] ? Number(bracket[2]) : undefined
  } else if (token.split(':').length === 2) {
    const [a, p] = token.split(':')
    addr = a
    port = Number(p)
  }
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error(`${ALLOWED_TARGETS_ENV}: bad port in "${token}"`)
  }
  const [base, prefix] = addr.split('/')
  const family = isIP(base)
  if (!family) return { host: addr.toLowerCase(), port }
  const net = new BlockList()
  const fam = family === 6 ? 'ipv6' : 'ipv4'
  if (prefix === undefined) net.addAddress(base, fam)
  else {
    const bits = Number(prefix)
    if (!Number.isInteger(bits) || bits < 0 || bits > (family === 6 ? 128 : 32)) {
      throw new Error(`${ALLOWED_TARGETS_ENV}: bad prefix in "${token}"`)
    }
    net.addSubnet(base, bits, fam)
  }
  return { net, port }
}

const familyOf = (ip: string) => (isIP(ip) === 6 ? 'ipv6' : 'ipv4')
export const isNeverAllowed = (ip: string) => NEVER.check(ip, familyOf(ip))

function refuse(host: string): never {
  throw new TargetRefusedError(`The SSH target ${host} is not allowed`)
}

// Profile create/update: early feedback from the literal alone, no DNS. A hostname that only a CIDR
// entry could admit passes here and is judged on its resolved address at connect time.
export function assertTargetLiteralAllowed(
  hostRaw: string,
  port: number,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const host = hostRaw.toLowerCase().replace(/^\[(.*)\]$/, '$1')
  if (host === 'localhost' || host.endsWith('.localhost')) refuse(hostRaw)
  const isIp = isIP(host) !== 0
  if (isIp && isNeverAllowed(host)) refuse(hostRaw)
  const all = parseAllowedTargets(env[ALLOWED_TARGETS_ENV])
  if (!all.length) return
  const ok = all
    .filter((e) => e.port === undefined || e.port === port)
    .some((e) =>
      isIp ? e.net?.check(host, familyOf(host)) : e.host === host || e.net !== undefined,
    )
  if (!ok) refuse(hostRaw)
}

export type Resolver = (host: string) => Promise<string[]>
const systemResolver: Resolver = async (host) =>
  (await dns.lookup(host, { all: true, verbatim: true })).map((a) => a.address)

// Connect time: resolve ONCE, judge the address, and return the IP the caller must dial — so the
// name cannot resolve to something else between the check and the connect (DNS rebinding).
export async function resolveAllowedTarget(
  host: string,
  port: number,
  env: NodeJS.ProcessEnv = process.env,
  resolve: Resolver = systemResolver,
): Promise<string> {
  const bare = host.replace(/^\[(.*)\]$/, '$1')
  const addrs = isIP(bare) ? [bare] : await resolve(bare)
  if (!addrs.length) throw new TargetRefusedError(`The SSH target ${host} did not resolve`)
  if (addrs.some(isNeverAllowed)) refuse(host)
  const ip = addrs[0]
  const raw = env[ALLOWED_TARGETS_ENV]
  const entries = parseAllowedTargets(raw)
  if (entries.length) {
    const ok = entries.some(
      (e) =>
        (e.port === undefined || e.port === port) &&
        (e.host !== undefined ? e.host === bare.toLowerCase() : e.net?.check(ip, familyOf(ip))),
    )
    if (!ok) refuse(host)
  }
  return ip
}
