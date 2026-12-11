import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inspect } from 'node:util'
import { Global, Logger, Module, OnModuleInit, type INestApplication } from '@nestjs/common'
import { ConfigModule, ConfigService } from '@nestjs/config'
import { Test } from '@nestjs/testing'
import { SecretStore } from '../secrets/secret-store'
import { IntegrationSettings } from '../settings/integration-settings'
import { integrationSettingsStub } from '../testing/integration-settings-stub'
import { DocsCredentialError } from './docs-repo'
import {
  DOCS_SOURCES,
  DocsModule,
  buildMountedSources,
  credentialEnvKey,
  parseMaxHits,
  parseRefreshMinutes,
  resolveRef,
} from './docs.module'
import { DocsService, type MountedDocsSource } from './docs.service'
import { DOCS_SOURCE_ID_RE } from './docs.types'

const TOKEN = 'tok-bitbucket-secret'
// A reference that **looks like a plaintext token**. The variable is named DOCS_CREDENTIAL_<ID>
// rather than _REF, and .env.example used to say nothing about it at all, so the most likely thing
// an operator puts in there the first time is a Bitbucket token — which makes "the error repeats
// that value" and "the error leaks the credential" the same thing. The assertions below all use it
// as the thing that must not leak.
const PLAINTEXT_LOOKING_REF = 'BBDC-PLAINTEXT-TOKEN-9f3a'

const secrets = {
  resolve: (ref: string) => {
    if (ref !== 'vault://pk') {
      throw new Error(`No credential provisioned for authRef: ${ref}`)
    }
    return { kind: 'basic' as const, value: TOKEN }
  },
} as unknown as SecretStore

describe('resolveRef', () => {
  it('resolves the ref stored in env into the plaintext credential', () => {
    // What env holds is the SecretStore **ref**, not the plaintext token — the plaintext exists in
    // memory only at this moment, and is then handed to DocsRepo for the env of a single git call.
    expect(resolveRef(secrets, () => 'vault://pk', 'pk')).toBe(TOKEN)
  })

  it('normalizes the source id into the env var name', () => {
    const seen: string[] = []
    resolveRef(
      secrets,
      (k) => {
        seen.push(k)
        return undefined
      },
      'ai-first',
    )
    // `ai-first.dev` used to be the id this test used, but DOCS_SOURCE_ID_RE now rejects ids with a
    // dot — an assertion should not go on demonstrating a shape that can no longer be configured
    // (the same example in .env.example and in the runbook has to change too).
    expect(seen).toEqual(['DOCS_CREDENTIAL_AI_FIRST'])
  })

  // The pk docs source of the local deployment (design 2026-10-08-kb-pk-from-gitlab): no credential
  // of its own, the GitLab read token the deployment already holds, through the one reference the
  // real SecretStore resolves from the environment.
  it('resolves DOCS_CREDENTIAL_PK=env:KB_GITLAB_TOKEN through the real store', () => {
    const saved = process.env.KB_GITLAB_TOKEN
    process.env.KB_GITLAB_TOKEN = 'glpat-kb-read'
    try {
      const env: Record<string, string> = { DOCS_CREDENTIAL_PK: 'env:KB_GITLAB_TOKEN' }
      expect(resolveRef(new SecretStore(), (k) => env[k], 'pk')).toBe('glpat-kb-read')
    } finally {
      if (saved === undefined) {
        delete process.env.KB_GITLAB_TOKEN
      } else {
        process.env.KB_GITLAB_TOKEN = saved
      }
    }
  })

  it('returns undefined when no ref is configured — public repo or host-side credentials', () => {
    expect(resolveRef(secrets, () => undefined, 'pk')).toBeUndefined()
  })

  it('fails loudly when a configured ref is not provisioned, naming the source and the env var', () => {
    // Quietly falling back to undefined is the worst option: git would authenticate with "no
    // credential" and get a 401, and the body of that 401 is thrown away wholesale by DocsRepo so
    // that no credential leaks — leaving operators with a failure that states no reason.
    expect(() => resolveRef(secrets, () => 'vault://absent', 'pk')).toThrow(
      /DOCS_CREDENTIAL_PK.*docs source "pk"|docs source "pk".*DOCS_CREDENTIAL_PK/s,
    )
  })

  // Important 2. The previous one only requires the message to **contain** the variable name and
  // the source id, so appending the SecretStore's original sentence keeps it green — and that
  // original sentence repeats the ref verbatim. This one requires the opposite direction: that
  // value **must not be** in the message.
  it('never echoes the configured value back into the error', () => {
    const err = (() => {
      try {
        resolveRef(secrets, () => PLAINTEXT_LOOKING_REF, 'pk')
        return undefined
      } catch (e) {
        return e as Error
      }
    })()
    expect(err).toBeDefined()
    expect(String(err)).not.toContain(PLAINTEXT_LOOKING_REF)
    // But it has to say clearly which variable to go fix, not just "something is wrong with the
    // credential".
    expect(String(err)).toContain('DOCS_CREDENTIAL_PK')
    expect(String(err)).toMatch(/reference/i)
  })

  it('is thrown as DocsCredentialError so ensure()/pull() let it through instead of squashing it', () => {
    // Resolution has been deferred into the first git call that goes out to the network — that is,
    // **inside** the try block of ensure()/pull(). That catch squashes any ordinary error into
    // `could not clone docs source "pk"` (so as not to echo back a URL carrying the credential), so
    // this diagnostic only makes it out if it is let through by type.
    expect(() => resolveRef(secrets, () => 'vault://absent', 'pk')).toThrow(DocsCredentialError)
  })
})

