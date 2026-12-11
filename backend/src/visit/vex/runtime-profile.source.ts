import { registerPlugin, type JsonValue, type SourcePlugin, type SourceResult } from '../ph'

// core/source/runtime-profile (PH §2.13, implemented by VEX, fix-2): the one producer of
// core.runtime-profile@1, read at prepare for validateChain, validateDecl and the AttemptSpec.
// Port contract (EXT §2.3 ConfigRepoPort, bound by the PH_PORTS composer under 'configRepo.read'):
//   readRuntimeProfile({ repo, name, ref }) → PortRead<RuntimeProfileFact>
// absent 'not-yet' (the profile exists, the repository has no binding) → binding-missing (W5);
// failed core/external:profile-unknown → profile-unknown (W4); malformed → content-invalid (S3).
type PortRead =
  | { kind: 'content'; value: JsonValue }
  | { kind: 'absent'; why: string }
  | { kind: 'failed'; reason: string; evidence?: { message?: string; error?: string } }

const MAX = 256 * 1024

export const RUNTIME_PROFILE_SOURCE: SourcePlugin = registerPlugin({
  manifest: {
    id: 'core/source/runtime-profile',
    slot: 'Source',
    contractMajor: 1,
    owner: 'visit-executor',
    describe: "The station's runtime profile resolved through the repository binding",
    failureReasons: [
      {
        name: 'binding-missing',
        persistence: 'permanent',
        failureClass: 'infra-resumable',
        counter: null,
        awaits: {
          fact: 'core.runtime-profile@1',
          rule: 'core/rule/profile-bound',
          describe: 'The repository is bound to the runtime profile',
        },
        describe: 'The profile exists but the repository has no binding for it',
      },
      {
        name: 'profile-unknown',
        persistence: 'permanent',
        failureClass: 'config',
        counter: null,
        describe: 'The configuration repository has no profile of that name',
      },
    ],
    paramsSchema: {
      type: 'object',
      required: ['name'],
      properties: { name: { type: 'string', minLength: 1 }, repo: { type: 'string' } },
    },
    produces: {
      name: 'core.runtime-profile@1',
      origin: 'external',
      schema: {
        type: 'object',
        required: ['profileKey', 'commands', 'image', 'credentialAllow', 'source'],
        properties: {
          profileKey: { type: 'string' },
          commands: { type: 'object' },
          image: { type: 'string' },
          credentialAllow: { type: 'array' },
          source: { type: 'object' },
        },
      },
    },
    modes: ['preload'],
    ports: ['configRepo.read'],
    maxBytes: MAX,
  },
  async read(req, ports): Promise<SourceResult> {
    const p =
      req.params && typeof req.params === 'object' && !Array.isArray(req.params) ? req.params : {}
    const name = typeof p.name === 'string' ? p.name : ''
    if (!name)
      return {
        kind: 'failed',
        reason: 'content-invalid',
        detail: { message: 'params.name missing' },
      }
    const repo = typeof p.repo === 'string' && p.repo ? p.repo : req.run.repo
    const port = ports['configRepo.read'] as {
      readRuntimeProfile(q: { repo: string; name: string; ref: string | null }): Promise<PortRead>
    }
    const r = await port.readRuntimeProfile({ repo, name, ref: req.ref.sha })
    if (r.kind === 'absent') {
      return r.why === 'not-yet'
        ? {
            kind: 'failed',
            reason: 'binding-missing',
            detail: { message: `repository ${repo} has no binding for profile ${name}` },
          }
        : { kind: 'absent', why: r.why }
    }
    if (r.kind === 'failed') {
      const message = r.evidence?.message ?? r.evidence?.error ?? r.reason
      if (r.reason === 'core/external:profile-unknown')
        return { kind: 'failed', reason: 'profile-unknown', detail: { message } }
      if (r.reason === 'core/plugin-host:port-unconfigured')
        return { kind: 'failed', reason: 'port-unconfigured', detail: { message } }
      if (r.reason === 'core/external:credential-rejected')
        return { kind: 'failed', reason: 'port-auth', detail: { message } }
      if (r.reason === 'core/external:malformed')
        return { kind: 'failed', reason: 'content-invalid', detail: { message } }
      return { kind: 'failed', reason: 'port-transient', detail: { message, raw: r.reason } }
    }
    const bytes = Buffer.byteLength(JSON.stringify(r.value))
    if (bytes > MAX) {
      return {
        kind: 'failed',
        reason: 'cut',
        detail: { message: `profile of ${bytes} bytes` },
        cut: { what: 'profile', keptBytes: 0, totalBytes: bytes },
      }
    }
    return { kind: 'content', value: r.value, bytes }
  },
})
