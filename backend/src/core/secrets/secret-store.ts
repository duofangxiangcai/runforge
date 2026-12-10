import { Injectable, InternalServerErrorException, Optional } from '@nestjs/common'
import { resolveGitLabBaseUrl } from '../gitlab/gitlab-base-url'
import { IntegrationSettings } from '../settings/integration-settings'
import { httpOrigin } from './http-origin'

export { httpOrigin }

// How a backend credential is presented to its connector at invoke time. The `value` is the actual
// secret; it lives only here and is resolved server-side — it is never placed on a descriptor, a
// tool result, an error, or a log (DESIGN-0014-A §credential custody; REQ-0020 "authRef, never
// inlined").
export interface BackendSecret {
  kind: 'bearer' | 'basic' | 'token'
  value: string
}

// The references this store resolves straight from the backend's own environment, at the moment of
// resolution, and the only ones (design 2026-10-08-kb-pk-from-gitlab).
//
// `env:KB_GITLAB_TOKEN` is the read token the deployment already holds for its GitLab, the one the
// knowledge-base GitLab reader reads with. The docs axis names it (`DOCS_CREDENTIAL_<ID>`) to clone a
// documentation source from that same GitLab without anybody provisioning a second credential, which
// the developer ruled out for paradise-knowledge.
//
// An ALLOW-LIST, never a scheme: a generic `env:<NAME>` would let any configured reference read any
// variable of this process, the database password and the model key included. A reference spelled
// like one of these but not listed here stays unknown and fails closed like every other.
//
// Each one is also BOUND to the origin of a URL variable (`boundTo`), the one host it is a credential
// for (review fix R6-O). `env:KB_GITLAB_TOKEN` is the read token for the GitLab at GITLAB_BASE_URL
// (or its deprecated fallback KB_GITLAB_BASE_URL) and for nothing else, so a consumer that would
// present it to some host asks `envBackedRefOrigin` first: the docs axis refuses at boot a source on
// any other origin that names it. Without the binding, any DOCS_SOURCES entry on any host could name
// this reference and receive the token at its first clone.
const ENV_BACKED_REFS: Readonly<
  Record<string, { env: string; kind: BackendSecret['kind']; boundTo: string }>
> = {
  'env:KB_GITLAB_TOKEN': { env: 'KB_GITLAB_TOKEN', kind: 'token', boundTo: 'GITLAB_BASE_URL' },
}

// Where an environment-backed reference may be presented: the origin of the URL variable it is bound
// to. `undefined` for a reference that is not environment-backed (whoever provisions such a
// credential decides its scope); `null` for one whose URL variable is unset or not an http(s) URL,
// which binds it to nothing, so it may be presented nowhere.
export function envBackedRefOrigin(
  authRef: string,
  get: (key: string) => string | undefined,
): string | null | undefined {
  if (!Object.hasOwn(ENV_BACKED_REFS, authRef)) {
    return undefined
  }
  return httpOrigin(boundUrl(ENV_BACKED_REFS[authRef].boundTo, get)) ?? null
}

// The URL an environment-backed reference is bound to. The GitLab base URL is resolved the way every
// GitLab consumer resolves it (`resolveGitLabBaseUrl`): the canonical GITLAB_BASE_URL first, the
// deprecated per-feature key as its fallback. Reading only the deprecated key would bind the read
// token to nothing on a deployment that has moved to the canonical one.
function boundUrl(variable: string, get: (key: string) => string | undefined): string | undefined {
  if (variable === 'GITLAB_BASE_URL') {
    return resolveGitLabBaseUrl(
      { GITLAB_BASE_URL: get('GITLAB_BASE_URL'), KB_GITLAB_BASE_URL: get('KB_GITLAB_BASE_URL') },
      'KB_GITLAB_BASE_URL',
    )
  }
  return get(variable)
}

// The URL variable an environment-backed reference is bound to, for messages that name it.
export function envBackedRefBinding(authRef: string): string | undefined {
  return Object.hasOwn(ENV_BACKED_REFS, authRef) ? ENV_BACKED_REFS[authRef].boundTo : undefined
}

// Backend credential custody. Descriptors and the registry hold only an opaque `authRef`; the real
// secret is provisioned out-of-band and looked up here, by reference, at the moment of invocation.
//
// Mock realization of the secret-store seam (a real deployment swaps in Vault/SOPS/etc. behind the
// same `resolve()` contract). Because nothing ever serialises a `BackendSecret` back toward a
// client, custody cannot be bypassed by inspecting a result or an error.
@Injectable()
export class SecretStore {
  private readonly secrets = new Map<string, BackendSecret>()

  // The effective integration settings, so a token set on the settings page resolves like one from
  // the environment. Optional: a store built without them (a spec composing a module on its own)
  // reads the process environment.
  constructor(@Optional() private readonly settings?: IntegrationSettings) {}

  // Provision a credential under an authRef (server-side / bootstrap only).
  provide(authRef: string, secret: BackendSecret): void {
    this.secrets.set(authRef, secret)
  }

  has(authRef: string): boolean {
    return this.secrets.has(authRef) || this.fromEnvironment(authRef) !== undefined
  }

  // Revoke a provisioned credential (REQ-0030 provider delete). Idempotent — revoking an unknown
  // authRef is a no-op, never an error.
  revoke(authRef: string): void {
    this.secrets.delete(authRef)
  }

  // Resolve a credential by reference, server-side. Fail closed: a connector that references an
  // unknown authRef is misconfigured, so we refuse rather than invoke uncredentialed. The 500 carries
  // only the authRef (a non-secret handle), never the credential.
  // An explicitly provisioned credential wins over the environment.
  resolve(authRef: string): BackendSecret {
    const secret = this.secrets.get(authRef) ?? this.fromEnvironment(authRef)
    if (!secret) {
      throw new InternalServerErrorException(`No credential provisioned for authRef: ${authRef}`)
    }
    return { ...secret }
  }

  // Read at every resolution rather than copied in at boot, so the value lives in this process's
  // environment (or the integration settings) only, and a token rotated on the settings page applies
  // on the next resolution. Blank counts as absent: the deployer writes every key, empty when it has
  // no value, and an empty password is a 401.
  private fromEnvironment(authRef: string): BackendSecret | undefined {
    const backed = Object.hasOwn(ENV_BACKED_REFS, authRef) ? ENV_BACKED_REFS[authRef] : undefined
    const env = this.settings?.env() ?? process.env
    const value = backed === undefined ? undefined : env[backed.env]?.trim()
    return backed !== undefined && value ? { kind: backed.kind, value } : undefined
  }
}
