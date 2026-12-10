// Spawned by outbound-proxy.spec.ts (see the comment above fetchInChild there) as a fresh,
// single-realm Node process — not required, not imported. This file has to be a separate OS process
// rather than a function call, because the thing under test is exactly whether Node's built-in global
// fetch, in one realm, honours a dispatcher installProxyDispatcher installed via the same call
// main.ts and harness/runner/main.ts make. Reads TARGET_URL and the proxy variables from its own
// environment — the parent sets them via spawn's env option — and prints the response body on
// stdout so the parent can assert on it.
import { getGlobalDispatcher } from 'undici'
import { installProxyDispatcher } from '../net/outbound-proxy'

async function main(): Promise<void> {
  installProxyDispatcher()
  const target = process.env.TARGET_URL
  if (!target) throw new Error('TARGET_URL not set')
  // The outcome is captured rather than rethrown here, so the release below runs on BOTH paths and
  // still cannot overwrite what this child is reporting. The release used to sit after the fetch,
  // where a rejecting fetch or res.text() — a refused CONNECT, a DNS failure, a timeout, which is
  // exactly what these tests exercise — threw straight past it, leaving the dispatcher open on the
  // one path where the comment below matters most.
  let outcome: { ok: true; body: string } | { ok: false; error: unknown }
  try {
    const res = await fetch(target)
    outcome = { ok: true, body: await res.text() }
  } catch (error) {
    outcome = { ok: false, error }
  }
  try {
    // Releases the pool installProxyDispatcher (or its no-proxy default) opened above before this
    // process exits — an EnvHttpProxyAgent holds sockets and idle timers that outlive an un-closed
    // dispatcher, and closing it here lets the process exit naturally instead of needing
    // process.exit() (which would risk truncating the write below on a piped stdout, the same
    // reason harness/runner/main.ts avoids it for its own RESULT line).
    await getGlobalDispatcher().close()
  } catch (closeError) {
    // A failure to release must never replace the fetch failure the parent is waiting to read: a
    // `finally` would have done exactly that, and the parent would report the wrong error.
    if (outcome.ok) throw closeError
  }
  if (!outcome.ok) {
    throw outcome.error
  }
  process.stdout.write(outcome.body)
}

main().catch((err) => {
  process.stderr.write(err instanceof Error ? (err.stack ?? err.message) : String(err))
  process.exitCode = 1
})
