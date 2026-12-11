import { load } from 'js-yaml'
import { errorMessage } from '../../../../core/util/error-message'
import { stripTrailingSlashes } from '../../../../core/util/trailing-slash'

// Parsing of the cluster credential. Pure functions plus an injected `readFile`, the same shape as
// `readHarnessConfig`: you can unit-test it without Nest, without a cluster and without touching a
// real file system — and this layer is precisely the place where "misconfigure it and every attempt
// fails".
//
// The rule: **whenever no usable credential can be parsed out, refuse at assembly time**; never go
// and connect carrying half a configuration. Connecting with half of it ends in a string of 401s —
// and on getJob a 401 is a K8sApiError, which K8sJobWorkspace then wraps into SubstrateUnreachable,
// so every attempt stays pending forever and not one word in the log says that the credential is
// the problem.

export interface K8sConnection {
  server: string
  // The one stamped into the manifest — the single source, see the comment on the K8sApiAdapter
  // constructor.
  namespace: string
  ca?: string
  clientCert?: string
  clientKey?: string
  token?: string
  // The file the bearer token above was read from, when there is one. It is carried out of here so
  // that the transport can read the token AGAIN on every request instead of using the one value
  // this function happened to see at boot: in-cluster the kubelet rewrites the projected token on
  // roughly an hourly cycle, and a token cached for the life of the process starts answering 401 to
  // every call an hour after the Deployment rolled — with the symptom being attempts that hang
  // rather than an error naming the credential (see `tokenReader`).
  tokenFile?: string
  insecureSkipTlsVerify: boolean
  // The namespace the credential brings along on its own — the kubeconfig's current-context, or
  // in-cluster the ServiceAccount's own namespace. It **takes no part in the decision**, it is only
  // carried out with it so that the caller can raise an alarm when the two disagree: operators most
  // likely assume that changing it switches the namespace.
  contextNamespace?: string
  source: 'kubeconfig' | 'in-cluster'
}

export type ReadFile = (path: string) => string

export interface K8sConnectionRequest {
  namespace?: string
  kubeconfig?: string
}

export function resolveK8sConnection(
  cfg: K8sConnectionRequest,
  env: Record<string, string | undefined>,
  readFile: ReadFile,
): K8sConnection {
  // The namespace is the anchor of this chain: the manifest stamps it, the adapter's paths splice it
  // in, and the reclaim selector searches inside it. Without it there is no "consistency" to speak
  // of, so it breaks off here rather than letting the adapter splice together a `namespaces//jobs`.
  if (!cfg.namespace) {
    throw new Error(
      'EXT_K8S_NAMESPACE (or HARNESS_K8S_NAMESPACE) is unset — there is no namespace to file Jobs under',
    )
  }
  if (cfg.kubeconfig) return fromKubeconfig(cfg.kubeconfig, cfg.namespace, readFile)
  // The in-cluster ServiceAccount. It was refused outright until the two faults that made it
  // unusable were closed, and both are named here so that reopening either one is a visible
  // regression rather than a rediscovery:
  //   1. the projected token used to be read once at boot and never again, so every call 401'd
  //      after the kubelet's ~1h rotation. It is not read here at all any more — `tokenFile` is
  //      carried out and `tokenReader` re-reads it per request.
  //   2. the chart shipped a ServiceAccount with no Role and no RoleBinding, so the identity could
  //      not create a Job even at minute zero. `charts/backend/templates/rbac.yaml` now ships the
  //      namespaced Role (jobs, configmaps, pods and pods/exec — the four the adapter calls, no
  //      more) and its binding, enabled by `harness.rbac.create`.
  if (env.KUBERNETES_SERVICE_HOST) {
    return inCluster(env, cfg.namespace, readFile)
  }
  throw new Error(
    'no Kubernetes credentials: EXT_K8S_KUBECONFIG (or HARNESS_K8S_KUBECONFIG) is unset and this process is not running ' +
      'inside a cluster (KUBERNETES_SERVICE_HOST is unset either)',
  )
}

// The three files the kubelet projects into every Pod that mounts its ServiceAccount token. They
// are constants rather than options: the paths are fixed by Kubernetes itself, and a deployment
// that wants a different credential has HARNESS_K8S_KUBECONFIG.
export const IN_CLUSTER_TOKEN_FILE = '/var/run/secrets/kubernetes.io/serviceaccount/token'
export const IN_CLUSTER_CA_FILE = '/var/run/secrets/kubernetes.io/serviceaccount/ca.crt'
export const IN_CLUSTER_NAMESPACE_FILE = '/var/run/secrets/kubernetes.io/serviceaccount/namespace'

