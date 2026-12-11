// PKT Compilers, Checks, Rules and the Locator (PKT §4). Each takes prefetched facts / the Deliverable
// and returns a typed result; none holds a storage handle. The checking logic is the old
// workflow/toolchain triage-outcome parse and the author guide's rules, as Verdicts with faults
// `profile` (triage), `image` (author) and `binding` (config).
import type {
  CheckManifest,
  CheckPlugin,
  CheckResult,
  CompilerManifest,
  CompilerPlugin,
  FindingRef,
  LocatorManifest,
  LocatorPlugin,
  Origin,
  RuleManifest,
  RulePlugin,
} from '../../visit/ph/sdk'
import {
  artifactBody,
  contentOf,
  isObj,
  manifestOf,
  str,
  verdict,
  type RedSpec,
} from '../lib/plugin'
import type { RepoEvidence } from './lib/evidence'
import type { CiCauseRecord } from './lib/ports'
import {
  NAME,
  PROFILE_FILE,
  RUNTIME_COMMAND_NAMES,
  isFailClosed,
  parseProfile,
  type ToolchainProfile,
} from './lib/profile'
import { NO_BINDING, type RuntimeBindingFact } from './sources'

export const PROFILE_TYPE = 'pkt.toolchain-profile@1'
export const IMAGE_TYPE = 'pkt.image-declaration@1'
const dec = new TextDecoder()

// ---------------- Compilers
export const TOOLCHAIN_PROFILE_COMPILER: CompilerPlugin = {
  manifest: manifestOf<CompilerManifest>('pkt/compiler/toolchain-profile'),
  compile({ deliverable }) {
    const bytes = deliverable.files.get(PROFILE_FILE)
    if (!bytes)
      return {
        kind: 'failed',
        reason: 'unparsable',
        detail: { message: `the attempt wrote no ${PROFILE_FILE}` },
      }
    const parsed = parseProfile(dec.decode(bytes))
    if (!parsed.ok)
      return { kind: 'failed', reason: 'unparsable', detail: { message: parsed.reason } }
    return {
      kind: 'compiled',
      artifacts: [{ type: PROFILE_TYPE, body: parsed.value as never, files: [PROFILE_FILE] }],
      refusals: [],
    }
  },
}

/** pkt.image-declaration@1: the declaration, the feature scripts and the CI file, by toolchain-repo path. */
export interface ImageDeclaration {
  name: string
  declaration: { base: string; features: Array<{ name: string; env?: Record<string, string> }> }
  files: Record<string, string>
}

const IMAGE_ROOT = 'toolchain/image/'
const IMAGE_DECL = /^images\/([^/]+)\.json$/

// F-239: the author mirrors its change under `.harness/out/toolchain/image/` with the toolchain
// repository's layout (`images/<name>.json`, `features/<f>/install.sh`, `.gitlab-ci.yml`).
export const IMAGE_DECLARATION_COMPILER: CompilerPlugin = {
  manifest: manifestOf<CompilerManifest>('pkt/compiler/image-declaration'),
  compile({ deliverable }) {
    const files: Record<string, string> = {}
    for (const [path, bytes] of deliverable.files)
      if (path.startsWith(IMAGE_ROOT)) files[path.slice(IMAGE_ROOT.length)] = dec.decode(bytes)
    const decls = Object.keys(files).filter((p) => IMAGE_DECL.test(p))
    if (decls.length !== 1) {
      return {
        kind: 'failed',
        reason: 'unparsable',
        detail: {
          message: `exactly one ${IMAGE_ROOT}images/<name>.json is required, found ${decls.length}`,
        },
      }
    }
    let declaration: unknown
    try {
      declaration = JSON.parse(files[decls[0]])
    } catch (e) {
      return {
        kind: 'failed',
        reason: 'unparsable',
        detail: { message: `${decls[0]} is not JSON: ${(e as Error).message}` },
      }
    }
    if (
      !isObj(declaration) ||
      typeof declaration.base !== 'string' ||
      !Array.isArray(declaration.features)
    ) {
      return {
        kind: 'failed',
        reason: 'unparsable',
        detail: { message: `${decls[0]} needs "base" and a "features" list` },
      }
    }
    const body: ImageDeclaration = {
      name: IMAGE_DECL.exec(decls[0])![1],
      declaration: declaration as never,
      files,
    }
    return {
      kind: 'compiled',
      artifacts: [
        {
          type: IMAGE_TYPE,
          body: body as never,
          files: Object.keys(files).map((p) => IMAGE_ROOT + p),
        },
      ],
      refusals: [],
    }
  },
}