// This group is the **other half** of fix 1. docs-config.spec.ts pins down "these ids cannot get
// in"; this one pins down "the ids that do get in map injectively onto env var names" — that is,
// no two legal sources share a single DOCS_CREDENTIAL_* key. Without this half, changing the
// charset to any set that still "looks clean" but folds (adding `_` or `.` back, say, or allowing
// uppercase) stays green, and (a) quietly comes back.
//
// It uses exhaustion rather than a few hand-picked examples: injectivity is a **universal**
// property, and sampling cannot prove it. It also does not copy the transform out again — it takes
// the production credentialEnvKey and the production DOCS_SOURCE_ID_RE.
describe('the source-id charset is injective under the credential env-key transform', () => {
  // The charset is **not copied out by hand** — a hand-copied one would not change along with
  // DOCS_SOURCE_ID_RE, so the very change "widen the charset" would stay green (that is exactly how
  // the first version of this test was wrong: after adding `_`/`.` back, the exhaustion still ran
  // only over the old alphabet). Here the characters are probed out: the production regex is asked
  // once about **every** code point. The range goes up to U+02FF, covering ASCII, Latin-1 and Latin
  // Extended-A/B — enough to cover any widening that "looks harmless".
  const PROBE_LIMIT = 0x300
  const charsAccepted = (position: 'first' | 'later'): string[] => {
    const out: string[] = []
    for (let code = 0; code < PROBE_LIMIT; code++) {
      const ch = String.fromCodePoint(code)
      if (DOCS_SOURCE_ID_RE.test(position === 'first' ? ch : `a${ch}`)) {
        out.push(ch)
      }
    }
    return out
  }
  const FIRSTS = charsAccepted('first')
  const LATERS = charsAccepted('later')

  const allIdsUpTo = (maxLen: number): string[] => {
    const out: string[] = [...FIRSTS]
    let frontier = [...FIRSTS]
    for (let len = 2; len <= maxLen; len++) {
      const next: string[] = []
      for (const prefix of frontier) {
        for (const ch of LATERS) {
          next.push(prefix + ch)
        }
      }
      out.push(...next)
      frontier = next
    }
    // Whether the probed alphabet really is legal throughout (that the probe itself did not go
    // astray). One assertion, not fifty thousand — fifty thousand jest expects take four seconds,
    // and they all say the same thing.
    expect(out.filter((id) => !DOCS_SOURCE_ID_RE.test(id))).toEqual([])
    return out
  }

  // This is the **universal** half, the one independent of the charset's size: the transform is
  // per-character and length-preserving, so "injective per character" ⇒ injective on whole strings.
  // Widening the charset by any pair of characters that fold (`-`/`_`, `a`/`A`, `.`/`_`, …) turns
  // this one red on the spot.
  it('maps distinct legal characters to distinct characters, in both positions', () => {
    expect(FIRSTS.length).toBeGreaterThanOrEqual(36) // the alphabet is not empty / not degenerate
    expect(LATERS.length).toBeGreaterThanOrEqual(37)
    for (const [label, alphabet, asId] of [
      ['first', FIRSTS, (ch: string) => ch],
      ['later', LATERS, (ch: string) => `a${ch}`],
    ] as const) {
      const byKey = new Map<string, string>()
      const collisions: string[] = []
      for (const ch of alphabet) {
        const key = credentialEnvKey(asId(ch))
        const previous = byKey.get(key)
        if (previous === undefined) {
          byKey.set(key, ch)
        } else {
          collisions.push(`${label}: "${previous}" and "${ch}" both -> ${key}`)
        }
      }
      expect(collisions).toEqual([])
    }
  })

  // Length preservation is the other premise of the reasoning above: the charset must contain no
  // character that gets dropped or expanded into several characters.
  it('preserves length, so ids of different lengths cannot collide either', () => {
    const stretched = allIdsUpTo(2).filter(
      (id) => credentialEnvKey(id).length !== 'DOCS_CREDENTIAL_'.length + id.length,
    )
    expect(stretched).toEqual([])
  })

  // Reasoning is one thing, exhaustion another: enumerate every legal id of length ≤ 3 outright and
  // compare the keys. The bound adapts to the size of the probed alphabet — a widening should not
  // turn this test into a timeout (which is also a kind of green).
  it('maps every legal short id to a distinct env var name, exhaustively', () => {
    const maxLen = FIRSTS.length * LATERS.length ** 2 <= 300_000 ? 3 : 2
    const ids = allIdsUpTo(maxLen)
    let expected = FIRSTS.length
    for (let len = 2; len <= maxLen; len++) {
      expected += FIRSTS.length * LATERS.length ** (len - 1)
    }
    expect(ids).toHaveLength(expected)
    expect(ids.length).toBeGreaterThan(1000) // the fixture is not degenerate

    const byKey = new Map<string, string>()
    const collisions: string[] = []
    for (const id of ids) {
      const key = credentialEnvKey(id)
      const previous = byKey.get(key)
      if (previous === undefined) {
        byKey.set(key, id)
      } else {
        collisions.push(`${previous} and ${id} both -> ${key}`)
      }
    }
    expect(collisions).toEqual([])
    expect(byKey.size).toBe(ids.length)
  })

  // All three above say "there is no collision". This one shows that those assertions **can
  // detect** a collision — otherwise they would agree with their own mutant: the characters kept
  // out of the charset really do fold onto the same key, which is the reason they are kept out.
  it('is a test that can actually fail — the characters kept out of the charset do collide', () => {
    const folding = ['ai-first', 'ai_first', 'ai.first', 'AI-FIRST', 'ai first']
    expect(new Set(folding.map(credentialEnvKey)).size).toBe(1)
    // And of these five, only one is a legal id.
    expect(folding.filter((id) => DOCS_SOURCE_ID_RE.test(id))).toEqual(['ai-first'])
  })
})