function inCluster(
  env: Record<string, string | undefined>,
  namespace: string,
  readFile: ReadFile,
): K8sConnection {
  const host = env.KUBERNETES_SERVICE_HOST as string
  const port = env.KUBERNETES_SERVICE_PORT_HTTPS || env.KUBERNETES_SERVICE_PORT || '443'
  // An IPv6 service host arrives bare (`fd00::1`) and has to be bracketed, or `new URL` in the
  // transport reads everything after the first colon as the port and the connection goes to a host
  // that does not exist.
  const authority = host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`

  // Read once here **only to refuse a broken mount at assembly time** — the value is deliberately
  // not what the transport ends up sending (see `tokenFile` on K8sConnection). A Pod with
  // `automountServiceAccountToken: false` has KUBERNETES_SERVICE_HOST set like any other and no
  // token file at all, which is the likeliest way to arrive here with nothing usable.
  const token = mustRead(readFile, IN_CLUSTER_TOKEN_FILE, 'the ServiceAccount token').trim()
  if (!token) {
    throw new Error(
      `the ServiceAccount token at ${IN_CLUSTER_TOKEN_FILE} is empty — this Pod has no usable ` +
        'in-cluster credential (a Pod with automountServiceAccountToken: false looks exactly like ' +
        'this)',
    )
  }
  // No fallback to the system trust store: the API server presents the cluster CA, which is not in
  // it, so a missing ca.crt is a refusal rather than a connection that fails later with an opaque
  // certificate error.
  const ca = mustRead(readFile, IN_CLUSTER_CA_FILE, 'the cluster CA certificate')

  // Best effort, and deliberately so: it exists only to let the caller warn when the harness is
  // pointed at a namespace other than its own, and a missing file must not cost the credential.
  let contextNamespace: string | undefined
  try {
    contextNamespace = readFile(IN_CLUSTER_NAMESPACE_FILE).trim() || undefined
  } catch {
    contextNamespace = undefined
  }

  return {
    server: `https://${authority}`,
    namespace,
    ca,
    token,
    tokenFile: IN_CLUSTER_TOKEN_FILE,
    insecureSkipTlsVerify: false,
    contextNamespace,
    source: 'in-cluster',
  }
}

// The credential the transport actually sends, resolved per request rather than per process.
//
// WHY A FUNCTION AND NOT A STRING. A projected ServiceAccount token is short-lived by design (the
// kubelet refreshes it at about 80% of its lifetime, typically hourly) and the file under
// `/var/run/secrets/...` is swapped atomically underneath the running process. A token captured at
// boot therefore works for an hour and then makes every call 401 — which this component turns into
// K8sApiError → SubstrateUnreachable → "still running" forever, i.e. attempts that hang with
// nothing in the log naming the credential. Re-reading a file of a few kilobytes per API call costs
// microseconds; the sweep makes a handful of calls per tick, not thousands.
//
// A read failure falls back to the last value that worked instead of throwing: a token file that is
// briefly unreadable during a swap must not turn into a failed sweep, and a genuinely broken mount
// surfaces as a 401 from the API server, which is the accurate report.
export function tokenReader(conn: K8sConnection, readFile: ReadFile): () => string | undefined {
  const file = conn.tokenFile
  if (!file) return () => conn.token
  let last = conn.token
  return () => {
    try {
      const fresh = readFile(file).trim()
      if (fresh) last = fresh
    } catch {
      // keep `last`
    }
    return last
  }
}

// Untyped YAML from a kubeconfig, read field by field with explicit checks.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type KubeYaml = Record<string, any>

function parseKubeconfig(raw: string, path: string): KubeYaml {
  let parsed: unknown
  try {
    parsed = load(raw)
  } catch (err) {
    throw new Error(`cannot parse the kubeconfig at ${path}: ${yamlFault(err)}`)
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`the kubeconfig at ${path} is not a YAML mapping`)
  }
  return parsed as KubeYaml
}

// Credential forms that cannot be supported are refused by name, without exception. They are
// **not** "no credential" — silently treating them as no credential and connecting anyway gets you
// an anonymous session, and then every single call 403s.
function refuseUnsupportedAuth(user: KubeYaml, userName: unknown, path: string): void {
  for (const unsupported of ['exec', 'auth-provider'] as const) {
    if (user[unsupported]) {
      throw new Error(
        `user "${String(userName)}" in ${path} authenticates with an "${unsupported}" plugin, ` +
          'which this adapter does not support — give it a ServiceAccount token or a client ' +
          'certificate instead',
      )
    }
  }
}

// A kubeconfig can point at a token FILE too, and such a file is rotated by whatever wrote it
// for the same reasons the projected one is — so it is carried out as `tokenFile` and re-read per
// request, exactly like the in-cluster credential. An inline token wins; the file is only read
// when there is none.
function userToken(
  readFile: ReadFile,
  user: KubeYaml,
): { token: string | undefined; tokenFile: string | undefined } {
  const tokenFile =
    typeof user.tokenFile === 'string' && user.tokenFile ? user.tokenFile : undefined
  if (typeof user.token === 'string' && user.token) return { token: user.token, tokenFile }
  if (tokenFile) return { token: mustRead(readFile, tokenFile, 'the token file'), tokenFile }
  return { token: undefined, tokenFile }
}

