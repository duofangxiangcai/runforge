import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { adapterFor } from '../../runtime/agt/cli/adapters'
import { FakeBackend, HttpBackend, type BackendPort } from './backend-client'
import { RESULT_VERSION, ZERO_USAGE, parseAttemptSpec, type ResultJson } from './contract'
import { Runner, type RunnerEnv } from './runner'
import { Spool, realTiming } from './spool'
import { UsageCounter } from './usage'

// The runner image's entrypoint (under tini, PID 1). Subcommands (RNR L3.3, F-113):
//   run (default)                         the Attempt described by /harness/attempt.json
//   sandbox --spec f.json [--out dir]     the same state machine against an in-process fake backend
//   replay <recording> --cli <family>     feed a recorded event stream through the adapter
//   journal-check <journal.json>          validate a typed Journal
//   variants                              the variant slash commands the bundle carries
// Paths come from RNR_HARNESS_DIR (/harness), RNR_WORK_DIR (/work), RNR_SPOOL_DIR (/spool),
// RNR_AGENT_HOME (/home/agent); RNR_AGENT_UID / RNR_AGENT_GID name the Agent uid (inv 5).

const log = (fields: Record<string, unknown>) =>
  process.stdout.write(JSON.stringify({ at: new Date().toISOString(), ...fields }) + '\n')

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name)
  return i > 0 ? process.argv[i + 1] : undefined
}

function agentUid(): RunnerEnv['agentUid'] {
  const uid = Number(process.env.RNR_AGENT_UID)
  if (!Number.isInteger(uid) || uid <= 0) return undefined
  return { uid, gid: Number(process.env.RNR_AGENT_GID) || uid }
}

/** done_fail before the Attempt starts (unreadable spec, no Agent uid as root): reported when the attempt is addressable. */
async function reportSpecInvalid(
  raw: unknown,
  error: string,
  token: string,
  spoolDir: string,
  reason: 'core/runner:spec-invalid' | 'core/runner:uid-switch-failed' = 'core/runner:spec-invalid',
): Promise<number> {
  const r = raw as {
    attemptId?: unknown
    unit?: unknown
    repo?: { ref?: unknown }
    backend?: { baseUrl?: unknown }
  } | null
  if (typeof r?.attemptId !== 'string' || typeof r.backend?.baseUrl !== 'string') {
    log({ msg: 'spec unreadable and not addressable', error })
    return 1
  }
  const backend = new HttpBackend(r.backend.baseUrl, r.attemptId, token)
  const spool = new Spool(spoolDir, backend, typeof r.unit === 'string' ? r.unit : '')
  const result: ResultJson = {
    schemaVersion: RESULT_VERSION,
    attemptId: r.attemptId,
    bundleDigest: '',
    outcome: 'provision-failed',
    failureReason: reason,
    evidence: { kind: reason, detail: error.slice(0, 2000) },
    unitBranch: {
      ref: typeof r.repo?.ref === 'string' ? r.repo.ref : '',
      head: '',
      commits: 0,
      bundleRef: '',
    },
    treeHashes: { whole: '', codeNoCi: '' },
    deliverables: [],
    journal: [],
    checkRuns: [],
    usage: { sessionReported: { ...ZERO_USAGE }, metered: { ...ZERO_USAGE } },
    innerLoop: { revisions: 0, handedToGates: false },
    timings: { cloneMs: 0, installMs: 0, agentMs: 0, checksMs: 0, uploadMs: 0 },
    oob: [],
  }
  const body = JSON.stringify(result)
  spool.enqueue('result', 'result.json', body)
  if ((await spool.drain()).kind !== 'drained') return 1
  const ref = spool.ref('result', 'result.json')
  if (!ref) return 1
  await backend.result({ schemaVersion: RESULT_VERSION, artifactRef: ref.id, sha256: ref.sha256 })
  return 0
}

async function runAttempt(): Promise<number> {
  const harnessDir = process.env.RNR_HARNESS_DIR ?? '/harness'
  const spoolDir = process.env.RNR_SPOOL_DIR ?? '/spool'
  let raw: unknown
  let token = ''
  try {
    token = readFileSync(join(harnessDir, 'token'), 'utf8').trim()
    raw = JSON.parse(readFileSync(join(harnessDir, 'attempt.json'), 'utf8'))
  } catch (e) {
    log({ msg: 'attempt.json or token unreadable', error: String(e) })
    return 1
  }
  const parsed = parseAttemptSpec(raw)
  if (!parsed.ok) return reportSpecInvalid(raw, parsed.error, token, spoolDir)
  const spec = parsed.spec
  // Inv 5: as root the Agent CLI must drop to the Agent uid; without one it would run as root, so never start.
  const uid = agentUid()
  if (process.geteuid?.() === 0 && !uid) {
    return reportSpecInvalid(
      raw,
      'running as root without RNR_AGENT_UID: the Agent CLI would run as root',
      token,
      spoolDir,
      'core/runner:uid-switch-failed',
    )
  }
  const runner = new Runner(spec, {
    harnessDir,
    workDir: process.env.RNR_WORK_DIR ?? '/work',
    spoolDir,
    agentHome: process.env.RNR_AGENT_HOME ?? '/home/agent',
    agentUid: uid,
    podName: process.env.HOSTNAME ?? 'unknown',
    backend: new HttpBackend(spec.backend.baseUrl, spec.attemptId, token),
    timing: realTiming,
    log,
  })
  process.once('SIGTERM', () => {
    // No result.json on this path (RNR §3): checkpoint, marker, flush, exit 0.
    void runner.terminate().then(() => process.exit(0))
  })
  const end = await runner.run()
  log({ msg: 'runner end', end: end.kind })
  return 0
}