describe('buildMountedSources', () => {
  const env: Record<string, string> = {
    DOCS_WORKDIR: '/tmp/docs-under-test',
    DOCS_SOURCES: JSON.stringify([
      {
        id: 'standards',
        label: 'Engineering standards',
        remote: 'https://docs.example.com/workbench-demo/ai-first-development.git',
        indexPath: 'index.md',
        kind: 'markdown-index',
      },
      {
        id: 'pk',
        label: 'paradise-knowledge',
        remote: 'https://bitbucket.example.com/scm/parut/paradise-knowledge.git',
        indexPath: 'tooling/toc.json',
        kind: 'toc-json',
      },
    ]),
    DOCS_CREDENTIAL_PK: 'vault://pk',
  }
  const get = (k: string): string | undefined => env[k]

  it('mounts one source per configured entry, keeping the parsed config', () => {
    const mounted = buildMountedSources(get, secrets)
    expect(mounted.map((m) => m.id)).toEqual(['standards', 'pk'])
    expect(mounted[1].cfg.kind).toBe('toc-json')
  })

  // Review fix R6-O: `env:KB_GITLAB_TOKEN` is the read token for the deployment's own GitLab. A
  // DOCS_SOURCES entry on any other host that names it would otherwise get that token at its first
  // clone, so the binding is checked at boot, against the origin of KB_GITLAB_BASE_URL.
  describe('a credential bound to the GitLab read token', () => {
    const GITLAB = 'https://gitlab.example.com'
    // `null` leaves KB_GITLAB_BASE_URL unset (an explicit `undefined` would take the default).
    const pkOn = (remote: string, base: string | null = GITLAB) => {
      const env: Record<string, string | undefined> = {
        DOCS_WORKDIR: '/tmp/docs-under-test',
        DOCS_SOURCES: JSON.stringify([
          { id: 'pk', label: 'pk', remote, indexPath: 'tooling/toc.json', kind: 'toc-json' },
        ]),
        DOCS_CREDENTIAL_PK: 'env:KB_GITLAB_TOKEN',
        KB_GITLAB_BASE_URL: base ?? undefined,
      }
      return (k: string): string | undefined => env[k]
    }

    it('mounts a source on the same origin as KB_GITLAB_BASE_URL', () => {
      const get = pkOn(`${GITLAB}/bitbucket/PARUT/paradise-knowledge.git`, `${GITLAB}/`)
      expect(buildMountedSources(get, new SecretStore()).map((m) => m.id)).toEqual(['pk'])
    })

    it.each([
      ['another host', 'https://evil.example/bitbucket/PARUT/paradise-knowledge.git'],
      ['another port', 'https://gitlab.example.com:8443/x.git'],
      ['plain http', 'http://gitlab.example.com/x.git'],
      ['an ssh remote', 'git@gitlab.example.com:bitbucket/PARUT/paradise-knowledge.git'],
    ])('refuses at boot a source on %s, naming the variable and both origins', (_l, remote) => {
      expect(() => buildMountedSources(pkOn(remote), new SecretStore())).toThrow(
        /DOCS_CREDENTIAL_PK.*env:KB_GITLAB_TOKEN.*https:\/\/gitlab\.example\.com/s,
      )
    })

    // Neither the canonical GITLAB_BASE_URL nor its deprecated fallback: the message names the key.
    it('refuses at boot while no GitLab base URL is set, since the token is bound to nothing', () => {
      const get = pkOn(`${GITLAB}/x.git`, null)
      expect(() => buildMountedSources(get, new SecretStore())).toThrow(/GITLAB_BASE_URL/)
    })

    it('leaves a reference that is not environment-backed to the store', () => {
      // The existing `vault://pk` source on bitbucket.example.com above is mounted unchanged.
      expect(buildMountedSources(get, secrets).map((m) => m.id)).toEqual(['standards', 'pk'])
    })
  })

  it('mounts nothing when unconfigured — docs.* then reports itself unavailable, never absent', () => {
    expect(buildMountedSources(() => undefined, secrets)).toEqual([])
    // This comment used to be false: back then sources() returned an empty array, and only route()
    // said unavailable. Now both tools can say it (the Important 3 group in docs.service.spec.ts
    // pins down the sources side).
  })

  // .env.example ships with `DOCS_WORKDIR=` and the note "Defaults to /var/lib/workbench-demo/docs". For a
  // line like that ConfigService returns `''` rather than undefined, so `??` lets it through and
  // the working copies land in `<process cwd>/<id>` — operators who configure things exactly as our
  // own sample file does would put **a repository cloned with a credential**, together with the
  // sandbox root of resolveInside, into the process's current directory. So what is pinned here is
  // the **path itself** of the default root, not just "there is a default": pinning only the latter
  // would stay green when the constant is changed to any other path.
  it.each([
    ['unset', undefined],
    ['blank, exactly as .env.example ships it', ''],
    ['whitespace only', '   '],
  ])(
    'roots the working copies at /var/lib/workbench-demo/docs when DOCS_WORKDIR is %s',
    async (_l, raw) => {
      const withWorkdir = (k: string): string | undefined => (k === 'DOCS_WORKDIR' ? raw : env[k])
      const pk = buildMountedSources(withWorkdir, secrets).find((m) => m.id === 'pk')!
      // DocsRepo does not expose its dir, and should not expose it for the sake of a test. But the
      // ENOENT that readFile throws against a directory that does not exist carries the absolute path
      // it tried to open, verbatim — which is exactly what is to be observed, and it never goes out
      // to the network.
      // Compared through `join` so the literal above stays the thing being pinned while the assertion
      // still reads on a Windows checkout, where the same absolute path arrives as `C:\var\lib\...`.
      await expect(pk.repo.readFile('index.md')).rejects.toThrow(
        join('/var/lib/workbench-demo/docs', 'pk', 'index.md'),
      )
    },
  )

  // A **relative** DOCS_WORKDIR used to be stored as-is (measured: `../../../../tmp/escaped` → repo
  // directory `"../../../../tmp/escaped/pk"`). It has two identities, and both thereby became a
  // function of the cwd: where the clone lands, and the sandbox root of resolveInside — and
  // resolveInside re-runs resolve(root) on **every call**. Nothing calls process.chdir() today, so
  // the symptom for now is only "a repository cloned with a credential lands somewhere nobody can
  // find"; this is the kind of thing to close off before a real Bitbucket token is provisioned.
  it.each([
    ['a .. escape', '../../../../tmp/escaped'],
    ['a bare relative name', 'docs-workdir'],
    ['an explicit ./', './docs-workdir'],
  ])('refuses %s as DOCS_WORKDIR rather than storing it unresolved', (_l, raw) => {
    const withWorkdir = (k: string): string | undefined => (k === 'DOCS_WORKDIR' ? raw : env[k])
    expect(() => buildMountedSources(withWorkdir, secrets)).toThrow(/DOCS_WORKDIR.*absolute/s)
  })

  it('names the offending value, so the operator can see which line of .env it is', () => {
    const withWorkdir = (k: string): string | undefined =>
      k === 'DOCS_WORKDIR' ? '../../../../tmp/escaped' : env[k]
    expect(() => buildMountedSources(withWorkdir, secrets)).toThrow('"../../../../tmp/escaped"')
  })

  // But the whole axis is opt-in: when DOCS_SOURCES is unconfigured this root is never used once,
  // and it should not drag the entire backend (relay / MR / harness / KB) down with it. Without
  // this one, deleting that `sources.length > 0` stays green.
  it('does not refuse a relative DOCS_WORKDIR when no source is configured — the axis is inert', () => {
    const onlyWorkdir = (k: string): string | undefined =>
      k === 'DOCS_WORKDIR' ? '../../../../tmp/escaped' : undefined
    expect(buildMountedSources(onlyWorkdir, secrets)).toEqual([])
  })

  it('still accepts an absolute DOCS_WORKDIR, which is the whole point', async () => {
    const withWorkdir = (k: string): string | undefined =>
      k === 'DOCS_WORKDIR' ? '/srv/docs-root' : env[k]
    const pk = buildMountedSources(withWorkdir, secrets).find((m) => m.id === 'pk')!
    await expect(pk.repo.readFile('index.md')).rejects.toThrow(
      join('/srv/docs-root', 'pk', 'index.md'),
    )
  })

  // Important 1. Assembly time resolves **no credential**. Nest's useFactory runs during provider
  // instantiation, strictly before any onModuleInit — and onModuleInit is the only place in this
  // repository that provides credentials into the SecretStore (core.module.ts:50-61). Resolving in
  // the factory is bound to throw, and throwing out of a factory aborts the whole Nest boot:
  // configuring DOCS_CREDENTIAL_* would mean relay / MR / harness / KB all fail to come up.
  it('does not resolve any credential while assembling, so an empty SecretStore cannot brick boot', () => {
    const resolve = jest.fn(() => {
      throw new Error('No credential provisioned for authRef: vault://pk')
    })
    const empty = { resolve } as unknown as SecretStore
    expect(() => buildMountedSources(get, empty)).not.toThrow()
    expect(resolve).not.toHaveBeenCalled()
  })

  // A DOCS_WORKDIR whose working copy directory **does not exist**: `git -C <missing> fetch` fails
  // before it even resolves the remote, so these tests both reach the real execFile (credential
  // resolution really is on that path) and never go out to the network once.
  const offlineGet = (k: string): string | undefined =>
    k === 'DOCS_WORKDIR' ? join(tmpdir(), `docs-absent-${process.pid}-${Date.now()}`) : env[k]

  it('resolves the credential at the first git call that needs it — after onModuleInit has run', async () => {
    // The SecretStore starts out empty (the real state at assembly time) and is only provided
    // afterwards — exactly the ordering in production.
    const store = new SecretStore()
    const pk = buildMountedSources(offlineGet, store).find((m) => m.id === 'pk')!
    store.provide('vault://pk', { kind: 'basic', value: TOKEN })

    // Resolution succeeded => what failed is git itself, squashed into that generic sentence. A
    // failed resolution would be a DocsCredentialError (next test).
    const err = (await pk.repo.pull().catch((e: unknown) => e)) as Error
    expect(err).not.toBeInstanceOf(DocsCredentialError)
    expect(err.message).toBe('could not pull docs source "pk"')
  })

  it('surfaces an unprovisioned ref as a named refresh failure, not as a generic "could not pull"', async () => {
    const pk = buildMountedSources(offlineGet, new SecretStore()).find((m) => m.id === 'pk')!
    const err = (await pk.repo.pull().catch((e: unknown) => e)) as Error
    expect(err).toBeInstanceOf(DocsCredentialError)
    expect(err.message).toContain('DOCS_CREDENTIAL_PK')
  })

  // Minor 7. defineProperty makes a property non-enumerable, but it is still an **own property** —
  // getOwnPropertyNames and inspect({showHidden:true}) can see it all the same. What is stored now
  // is neither the plaintext nor a property: it is a resolver function in a private field, and the
  // plaintext exists only in the env of a single git call.
  it('holds no credential-shaped own property at all, hidden or otherwise', () => {
    const store = new SecretStore()
    store.provide('vault://pk', { kind: 'basic', value: TOKEN })
    const pk = buildMountedSources(get, store).find((m) => m.id === 'pk')!
    expect(Object.getOwnPropertyNames(pk.repo)).not.toContain('credential')
    expect(inspect(pk.repo, { showHidden: true, depth: 6 })).not.toContain(TOKEN)
  })

  // Sensitive change (specification/security.md): adds a Bitbucket credential scope to the backend.
  // The credential is resolved into plaintext here and handed to DocsRepo; from that moment on it
  // must exist only in "the env of a single git call". This assertion shows that it **cannot be
  // observed**: it appears neither in any serialization nor in a debug print.
  it('never leaves the resolved credential observable on the mounted source', () => {
    const mounted = buildMountedSources(get, secrets)
    expect(JSON.stringify(mounted)).not.toContain(TOKEN)
    expect(inspect(mounted, { depth: 6 })).not.toContain(TOKEN)
    // cfg is pure configuration: the credential is never one of its fields.
    expect(JSON.stringify(mounted.map((m) => m.cfg))).not.toContain(TOKEN)
  })
})