function fromKubeconfig(path: string, namespace: string, readFile: ReadFile): K8sConnection {
  const raw = mustRead(readFile, path, 'the kubeconfig')
  const doc = parseKubeconfig(raw, path)

  const contextName = doc['current-context']
  if (typeof contextName !== 'string' || !contextName) {
    throw new Error(`the kubeconfig at ${path} declares no current-context`)
  }
  const context = named(doc.contexts, contextName)?.context as KubeYaml | undefined
  if (!context) {
    throw new Error(`the kubeconfig at ${path} has no context named "${contextName}"`)
  }
  const cluster = named(doc.clusters, context.cluster)?.cluster as KubeYaml | undefined
  if (!cluster) {
    throw new Error(
      `the kubeconfig at ${path} has no cluster named "${String(context.cluster)}" (referenced by ` +
        `context "${contextName}")`,
    )
  }
  const server = cluster.server
  if (typeof server !== 'string' || !server) {
    throw new Error(`cluster "${String(context.cluster)}" in ${path} declares no server`)
  }
  const user = (named(doc.users, context.user)?.user ?? {}) as KubeYaml

  refuseUnsupportedAuth(user, context.user, path)

  const clientCert = materialise(readFile, user, 'client-certificate')
  const clientKey = materialise(readFile, user, 'client-key')
  const { token, tokenFile } = userToken(readFile, user)
  if (!token && !(clientCert && clientKey)) {
    throw new Error(
      `user "${String(context.user)}" in ${path} carries no credential this adapter can use ` +
        '(expected a token/tokenFile, or a client-certificate plus client-key)',
    )
  }

  return {
    // Trim off the trailing slash: all paths start with `/`, and without trimming it you splice
    // together `https://host//apis/...`.
    server: stripTrailingSlashes(server),
    namespace,
    ca: materialise(readFile, cluster, 'certificate-authority'),
    clientCert,
    clientKey,
    token,
    tokenFile,
    insecureSkipTlsVerify: cluster['insecure-skip-tls-verify'] === true,
    contextNamespace: typeof context.namespace === 'string' ? context.namespace : undefined,
    source: 'kubeconfig',
  }
}

// Every certificate item in a kubeconfig has two spellings: `<key>-data` (base64 inline) and `<key>`
// (a file path).
function materialise(readFile: ReadFile, holder: KubeYaml, key: string): string | undefined {
  const inline = holder[`${key}-data`]
  if (typeof inline === 'string' && inline) return Buffer.from(inline, 'base64').toString('utf8')
  const file = holder[key]
  if (typeof file === 'string' && file) return mustRead(readFile, file, `"${key}"`)
  return undefined
}

function named(list: unknown, name: unknown): KubeYaml | undefined {
  if (!Array.isArray(list)) return undefined
  return list.find((entry) => entry?.name === name)
}

function mustRead(readFile: ReadFile, path: string, what: string): string {
  try {
    return readFile(path)
  } catch (err) {
    throw new Error(`cannot read ${what} at ${path}: ${message(err)}`)
  }
}

function message(err: unknown): string {
  return errorMessage(err)
}

// FIX ROUND 1 / CRITICAL 2. **Never** `err.message` for a YAML fault. js-yaml 4.x's `formatError`
// appends `mark.snippet` — up to five lines of the *source around the syntax error* — to a
// YAMLException's message whenever it is not built in compact mode, and `load()` is not. That
// message used to be interpolated straight into the throw above and logged at **error** level by
// harness.module.ts, so a hand-edited kubeconfig with a syntax error next to `client-key-data:` or
// `token:` printed the cluster admin private key into the log. That is the single most likely
// first-deploy mistake, and `buildRedactor` cannot help: module boot has no redactor and kubeconfig
// contents are not in HARNESS_SECRETS anyway.
//
// `reason` is js-yaml's own short description of the fault ("bad indentation of a mapping entry",
// "unexpected end of the stream") and carries no source text; `mark.line`/`mark.column` are
// 0-based integers. Together they are enough to fix the file and cannot contain a credential.
function yamlFault(err: unknown): string {
  const fault = err as { reason?: unknown; mark?: { line?: unknown; column?: unknown } }
  const reason = typeof fault?.reason === 'string' && fault.reason ? fault.reason : 'invalid YAML'
  const line = typeof fault?.mark?.line === 'number' ? fault.mark.line + 1 : undefined
  if (line === undefined) return reason
  const column = typeof fault?.mark?.column === 'number' ? fault.mark.column + 1 : 1
  return `${reason} (line ${line}, column ${column})`
}
