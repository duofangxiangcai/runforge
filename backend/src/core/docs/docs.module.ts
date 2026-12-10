import { newTickId, withLogContext } from '../logging/log-context'
import { runsWorkerDrivers } from '../app-role'
import { isAbsolute } from 'node:path'
import { Logger, Module, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import {
  SecretStore,
  envBackedRefBinding,
  envBackedRefOrigin,
  httpOrigin,
} from '../secrets/secret-store'
import { IntegrationSettings } from '../settings/integration-settings'
import { parseDocsSources } from './docs-config'
import type { DocsSourceConfig } from './docs.types'
import { DocsCredentialError, DocsRepo } from './docs-repo'
import { DEFAULT_ROUTE_MAX_HITS, DocsService, type MountedDocsSource } from './docs.service'
import { parseEnvNumber } from '../util/env-number'

export const DOCS_SOURCES = Symbol('DOCS_SOURCES')

// The root of the working copies. Each source occupies one directory below it, named after its id
// (DocsRepo joins that itself).
const DEFAULT_WORKDIR = '/var/lib/workbench-demo/docs'
const DEFAULT_REFRESH_MINUTES = 60

// Credentials are resolved by reference: what the env holds is a SecretStore **ref**, not a
// plaintext token. The credential is resolved to plaintext here and then handed only to DocsRepo,
// for the env of a single git call — never persisted, never logged, never part of a return value
// (the same discipline as the gateway's backend credential custody).
//
// pk is read from its mirror on the deployment's own GitLab, with the read token the deployment
// already holds (`env:KB_GITLAB_TOKEN`, design 2026-10-08-kb-pk-from-gitlab), so no Bitbucket
// credential exists. ⚠️ Adding any credential for another host, Bitbucket included, is still a
// **credential scope change**, which per specification/security.md is a sensitive change and must
// never be ai-auto. The environment-backed reference is bound to its own host: see
// `refuseUnboundCredentials` below.
//
// **When it is called**: this function is called by DocsRepo inside the one git call that actually
// goes out to the network (what buildMountedSources hands it is a closure, not a value). It must
// never be called directly in Nest's useFactory — the factory runs during provider instantiation,
// strictly before any onModuleInit, and onModuleInit is the only place in this repository that
// provides credentials into the SecretStore (core.module.ts). Resolving in the factory inevitably
// throws, and throwing out of a factory **aborts the entire Nest startup**: configuring
// DOCS_CREDENTIAL_* would then mean relay / MR / harness / KB all fail to come up as well.
//
// When a ref is configured but cannot be resolved, **fail loudly**; do not fall back to undefined.
// Falling back means letting git authenticate with "no credential", which buys a 401 whose body
// DocsRepo throws away entirely so as not to leak the credential — what the operators get is a
// failure with no reason given. This is the same stance as parseDocsSources throwing outright when
// the configuration is written wrong.
// Non-alphanumerics in the id are folded to underscores and upper-cased:
// `ai-first` → `DOCS_CREDENTIAL_AI_FIRST`.
//
// ⚠️ This transformation is not injective over **arbitrary** strings (`ai-first` / `ai_first` /
// `ai.first` all collide on the same key). The only reason it is safe is that parseDocsSources has
// already used DOCS_SOURCE_ID_RE to restrict ids to a character set over which the transformation
// is injective — those two things must always be changed together. It is exported separately
// precisely so that injectivity can be verified exhaustively, rather than against a hand-copied
// string constant (the hand-copied one can stay all-green after the character set changes).
export function credentialEnvKey(sourceId: string): string {
  return `DOCS_CREDENTIAL_${sourceId.replace(/[^a-zA-Z0-9]/g, '_').toUpperCase()}`
}

export function resolveRef(
  secrets: Pick<SecretStore, 'resolve'>,
  get: (key: string) => string | undefined,
  sourceId: string,
): string | undefined {
  const key = credentialEnvKey(sourceId)
  const ref = get(key)
  if (!ref) {
    return undefined // public repo, or the credential is already provided by an ssh/credential helper on the machine
  }
  try {
    // `.value` is the plaintext; the BackendSecret object itself is never passed on downstream.
    return secrets.resolve(ref).value
  } catch {
    // Say only "which source, which environment variable, cannot be resolved", and **never attach
    // the original sentence from the layer below**: the message of SecretStore.resolve carries the
    // authRef verbatim, and this variable is called DOCS_CREDENTIAL_<ID> (not _REF), so what the
    // operators are most likely to put into it the first time they configure it is a plaintext
    // token, which would then land verbatim in a line of startup error log. That is why
    // not even the reference itself is repeated here: a reference is a handle that contains no
    // secret, but **whether or not** it is a handle is decided by whoever filled it in.
    throw new DocsCredentialError(
      `${key} references a credential that is not provisioned, so docs source "${sourceId}" ` +
        `cannot be cloned — the value of that variable must be a SecretStore reference, ` +
        `not a token`,
    )
  }
}

// How many pointers a single docs.route returns at most. The design contract is "pointers, a few
// files"; without an upper limit, an index with 200 repo registrations would spit out 200 entries /
// 21k characters at once and drown the caller's context — and the first defect this axis fixed was
// exactly a flood of 51 pointers.
//
// Exceeding the limit is **not** a silent slice: DocsService includes RouteResult.truncated to spell
// out how many were given and how many there are in total (the same discipline as docs://sources
// throwing outright when it goes over budget: this axis never silently degrades).
// A value that cannot be understood falls back to the default — "a number was configured wrong"
// must not silently turn into "routing only ever gives one" or "back to no upper limit".
export function parseMaxHits(raw: string | undefined): number {
  return parseEnvNumber(raw, DEFAULT_ROUTE_MAX_HITS, { integer: true, min: 1 })
}

// The refresh interval (in minutes). 0 means "do no periodic refresh" and is a legitimate deployment
// choice; a value that cannot be understood falls back to the default, because "a number was
// configured wrong" must not silently turn into "this axis never refreshes again".
export function parseRefreshMinutes(raw: string | undefined): number {
  return parseEnvNumber(raw, DEFAULT_REFRESH_MINUTES, { min: 0 })
}

// Assembles the mounted sources from the configuration. It is factored out into a pure function
// (instead of being inlined into the factory) precisely so that the credential custody property
// above can be asserted directly in a unit test — constructing a DocsRepo opens no connection, so
// this is completely safe offline.
//
// At assembly time credentials are **not resolved**; only "how to resolve them" is handed out (see
// the passage above resolveRef about DI ordering). This function therefore **does not throw because
// of a credential problem**, and startup is not brought down by a credential problem either. It is
// not unconditionally throw-free: parseDocsSources still throws when DOCS_SOURCES is written wrong
// (invalid JSON / missing field / duplicate id), and that one is deliberate fail-fast — .env.example
// says so too ("A malformed entry is REFUSED at boot").
export function buildMountedSources(
  get: (key: string) => string | undefined,
  secrets: Pick<SecretStore, 'resolve'>,
): MountedDocsSource[] {
  // `??` is not enough: in .env.example this key **ships empty** (`DOCS_WORKDIR=`), and what
  // ConfigService returns for a line `DOCS_WORKDIR=` is `''`, not undefined. So `??` would take the
  // empty string as a configured root, and every source's working copy would land in
  // `<process cwd>/<id>` — operators who configure things following the very sample file we ship
  // would put the repositories cloned with a credential, together with the sandbox root of
  // resolveInside, into the process's current directory.
  // Same stance as the other four new keys (parseDocsSources / parseMaxHits / parseRefreshMinutes /
  // resolveRef): blank = not configured.
  const root = get('DOCS_WORKDIR')?.trim() || DEFAULT_WORKDIR
  const sources = parseDocsSources(get)
  // Must be an absolute path. A relative root is stored **as-is** (measured:
  // `../../../../tmp/escaped` → repo directory `"../../../../tmp/escaped/pk"`), so both of its
  // identities become functions of the cwd: the landing place of the clone, and the sandbox root of
  // resolveInside — the latter re-runs `resolve(root)` on every call, so "what counts as an escape"
  // drifts with the process's current directory. Today nothing anywhere calls process.chdir(), so
  // the current symptom is only "the repositories cloned with a credential land somewhere nobody can
  // find"; but this is the kind of thing to shut off **before** a real credential clones anything
  // (the pk source does, with the GitLab read token). Blank = not configured (previous line); if it
  // is configured, it must say where.
  //
  // The check comes **after** parseDocsSources: the whole axis is opt-in, and with DOCS_SOURCES
  // unconfigured it is completely lazy — this root is then never used even once, and it must not
  // drag the entire backend (relay / MR / harness / KB) down.
  if (sources.length > 0 && !isAbsolute(root)) {
    throw new Error(
      `DOCS_WORKDIR must be an absolute path, got "${root}" — a relative root is stored ` +
        `unresolved and becomes both the clone target and the path-traversal sandbox root, ` +
        `so it would follow the process working directory`,
    )
  }
  refuseUnboundCredentials(sources, get)
  return sources.map((cfg) => ({
    id: cfg.id,
    cfg,
    repo: new DocsRepo(root, cfg, () =>
      boundToRemote(cfg, get) ? resolveRef(secrets, get, cfg.id) : unboundAtResolve(cfg, get),
    ),
  }))
}

// Whether the source's credential may be presented to its remote. Only an environment-backed
// reference is bound to a host; it may be presented when its bound origin is the remote's origin.
// `get` is read when this runs, so the check follows the GitLab base URL in effect at that moment.
function boundToRemote(cfg: DocsSourceConfig, get: (key: string) => string | undefined): boolean {
  const ref = get(credentialEnvKey(cfg.id))
  const bound = ref ? envBackedRefOrigin(ref, get) : undefined
  return bound === undefined || (bound !== null && httpOrigin(cfg.remote) === bound)
}

// The binding is checked again at every resolution (Review Focus 3 of the integration settings
// design): the GitLab base URL can move on the settings page after the boot check passed, and a
// source on the old origin must then stop receiving the token. No credential is presented; the
// clone runs without one and fails on a private remote. The log names the variables, never a value.
function unboundAtResolve(
  cfg: DocsSourceConfig,
  get: (key: string) => string | undefined,
): undefined {
  const key = credentialEnvKey(cfg.id)
  const binding = envBackedRefBinding(get(key) ?? '') ?? 'its base URL'
  new Logger('DocsCredential').warn(
    `docs source "${cfg.id}": ${key} names a credential bound to ${binding}, whose origin is no ` +
      `longer the source's remote, so no credential is presented`,
  )
  return undefined
}

// An environment-backed credential reference is a credential for ONE host (review fix R6-O):
// `env:KB_GITLAB_TOKEN` is the read token for the GitLab at KB_GITLAB_BASE_URL. Without this check
// any DOCS_SOURCES entry, on any host, could name it in its DOCS_CREDENTIAL_<ID> and receive the
// token at its first clone. So a source naming one must clone from exactly that origin, and is
// refused at boot otherwise, like every other configuration DOCS_SOURCES cannot mean. Boot rather
// than refresh: no clone may ever have been attempted with the token when the mistake is reported.
//
// Only the reference NAME is resolved here, never the credential, so this is as safe in the
// factory as `parseDocsSources` (see the DI-ordering passage above `resolveRef`). Naming the
// reference in the message is safe for the same reason: it is one of the store's own allow-listed
// names, matched exactly, and never a token somebody pasted. DocsRepo additionally scopes its git
// credential helper to the remote's origin, which covers redirects to another host.
function refuseUnboundCredentials(
  sources: readonly DocsSourceConfig[],
  get: (key: string) => string | undefined,
): void {
  for (const cfg of sources) {
    if (boundToRemote(cfg, get)) {
      continue
    }
    const key = credentialEnvKey(cfg.id)
    const ref = get(key)!
    const bound = envBackedRefOrigin(ref, get)
    const remote = httpOrigin(cfg.remote)
    const binding = envBackedRefBinding(ref)
    throw new Error(
      `${key} names ${ref}, which is a credential for ` +
        (bound === null
          ? `the origin of ${binding}, and ${binding} is unset or not an http(s) URL`
          : bound) +
        `, but docs source "${cfg.id}" clones from ` +
        (remote ?? 'a remote that is not an http(s) URL') +
        `. The token is presented only to its own host: point the source at ${bound ?? binding}, ` +
        `or give it a credential of its own`,
    )
  }
}

// Assembly of the index-style knowledge sources. Same technique as KbModule's refresh loop:
// ensure+pull in the background at startup, then keep it fresh on an interval; a single failure only
// warns and the service comes up as usual (the next route surfaces it as degraded, it does not
// pretend the specification says nothing about it).
@Module({
  providers: [
    {
      provide: DOCS_SOURCES,
      inject: [IntegrationSettings, SecretStore],
      // Read through the integration settings: at boot (before any stored row is applied) the
      // refusal above judges the environment as before, and each later resolution checks the
      // binding against the GitLab base URL in effect then.
      useFactory: (settings: IntegrationSettings, secrets: SecretStore): MountedDocsSource[] =>
        buildMountedSources((k) => settings.env()[k], secrets),
    },
    {
      provide: DocsService,
      inject: [DOCS_SOURCES, ConfigService],
      useFactory: (mounted: MountedDocsSource[], cfg: ConfigService) =>
        new DocsService(mounted, { maxHits: parseMaxHits(cfg.get<string>('DOCS_ROUTE_MAX_HITS')) }),
    },
  ],
  exports: [DocsService],
})
export class DocsModule implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger('DocsRefresh')
  private timer: NodeJS.Timeout | null = null

  constructor(
    private readonly docs: DocsService,
    private readonly config: ConfigService,
  ) {}

  onApplicationBootstrap(): void {
    // Startup does not block on the clone (one unreachable source would keep the whole application
    // from coming up). The first refresh is just one background round.
    if (!runsWorkerDrivers()) return // docs clone and refresh are worker work (APP_ROLE)
    void withLogContext({ reqId: newTickId('docs-refresh') }, () => this.refresh())
    const minutes = parseRefreshMinutes(this.config.get<string>('DOCS_REFRESH_INTERVAL_MINUTES'))
    if (minutes > 0) {
      this.timer = setInterval(
        () => void withLogContext({ reqId: newTickId('docs-refresh') }, () => this.refresh()),
        minutes * 60_000,
      )
      this.timer.unref()
    }
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer)
    }
  }

  // refresh() never rejects — failure is its **return value**. So the return value really has to be
  // read out and recorded here, otherwise "a single failure only warns" is an empty phrase: nothing
  // would show up in the log at all, and the next route would only say degraded, not why.
  private async refresh(): Promise<void> {
    for (const failure of await this.docs.refresh()) {
      this.logger.warn(
        `docs source "${failure.source}" refresh failed — docs.* will report it degraded: ${failure.reason}`,
      )
    }
  }
}
