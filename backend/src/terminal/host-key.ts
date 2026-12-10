import type { HostKeyPolicy } from './connection-profile'

// Host-key verification — the MITM defence (DESIGN-0022 §Connect sequence / §Risks "MITM / host-key").
// A pure decision over (policy, the key we have on record for this host, the key the server just
// presented). The SSH proxy calls this before trusting a connection and **refuses on `mismatch`**,
// auditing the refusal. No I/O — the known-hosts lookup/persist is the caller's (the proxy's) job.

export type HostKeyVerdict =
  | { decision: 'ok' } // known host, key matches
  | { decision: 'trusted' } // tofu: first sight of this host, remember this key
  | { decision: 'mismatch'; reason: string } // refuse — possible MITM, or unknown under strict

export function verifyHostKey(
  policy: HostKeyPolicy,
  knownKey: string | undefined,
  presentedKey: string,
): HostKeyVerdict {
  if (knownKey !== undefined) {
    // We have a key on record for this host (either policy): it must match exactly.
    return knownKey === presentedKey
      ? { decision: 'ok' }
      : { decision: 'mismatch', reason: 'host key does not match the key on record' }
  }

  // First time we see this host.
  if (policy === 'tofu') {
    return { decision: 'trusted' } // trust-on-first-use — caller persists `presentedKey`
  }
  // strict: an unknown host is refused — its key must be provisioned out-of-band first.
  return {
    decision: 'mismatch',
    reason: 'unknown host under strict policy (no host key on record)',
  }
}