// Review Focus 3: GITLAB_BASE_URL can move on the integration settings page while a docs source is
// bound to the old origin. The boot refusal above cannot see that, so the binding is checked again
// at every resolution, through the module's own DOCS_SOURCES factory.
describe('the docs credential binding follows the integration settings', () => {
  const OLD = 'https://gitlab-old.invalid'
  // The working copy does not exist, so each pull fails in git before it reaches the network, after
  // the credential was (or was not) resolved.
  const env: Record<string, string> = {
    DOCS_WORKDIR: join(tmpdir(), `docs-absent-${process.pid}-${Date.now()}`),
    DOCS_SOURCES: JSON.stringify([
      {
        id: 'pk',
        label: 'pk',
        remote: `${OLD}/workbench-demo/pk.git`,
        indexPath: 'toc.json',
        kind: 'toc-json',
      },
    ]),
    DOCS_CREDENTIAL_PK: 'env:KB_GITLAB_TOKEN',
    GITLAB_BASE_URL: OLD,
    KB_GITLAB_TOKEN: 'kb-read-token',
  }

  it('after GITLAB_BASE_URL moves to another origin, a source on the old origin resolves no credential', async () => {
    const quiet = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    try {
      const settings = new IntegrationSettings([], env)
      const secrets = new SecretStore(settings)
      const resolve = jest.spyOn(secrets, 'resolve')
      const providers = (Reflect.getMetadata('providers', DocsModule) ?? []) as {
        provide?: unknown
      }[]
      const moduleRef = await Test.createTestingModule({
        providers: [
          { provide: IntegrationSettings, useValue: settings },
          { provide: SecretStore, useValue: secrets },
          providers.find((p) => p.provide === DOCS_SOURCES) as never,
        ],
      }).compile()
      const [pk] = moduleRef.get<MountedDocsSource[]>(DOCS_SOURCES)

      await pk.repo.pull().catch(() => undefined)
      expect(resolve).toHaveBeenCalledTimes(1)

      settings.apply({
        key: 'GITLAB_BASE_URL',
        value: 'https://gitlab-new.invalid',
        updatedAt: '',
        updatedBy: 'admin',
      })
      resolve.mockClear()
      const err = (await pk.repo.pull().catch((e: unknown) => e)) as Error

      expect(resolve).not.toHaveBeenCalled()
      expect(err.message).toBe('could not pull docs source "pk"')
    } finally {
      quiet.mockRestore()
    }
  })
})