// ---------------- Checks
const PROFILE_FAULT = 'profile'
const IMAGE_FAULT = 'image'
const BINDING_FAULT = 'binding'

/** Reds of a profile against the repository evidence (K-385, F-238). Exported for the selfcheck. */
export function profileReds(profile: ToolchainProfile, evidence: RepoEvidence | null): RedSpec[] {
  const reds: RedSpec[] = []
  const paths = new Set((evidence?.markers ?? []).map((mk) => mk.path))
  for (const k of RUNTIME_COMMAND_NAMES) {
    const cmd = profile.commands[k]
    if (cmd === undefined || cmd.trim() === '') {
      reds.push({
        category: `missing:${k}`,
        title: `the profile gives no "${k}" command`,
        detail:
          'derive every command from the repository build files; where it has no tool, give a command that exits 0 saying so',
      })
      continue
    }
    if (isFailClosed(cmd))
      reds.push({
        category: `fail-closed:${k}`,
        title: `the "${k}" command always fails or does nothing: ${cmd.slice(0, 120)}`,
      })
    const ev = profile.evidence[k] ?? []
    const bad = ev.filter((e) => !e.startsWith('none:') && !paths.has(e))
    if (ev.length === 0)
      reds.push({ category: `no-evidence:${k}`, title: `the "${k}" command cites no evidence` })
    else if (bad.length)
      reds.push({
        category: `unknown-evidence:${k}`,
        title: `the "${k}" command cites paths the evidence scan did not find: ${bad.join(', ')}`,
        path: bad[0],
      })
  }
  return reds
}

export const RUNTIME_COMMANDS: CheckPlugin = {
  manifest: manifestOf<CheckManifest>('pkt/check/runtime-commands'),
  evaluate(input) {
    const profile = artifactBody<ToolchainProfile>(input, PROFILE_TYPE)
    if (!profile)
      return {
        kind: 'notRun',
        reason: 'undecided',
        detail: { message: 'no compiled toolchain profile reached the check' },
      }
    const evidence = contentOf<RepoEvidence>(input.facts, 'pkt.repo-evidence@1')
    return verdict(this.manifest.id, PROFILE_FAULT, profileReds(profile, evidence))
  },
}

