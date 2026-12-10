import { EnvHttpProxyAgent, setGlobalDispatcher } from 'undici'

// The Kubernetes VLAN has no direct internet route: everything outbound goes through the Foundation
// forward proxy, and the charts set HTTP_PROXY / HTTPS_PROXY / NO_PROXY for it. Node's built-in
// fetch ignores all three unless something installs a dispatcher, and NODE_USE_ENV_PROXY is not
// that something: it is experimental where it works at all, it is never set anywhere in this repo,
// and it was rejected as the mechanism (design record below). It was also measured SILENTLY inert —
// no error, no warning, no effect — on node:20-alpine (v20.20.2), which backend/Dockerfile was
// built on before it moved to node:22-alpine. So without this module a correct credential never
// leaves the cluster, and the failure reads as a wrong credential.
//
// Shape follows core/tls/extra-ca.ts: a pure function that decides, and a thin installer that acts.
// Design record: docs/superpowers/specs/2026-09-04-egress-proxy-design.md.

export interface ProxyPlan {
  httpProxy: string
  httpsProxy: string
  // The hosts that must NOT go through the proxy, already split and trimmed.
  bypass: string[]
}

// WHOLE-BRANCH REVIEW / IMPORTANT 3. The one safe rendering of a proxy URL for a log line. Both
// entry points printed `plan.httpProxy` verbatim, and `http://user:pass@host:8888` is an ordinary
// form of an authenticated forward proxy — the chart values carry no userinfo today, so this was
// latent rather than live, which is exactly when it is cheap to close. §5 C of the design record
// invokes `security.md` for this change on the grounds that it decides the path credentials travel
// out of the cluster; a credential printed at boot has travelled nowhere and leaked anyway.
//
// Same shape as `displayServer` (harness/workspace/k8s-transport.ts) rather than a call to it:
// `core/` must not depend on `harness/`, and the second caller is the in-pod runner, which has no
// business loading the k8s exec socket and https client to render one line. One difference is worth
// naming — the userinfo on a kubeconfig server URL is dropped before the request and is therefore
// only ever leaked, while undici really does use this one (as a `Proxy-Authorization` header), so
// here the string in the log is a WORKING credential.
//
// Never throws: it is called while building a log line, and a log line must not be able to change
// control flow.
export function displayProxy(proxy: string): string {
  try {
    const url = new URL(proxy)
    return `${url.protocol}//${url.host}`
  } catch {
    return '(an unparseable proxy URL)'
  }
}

// undici matches NO_PROXY on host names, a leading-dot suffix, a literal IP or `host:port` — never
// on a range. `10.0.0.0/8` therefore matches nothing at all and says so to nobody. `host:8080` must
// not trip this, which is why the digits have to be preceded by a slash.
const CIDR_SUFFIX = /\/\d{1,3}$/

// Reads the environment it is handed rather than process.env, so the decision is testable without a
// global. Returns null when no proxy is configured at all — that is the local-development and
// unit-test path, and it must stay byte-for-byte what it is today.
export function proxyPlan(env: NodeJS.ProcessEnv): ProxyPlan | null {
  const httpProxy = (env.HTTP_PROXY ?? env.http_proxy ?? '').trim()
  const httpsProxy = (env.HTTPS_PROXY ?? env.https_proxy ?? '').trim() || httpProxy
  if (!httpProxy && !httpsProxy) return null

  const bypass = (env.NO_PROXY ?? env.no_proxy ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)

  const cidrs = bypass.filter((entry) => CIDR_SUFFIX.test(entry))
  if (cidrs.length > 0) {
    // Fail at startup rather than misrouting one service quietly for a week — the same call
    // core/tls/extra-ca.ts makes for a bad CA path, and for the same reason.
    throw new Error(
      `refusing to start: NO_PROXY contains ${cidrs.join(', ')}. A CIDR matches nothing here — ` +
        'name every internal host individually, or use a leading-dot suffix.',
    )
  }

  return { httpProxy: httpProxy || httpsProxy, httpsProxy, bypass }
}

// Installs ONE dispatcher for the whole process. Not a per-client agent: backend/src holds 19
// constructor-injected `fetch` seams, two direct `await fetch(` calls and three `new Anthropic()`
// constructions (the two answer streamers and the panel reviewer's API transport), and the gaps
// document records that the second Anthropic site was missed on the first pass: "a per-client fix
// that touches only one of them leaves a silent path".
//
// The matching is undici's own and deliberately not ours: the `claude` CLI runs as a child process
// in the same Pod and matches these same variables with its own implementation. Two matchers on one
// path disagree silently, so there is one matcher and the CONFIGURATION is what gets corrected.
export function installProxyDispatcher(env: NodeJS.ProcessEnv = process.env): ProxyPlan | null {
  const plan = proxyPlan(env)
  if (!plan) return null
  setGlobalDispatcher(
    new EnvHttpProxyAgent({
      httpProxy: plan.httpProxy,
      httpsProxy: plan.httpsProxy,
      noProxy: plan.bypass.join(','),
    }),
  )
  return plan
}