// The **boot proof** for Important 1. The tests above are unit-level; this group really compiles
// and inits a Nest application, containing docs.module.ts's own @Module metadata (the useFactory
// for DOCS_SOURCES, the useFactory for DocsService, DocsModule's onApplicationBootstrap), with no
// stand-ins.
//
// Why it does not import CoreModule: its AuthAccountStore connects to a real Postgres in
// onApplicationBootstrap, which would degrade this group into "only runs if there is a database",
// and on a machine without one not a single test would execute — a boot check nobody executes is
// no boot check at all (workflow.module.spec.ts wrote two "without a database" groups for the same
// reason). All that is supplied here is what DocsModule really needs: env-only integration
// settings, and a @Global SecretStore that provides the credential **inside onModuleInit** — structurally identical to
// core.module.ts:50-61, word for word, and precisely that DI ordering trap itself.
@Global()
@Module({ providers: [SecretStore], exports: [SecretStore] })
class ProvisionedSecretsModule implements OnModuleInit {
  constructor(private readonly secrets: SecretStore) {}
  onModuleInit(): void {
    this.secrets.provide('vault://pk', { kind: 'basic', value: TOKEN })
  }
}

@Global()
@Module({ providers: [SecretStore], exports: [SecretStore] })
class EmptySecretsModule {}