const URL = /https?:\/\//i
const MIRROR_URL = /https?:\/\/[^\s"']*\$\{?MIRROR/i

/** Reds of an image declaration against the triage profile (author guide rules). Exported for the selfcheck. */
export function imageReds(img: ImageDeclaration, profile: ToolchainProfile | null): RedSpec[] {
  const reds: RedSpec[] = []
  if (!profile)
    return [
      {
        category: 'no-profile',
        title: 'the triage profile is not available to judge the declaration against',
      },
    ]
  if (img.name !== profile.image.name)
    reds.push({
      category: 'name',
      title: `declares image "${img.name}", the profile names "${profile.image.name}"`,
    })
  const names = img.declaration.features.map((f) => (isObj(f as never) ? f.name : ''))
  if (names[0] !== 'base')
    reds.push({ category: 'first-feature', title: 'the first feature of a declaration is "base"' })
  if (names.join(',') !== profile.image.features.map((f) => f.name).join(',')) {
    reds.push({
      category: 'features',
      title: `declares features [${names.join(', ')}], the profile decided [${profile.image.features.map((f) => f.name).join(', ')}]`,
    })
  }
  for (const path of Object.keys(img.files)) {
    const feat = /^features\/([^/]+)\/(install\.sh|env)$/.exec(path)
    if (IMAGE_DECL.test(path) || path === '.gitlab-ci.yml') continue
    if (!feat) {
      reds.push({
        category: `path:${path}`,
        title: `${path} is not a path the author may write (images/, features/<f>/install.sh|env, .gitlab-ci.yml)`,
        path,
      })
      continue
    }
    if (!NAME.test(feat[1]) || !profile.newFeatures.includes(feat[1])) {
      reds.push({
        category: `feature-script:${feat[1]}`,
        title: `a script for feature "${feat[1]}", which the profile does not list as new`,
        path,
      })
      continue
    }
    if (feat[2] !== 'install.sh') continue
    const text = img.files[path]
    if (!text.startsWith('#!/bin/sh'))
      reds.push({
        category: `shebang:${feat[1]}`,
        title: `${path} must start with #!/bin/sh`,
        path,
      })
    if (!/^\s*set -eu\b/m.test(text))
      reds.push({ category: `set-eu:${feat[1]}`, title: `${path} must run with set -eu`, path })
    const direct = text
      .split('\n')
      .filter((l) => URL.test(l) && !MIRROR_URL.test(l) && !/^\s*#/.test(l))
    if (direct.length)
      reds.push({
        category: `mirror:${feat[1]}`,
        title: `${path} downloads outside $MIRROR: ${direct[0].trim().slice(0, 120)}`,
        path,
      })
  }
  for (const f of profile.newFeatures) {
    if (img.files[`features/${f}/install.sh`] === undefined)
      reds.push({
        category: `missing-script:${f}`,
        title: `new feature "${f}" has no features/${f}/install.sh`,
      })
  }
  if (profile.outcome === 'new') {
    const ci = img.files['.gitlab-ci.yml'] ?? ''
    for (const job of ['build-image', 'scan-image', 'push-image']) {
      if (!ci.includes(`${job}:${img.name}:`))
        reds.push({
          category: `ci:${job}`,
          title: `a new image needs the ${job}:${img.name} job in .gitlab-ci.yml`,
        })
    }
  }
  return reds
}

export const IMAGE_DECLARATION: CheckPlugin = {
  manifest: manifestOf<CheckManifest>('pkt/check/image-declaration'),
  evaluate(input) {
    const img = input.artifacts.find((a) => a.type === IMAGE_TYPE)?.body as unknown as
      | ImageDeclaration
      | undefined
    if (!img)
      return {
        kind: 'notRun',
        reason: 'undecided',
        detail: { message: 'no compiled image declaration reached the check' },
      }
    const profile = artifactBody<ToolchainProfile>(input, PROFILE_TYPE)
    return verdict(this.manifest.id, IMAGE_FAULT, imageReds(img, profile))
  },
}

const CERT = /cert|x509|tls|ssl/i
const TRANSIENT = /reset|timeout|timed[- ]?out|econnreset|etimedout|econnrefused/i

// F-240, CP8, W3 (K-386, F-239): green passes; a code red is fault image (author retries); the
// image-contract probe's certificate error is config, a reset/timeout is infra.
export const TOOLCHAIN_CI: CheckPlugin = {
  manifest: manifestOf<CheckManifest>('pkt/check/toolchain-ci'),
  evaluate(input): CheckResult {
    const r = contentOf<CiCauseRecord>(input.facts, 'pkd.ci-cause@1')
    if (!r)
      return {
        kind: 'notRun',
        reason: 'undecided',
        detail: { message: 'no CI cause for the toolchain MR head' },
      }
    if (r.cause === 'green') return verdict(this.manifest.id, IMAGE_FAULT, [])
    if (r.cause !== 'code')
      return {
        kind: 'notRun',
        reason: 'undecided',
        detail: { message: `CI cause ${r.cause} decides nothing` },
      }
    const failed = r.jobs.filter((j) => j.status === 'failed')
    const contract = failed.find((j) => /contract/i.test(j.name) && j.errorKind)
    if (contract && CERT.test(contract.errorKind!)) {
      return {
        kind: 'failed',
        reason: 'image-contract-cert-refused',
        detail: { message: `image contract probe ${contract.name}: ${contract.errorKind}` },
      }
    }
    if (contract && TRANSIENT.test(contract.errorKind!)) {
      return {
        kind: 'failed',
        reason: 'image-contract-transient',
        detail: { message: `image contract probe ${contract.name}: ${contract.errorKind}` },
      }
    }
    return verdict(this.manifest.id, IMAGE_FAULT, [
      {
        category: `ci-code:${r.pipelineId}`,
        title: `the toolchain pipeline ${r.pipelineId} is red at ${r.sha.slice(0, 12)}`,
        detail: failed.length
          ? `failed jobs: ${failed.map((j) => `${j.name}${j.errorKind ? ` (${j.errorKind})` : ''}`).join(', ')}`
          : 'CIO attributed the red to the change',
        reproduction: {
          kind: 'steps',
          steps: [
            `open pipeline ${r.pipelineId} at ${r.sha}`,
            ...failed.map((j) => `job ${j.name}: ${j.status}`),
          ],
        },
      },
    ])
  },
}

// K-387: the binding exists and its profile is usable (all eight commands, none fail-closed, an image).
export const BINDING_ACTIVE: CheckPlugin = {
  manifest: manifestOf<CheckManifest>('pkt/check/binding-active'),
  evaluate(input) {
    const b = contentOf<RuntimeBindingFact>(input.facts, 'pkt.runtime-binding@1')
    if (!b)
      return { kind: 'notRun', reason: 'undecided', detail: { message: 'no runtime binding fact' } }
    const reds: RedSpec[] = []
    if (!b.image) reds.push({ category: 'image', title: `profile ${b.profileKey} has no image` })
    const closed = RUNTIME_COMMAND_NAMES.filter((k) => isFailClosed(b.commands[k]))
    if (closed.length)
      reds.push({
        category: 'commands',
        title: `profile ${b.profileKey} has fail-closed or missing commands: ${closed.join(', ')}`,
      })
    return verdict(this.manifest.id, BINDING_FAULT, reds)
  },
}

// ---------------- Rules
// K-384, F-237: only a repository without a binding. Only a probe-mode `no-binding` passes; a fact the
// caller did not supply (absent `not-supplied`) or a binding refuses (fail closed).
export const REPO_WITHOUT_BINDING: RulePlugin = {
  manifest: manifestOf<RuleManifest>('pkt/rule/repo-without-binding'),
  test(facts) {
    const f = facts.get('pkt.runtime-binding@1')
    return f.state === 'absent' && f.why === NO_BINDING
  },
}

// K-388, F-242: one approval point per station, a declared boolean config switch (default false).
export const APPROVAL_ENABLED: RulePlugin = {
  manifest: manifestOf<RuleManifest>('pkt/rule/approval-enabled'),
  test(facts, params) {
    const key = str(params, 'key')
    const cfg = contentOf<Record<string, unknown>>(facts, 'core.config@1')
    return key !== null && isObj(cfg as never) && cfg![key] === true
  },
}

// The fact binding-not-active awaits (K-387).
export const BINDING_OBSERVED: RulePlugin = {
  manifest: manifestOf<RuleManifest>('pkt/rule/binding-observed'),
  test: (facts) => facts.get('pkt.runtime-binding@1').state === 'content',
}

// ---------------- Locator
// The station's own layer and a fault-less red → author (retry in the Visit, agent-failure, fix-2 R9);
// a fault the station routes to itself → self (V-71); another declared fault → upstream (profile →
// triage, image → author, F-238); anything else is undeterminable.
export const BY_FAULT: LocatorPlugin = {
  manifest: manifestOf<LocatorManifest & { origins: string[] }>('pkt/locator/by-fault'),
  locate({ reds, station, faults }) {
    const origins: Array<{ findingRef: FindingRef; origin: Origin }> = []
    const unknown: FindingRef[] = []
    for (const { finding } of reds) {
      const fault = finding.fault
      const origin: Origin | null =
        !fault || fault === 'author' || fault === station.layer
          ? { kind: 'author' }
          : station.selfFaults?.includes(fault)
            ? { kind: 'self' }
            : faults.includes(fault)
              ? { kind: 'upstream', fault }
              : null
      if (origin) origins.push({ findingRef: finding.ref, origin })
      else unknown.push(finding.ref)
    }
    return unknown.length
      ? {
          kind: 'undeterminable',
          why: 'fault not declared by the toolchain workflow',
          findingRefs: unknown,
        }
      : { kind: 'located', origins }
  },
}

export const PKT_JUDGING = [
  TOOLCHAIN_PROFILE_COMPILER,
  IMAGE_DECLARATION_COMPILER,
  RUNTIME_COMMANDS,
  IMAGE_DECLARATION,
  TOOLCHAIN_CI,
  BINDING_ACTIVE,
  REPO_WITHOUT_BINDING,
  APPROVAL_ENABLED,
  BINDING_OBSERVED,
  BY_FAULT,
]