/** Sandbox (Q-020, FF-12): fixture spec, fake backend writing to ./out, no ticket and no live backend. */
// `agentUid` (root only): the Pod's split, the Agent CLI and Checks under that uid (selfcheck, inv 5).
export async function sandbox(
  specFile: string,
  outDir: string,
  backend?: BackendPort,
  agentUid?: RunnerEnv['agentUid'],
): Promise<{ end: Awaited<ReturnType<Runner['run']>>; out: string; harnessDir: string }> {
  const raw = JSON.parse(readFileSync(specFile, 'utf8')) as unknown
  const parsed = parseAttemptSpec(raw)
  if (!parsed.ok) throw new Error(`fixture spec invalid: ${parsed.error}`)
  mkdirSync(outDir, { recursive: true })
  const root = mkdtempSync(join(tmpdir(), 'rnr-sandbox-'))
  const harnessDir = join(root, 'harness')
  mkdirSync(join(harnessDir, 'bundle', 'tools'), { recursive: true })
  chmodSync(root, 0o755) // mkdtemp is 0700: the Agent uid must reach work/ and home/
  writeFileSync(join(harnessDir, 'model-token'), 'sandbox-model-token\n', { mode: 0o400 })
  writeFileSync(join(harnessDir, 'token'), 'sandbox-runner-token\n', { mode: 0o400 })
  const runner = new Runner(parsed.spec, {
    harnessDir,
    workDir: join(root, 'work'),
    spoolDir: join(root, 'spool'),
    agentHome: join(root, 'home'),
    ...(agentUid ? { agentUid } : {}),
    podName: 'sandbox',
    backend: backend ?? new FakeBackend(outDir),
    timing: realTiming,
    log: (f) => writeFileSync(join(outDir, 'runner.log'), JSON.stringify(f) + '\n', { flag: 'a' }),
    probe: async (entry) => entry !== parsed.spec.egressProbe.canary,
    tickMs: 1000,
  })
  const end = await runner.run()
  if (end.kind === 'done')
    writeFileSync(join(outDir, 'result.json'), JSON.stringify(end.result, null, 2))
  return { end, out: outDir, harnessDir }
}

function replay(file: string, cli: string): number {
  const adapter = adapterFor(cli)
  if (!adapter) {
    log({ msg: `no adapter for ${cli}` })
    return 2
  }
  const usage = new UsageCounter()
  const counts: Record<string, number> = {}
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    for (const ev of adapter.parseEvent(line)) {
      usage.count(ev)
      counts[ev.type] = (counts[ev.type] ?? 0) + 1
    }
  }
  log({
    msg: 'replay',
    events: counts,
    metered: usage.metered,
    sessionReported: usage.sessionReported,
  })
  return 0
}

export function journalCheck(doc: unknown): string[] {
  if (!Array.isArray(doc)) return ['journal is not an array']
  const errors: string[] = []
  doc.forEach((e: unknown, i) => {
    const entry = e as { kind?: unknown; questions?: unknown }
    if (!entry || typeof entry !== 'object' || typeof entry.kind !== 'string' || entry.kind === '')
      errors.push(`[${i}] has no kind`)
    else if (entry.kind === 'escalate' && !Array.isArray(entry.questions))
      errors.push(`[${i}] escalate without questions[]`)
  })
  return errors
}

function variants(): number {
  const dir = process.env.RNR_SKILLS_DIR ?? '/opt/agentkit-plugin/skills'
  const names = existsSync(dir)
    ? readdirSync(dir).filter((d) => existsSync(join(dir, d, 'SKILL.md')))
    : []
  for (const n of names.sort()) process.stdout.write(`/${n}\n`)
  return 0
}

async function main(): Promise<number> {
  const cmd = process.argv[2] ?? 'run'
  switch (cmd) {
    case 'run':
      return runAttempt()
    case 'sandbox': {
      const spec = arg('--spec')
      if (!spec || (arg('--backend') ?? 'fake') !== 'fake') {
        log({ msg: 'usage: runner sandbox --spec fixture.json [--backend fake] [--out dir]' })
        return 2
      }
      const r = await sandbox(resolve(spec), resolve(arg('--out') ?? 'out'))
      log({ msg: 'sandbox end', end: r.end.kind, out: r.out })
      return r.end.kind === 'done' ? 0 : 1
    }
    case 'replay':
      return replay(process.argv[3], arg('--cli') ?? 'claude-code')
    case 'journal-check': {
      const errors = journalCheck(JSON.parse(readFileSync(process.argv[3], 'utf8')))
      for (const e of errors) process.stderr.write(e + '\n')
      return errors.length ? 1 : 0
    }
    case 'variants':
      return variants()
    default:
      log({ msg: `unknown subcommand ${cmd}` })
      return 2
  }
}

if (require.main === module) {
  main().then(
    (code) => process.exit(code),
    (e) => {
      log({ msg: 'runner crashed', error: String(e) })
      process.exit(1)
    },
  )
}