describe('DocsModule boots with a credential configured', () => {
  let workdir: string
  let warn: jest.SpyInstance
  const saved: Record<string, string | undefined> = {}
  const KEYS = [
    'DOCS_SOURCES',
    'DOCS_WORKDIR',
    'DOCS_CREDENTIAL_PK',
    'DOCS_REFRESH_INTERVAL_MINUTES',
  ]

  beforeAll(async () => {
    workdir = await mkdtemp(join(tmpdir(), 'docs-boot-'))
    for (const k of KEYS) {
      saved[k] = process.env[k]
    }
  })

  afterAll(async () => {
    for (const k of KEYS) {
      if (saved[k] === undefined) {
        delete process.env[k]
      } else {
        process.env[k] = saved[k]
      }
    }
    await rm(workdir, { recursive: true, force: true })
  })

  beforeEach(() => {
    // remote points at a **local path** that does not exist: the clone fails immediately and never
    // goes out to the network once.
    process.env.DOCS_SOURCES = JSON.stringify([
      {
        id: 'pk',
        label: 'paradise-knowledge',
        remote: join(workdir, 'no-such-origin.git'),
        indexPath: 'tooling/toc.json',
        kind: 'toc-json',
      },
    ])
    process.env.DOCS_WORKDIR = workdir
    process.env.DOCS_REFRESH_INTERVAL_MINUTES = '0' // never leave a live timer behind in a test
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  })

  afterEach(() => {
    warn.mockRestore()
  })

  const boot = async (secretsModule: unknown): Promise<INestApplication> => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }),
        integrationSettingsStub(process.env),
        secretsModule as never,
        DocsModule,
      ],
    }).compile()
    const app = moduleRef.createNestApplication()
    await app.init()
    return app
  }

  // The refresh is let go with `void this.refresh()`, so the log only lands after init() returns.
  //
  // Waits for a warning MATCHING what the caller expects, because Nest logs through the same
  // `Logger.prototype.warn` during `app.init()`: a helper that stops at the first call of any kind
  // returns before the refresh has said anything, and the assertion then reads whatever else was
  // logged. Throws on timeout rather than returning '', so a refresh that stopped warning altogether
  // fails here instead of passing a `not.toContain` for the wrong reason.
  const untilWarned = async (expected: RegExp): Promise<string> => {
    for (let i = 0; i < 200; i++) {
      const seen = warn.mock.calls.flat().join(' ')
      if (expected.test(seen)) return seen
      await new Promise((r) => setTimeout(r, 10))
    }
    throw new Error(
      `no warning matching ${expected} within 2s; saw: ${warn.mock.calls.flat().join(' ') || '(nothing)'}`,
    )
  }

  it('boots the whole application with DOCS_CREDENTIAL_PK set', async () => {
    process.env.DOCS_CREDENTIAL_PK = 'vault://pk'
    // Before the fix this threw inside the useFactory for DOCS_SOURCES, and throwing out of a
    // factory aborts the Nest boot — so relay / MR / harness / KB all failed to come up, merely
    // because the docs axis had a credential reference configured.
    const app = await boot(ProvisionedSecretsModule)
    try {
      expect(app.get(DocsService)).toBeInstanceOf(DocsService)
    } finally {
      await app.close()
      // The bootstrap refresh is fired with `void`, so it outlives this test: the remote configured
      // above is a local path that does not exist (see beforeEach), so the clone fails within
      // milliseconds and warns — but AFTER init() returned. Landing in a later test is what reddened
      // 'says nothing when every source refreshed cleanly' two describes down in CI (pipeline 3379:
      // 'could not clone docs source "pk"', a message this test produced). Drained in the `finally`
      // rather than after it: if the assertion above fails, the drain is exactly what the red run
      // still needs.
      await untilWarned(/docs source "pk"/)
    }
  }, 30_000)

  it('still boots when the configured ref is not provisioned, and says which variable is wrong', async () => {
    process.env.DOCS_CREDENTIAL_PK = PLAINTEXT_LOOKING_REF
    const app = await boot(EmptySecretsModule)
    try {
      expect(app.get(DocsService)).toBeInstanceOf(DocsService)
      // Minor 9: the entire reason for deviation #1 is "the failure has to be a return value so
      // that DocsModule can log it" — and that logging point used to be guarded by no test at all
      // (deleting the whole logger.warn loop left 119/119 green).
      const message = await untilWarned(/DOCS_CREDENTIAL_PK/)
      expect(message).toContain('DOCS_CREDENTIAL_PK')
      expect(message).toContain('pk')
      // Important 2: this is a log line **from boot time**, and the most likely thing filled into
      // that variable is a plaintext token.
      expect(message).not.toContain(PLAINTEXT_LOOKING_REF)
    } finally {
      await app.close()
    }
  }, 30_000)
})

// Minor 9. DocsModule's runtime used to have no test at all: deleting the logger.warn loop, and
// gutting the whole onApplicationBootstrap (along with prime + timer + unref) — both mutants
// survived under 119/119.
describe('DocsModule refresh loop', () => {
  const cfgOf = (minutes?: string): ConfigService =>
    ({ get: (k: string) => (k === 'DOCS_REFRESH_INTERVAL_MINUTES' ? minutes : undefined) }) as never

  const docsOf = (failures: { source: string; reason: string }[]) =>
    ({ refresh: jest.fn(async () => failures) }) as unknown as DocsService

  let warn: jest.SpyInstance
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
  })
  afterEach(() => {
    warn.mockRestore()
    jest.useRealTimers()
  })

  it('logs one warning per failing source, naming the source and the reason', async () => {
    const mod = new DocsModule(
      docsOf([
        { source: 'pk', reason: 'could not clone docs source "pk"' },
        { source: 'standards', reason: 'git timed out after 60000ms' },
      ]),
      cfgOf('0'),
    )
    mod.onApplicationBootstrap()
    await new Promise((r) => setImmediate(r))
    expect(warn).toHaveBeenCalledTimes(2)
    const all = warn.mock.calls.flat().join(' | ')
    expect(all).toContain('pk')
    expect(all).toContain('could not clone docs source "pk"')
    expect(all).toContain('git timed out after 60000ms')
    mod.onModuleDestroy()
  })

  it('says nothing when every source refreshed cleanly', async () => {
    const mod = new DocsModule(docsOf([]), cfgOf('0'))
    mod.onApplicationBootstrap()
    await new Promise((r) => setImmediate(r))
    expect(warn).not.toHaveBeenCalled()
    mod.onModuleDestroy()
  })

  it('primes once at bootstrap and then refreshes on the configured interval', () => {
    jest.useFakeTimers()
    const docs = docsOf([])
    const mod = new DocsModule(docs, cfgOf('15'))
    mod.onApplicationBootstrap()
    expect(docs.refresh).toHaveBeenCalledTimes(1) // the bootstrap round
    jest.advanceTimersByTime(15 * 60_000)
    expect(docs.refresh).toHaveBeenCalledTimes(2)
    jest.advanceTimersByTime(15 * 60_000)
    expect(docs.refresh).toHaveBeenCalledTimes(3)
    mod.onModuleDestroy()
  })

  it('unrefs the timer so a refresh loop can never hold the process open', () => {
    const unref = jest.fn()
    const spy = jest
      .spyOn(global, 'setInterval')
      .mockReturnValue({ unref } as unknown as NodeJS.Timeout)
    try {
      const mod = new DocsModule(docsOf([]), cfgOf('15'))
      mod.onApplicationBootstrap()
      expect(unref).toHaveBeenCalled()
    } finally {
      spy.mockRestore()
    }
  })

  it('starts no timer at all when the interval is 0', () => {
    jest.useFakeTimers()
    const docs = docsOf([])
    const mod = new DocsModule(docs, cfgOf('0'))
    mod.onApplicationBootstrap()
    jest.advanceTimersByTime(24 * 60 * 60_000)
    expect(docs.refresh).toHaveBeenCalledTimes(1) // only the bootstrap round
    mod.onModuleDestroy()
  })

  it('stops refreshing once the module is destroyed', () => {
    jest.useFakeTimers()
    const docs = docsOf([])
    const mod = new DocsModule(docs, cfgOf('15'))
    mod.onApplicationBootstrap()
    mod.onModuleDestroy()
    jest.advanceTimersByTime(60 * 60_000)
    expect(docs.refresh).toHaveBeenCalledTimes(1)
  })
})

// A **tested helper with an untested call site** is the shape this project has already shipped
// four times: dropping `{ maxHits: parseMaxHits(...) }` from the DocsService factory left the whole
// suite green — parseMaxHits kept its own tests, and DocsService kept its own default, so nothing
// noticed that DOCS_ROUTE_MAX_HITS had become decorative. Read the factory off the module's own
// metadata and drive it by hand (no DI graph, no database — the technique workflow.module.spec.ts
// uses for exactly this reason).
describe('DocsModule wires DOCS_ROUTE_MAX_HITS into the service it builds', () => {
  interface FactoryProvider {
    provide: unknown
    inject?: unknown[]
    useFactory?: (...args: never[]) => unknown
  }

  const serviceFactory = (): FactoryProvider => {
    const providers = (Reflect.getMetadata('providers', DocsModule) ?? []) as FactoryProvider[]
    const provider = providers.find((p) => p && p.provide === DocsService)
    if (!provider?.useFactory) {
      throw new Error('DocsModule declares no factory for DocsService')
    }
    return provider
  }

  // 6 entries, all matched by task='commit' — enough to see a cap of 2 bite.
  const mounted = [
    {
      id: 'standards',
      cfg: {
        id: 'standards',
        label: 'L',
        remote: 'https://git.test/s.git',
        indexPath: 'i',
        kind: 'markdown-index' as const,
      },
      repo: {
        ensure: async () => undefined,
        pull: async () => undefined,
        sha: async () => 'sha',
        readFile: async () =>
          Array.from(
            { length: 6 },
            (_, i) => `- [Git convention ${i}](git-convention-${i}.md) — c`,
          ).join('\n'),
      },
    },
  ]

  it('injects DOCS_SOURCES and ConfigService, in that order', () => {
    expect(serviceFactory().inject).toEqual([DOCS_SOURCES, ConfigService])
  })

  it('bounds route() at the configured value, not at the built-in default', async () => {
    const config = {
      get: (k: string) => (k === 'DOCS_ROUTE_MAX_HITS' ? '2' : undefined),
    } as unknown as ConfigService
    const svc = serviceFactory().useFactory!(...([mounted, config] as never[])) as DocsService
    const result = await svc.route({ task: 'commit', repo: 'r' })
    expect(result.hits).toHaveLength(2)
    expect(result.truncated).toEqual({ returned: 2, total: 6 })
  })

  it('falls back to the built-in default when the key is unset', async () => {
    const config = { get: () => undefined } as unknown as ConfigService
    const svc = serviceFactory().useFactory!(...([mounted, config] as never[])) as DocsService
    const result = await svc.route({ task: 'commit', repo: 'r' })
    expect(result.hits).toHaveLength(6)
    expect(result.truncated).toBeUndefined()
  })
})

describe('parseMaxHits', () => {
  it('defaults when unset', () => {
    expect(parseMaxHits(undefined)).toBe(10)
    expect(parseMaxHits('')).toBe(10)
  })

  it('accepts a positive integer', () => {
    expect(parseMaxHits('25')).toBe(25)
  })

  // 0 is **not** a legitimate deployment choice here (unlike the refresh interval): a cap of 0
  // means route never returns any pointer, and to a caller that looks exactly the same as "it is
  // not written down in the specification" — precisely the failure this axis does not allow.
  it('falls back to the default on a value that would silence routing entirely', () => {
    expect(parseMaxHits('0')).toBe(10)
    expect(parseMaxHits('-3')).toBe(10)
    expect(parseMaxHits('lots')).toBe(10)
    expect(parseMaxHits('2.5')).toBe(10)
  })
})

describe('parseRefreshMinutes', () => {
  it('defaults to hourly when unset', () => {
    expect(parseRefreshMinutes(undefined)).toBe(60)
  })

  it('accepts a positive number', () => {
    expect(parseRefreshMinutes('15')).toBe(15)
  })

  it('treats 0 as "no periodic refresh"', () => {
    expect(parseRefreshMinutes('0')).toBe(0)
  })

  it('falls back to the default on a value it cannot read, rather than never refreshing', () => {
    expect(parseRefreshMinutes('soon')).toBe(60)
    expect(parseRefreshMinutes('-5')).toBe(60)
  })
})
