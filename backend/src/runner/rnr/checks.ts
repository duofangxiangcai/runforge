import { createHash } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import type { CommandRecord, WorkspaceCheck } from './contract'
import { installDeps, type InstallSpec } from './deps'
import { gitOk, showFile } from './git'
import { readAs, run, writeAs, type AgentIds } from './proc'

// Workspace Checks (RNR L3.3, D-13.4, K-158): config read only from the target ref (fetched before the
// Agent into a read-only dir, rehashed before every Check), tools from the bundle, no network installs,
// exit codes and outputs recorded, never a verdict (JDG judges backend-side). A Check runs Agent-written
// code, so it runs as the Agent uid (`as`): /harness/token and /harness/model-token (0400, root) are
// unreadable to it, and its declared outputs are read back with the same rights (D-13.1, RNR inv 5).

/** Fetches every Check's config files from the target ref into `dir` (files 0444, dirs 0555). */
export async function fetchTargetConfig(
  repoDir: string,
  targetHead: string,
  checks: WorkspaceCheck[],
  dir: string,
): Promise<void> {
  mkdirSync(dir, { recursive: true })
  for (const path of new Set(checks.flatMap((c) => c.configPaths))) {
    const blob = await showFile(repoDir, targetHead, path)
    if (blob === null) continue // absent on the target: the Check runs with the tool's defaults
    const file = join(dir, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, blob)
  }
  lockDown(dir)
}

function lockDown(dir: string): void {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e)
    if (statSync(p).isDirectory()) lockDown(p)
    else chmodSync(p, 0o444)
  }
  chmodSync(dir, 0o555)
}

/** Hash of a Check's config as fetched (absent files hash as absent). */
export function configHash(dir: string, paths: string[]): string {
  const h = createHash('sha256')
  for (const p of [...paths].sort()) {
    h.update(p + '\0')
    h.update(existsSync(join(dir, p)) ? readFileSync(join(dir, p)) : '<absent>')
  }
  return h.digest('hex')
}

export interface CheckOutput {
  name: string // artifact name (class log-tail)
  file: string
}
export interface ChecksResult {
  records: CommandRecord[]
  outputs: CheckOutput[]
  gateOom: boolean
}
export interface ChecksInput {
  checks: WorkspaceCheck[]
  repoDir: string
  baselineDir: string
  targetHead: string
  targetConfigDir: string
  fetchedHashes: Map<string, string> // gateId -> configHash at fetch time
  toolsDir: string
  outDir: string
  reused: Set<string>
  baselineReused: Set<string>
  install?: InstallSpec
  as?: AgentIds
  onProgress: () => void
}

const OOM_EXIT = 137

function cgroupOomKills(): number {
  try {
    const m = /oom_kill (\d+)/.exec(readFileSync('/sys/fs/cgroup/memory.events', 'utf8'))
    return m ? Number(m[1]) : 0
  } catch {
    return 0
  }
}

/** One command run: printed output to `outFile`, declared output files copied beside it. */
async function runOne(
  check: WorkspaceCheck,
  cwd: string,
  toolsDir: string,
  outFile: string,
  as?: AgentIds,
) {
  const ids = as ? { uid: as.uid, gid: as.gid } : {}
  const outs = (check.outputs ?? []).map((p) => join(cwd, p))
  if (outs.length) await run('rm', ['-f', '--', ...outs], ids) // never a stale report
  const oomBefore = cgroupOomKills()
  const r = await run(check.command[0], check.command.slice(1), {
    cwd,
    timeoutMs: check.timeoutSec * 1000,
    ...ids,
    env: {
      PATH: `${toolsDir}:/usr/local/bin:/usr/bin:/bin`,
      HOME: as?.home ?? process.env.HOME ?? '/tmp',
      LANG: 'C.UTF-8',
      CI: 'true',
      npm_config_offline: 'true', // inv 3: no network install from a gate command
      npm_config_update_notifier: 'false',
    },
  })
  writeFileSync(outFile, `${r.stdout}\n--- stderr ---\n${r.stderr}`)
  const declared: { path: string; name: string; file: string }[] = []
  for (const p of check.outputs ?? []) {
    let body: Buffer
    try {
      body = await readAs(join(cwd, p), as)
    } catch {
      continue // absent, or not readable by the Agent uid (e.g. a symlink into /harness)
    }
    const name = `${outFile.slice(outFile.lastIndexOf('/') + 1).replace(/\.log$/, '')}--${p.replace(/\//g, '_')}`
    const file = join(dirname(outFile), name)
    writeFileSync(file, body)
    declared.push({ path: p, name, file })
  }
  const oom = r.code === OOM_EXIT && cgroupOomKills() > oomBefore
  const notRun = r.spawnError
    ? 'crashed'
    : r.timedOut
      ? 'timeout'
      : r.code === null
        ? 'crashed'
        : undefined
  return { exitCode: notRun ? null : r.code, oom, notRun, declared }
}

// `artifactRef` holds the spool name until the upload; runner.ts swaps in STO's artifact id.
const recordOutputs = (
  name: string,
  file: string,
  declared: { path: string; name: string; file: string }[],
): CommandRecord['outputs'] => [
  { path: name, artifactRef: name, bytes: statSync(file).size },
  ...declared.map((d) => ({ path: d.path, artifactRef: d.name, bytes: statSync(d.file).size })),
]

export async function runChecks(input: ChecksInput): Promise<ChecksResult> {
  mkdirSync(input.outDir, { recursive: true })
  const records: CommandRecord[] = []
  const outputs: CheckOutput[] = []
  let gateOom = false
  let baseline: 'none' | 'ready' | 'failed' = 'none'

  const ensureBaseline = async (): Promise<boolean> => {
    if (baseline === 'none') {
      try {
        await gitOk(input.repoDir, [
          'worktree',
          'add',
          '--quiet',
          '--detach',
          input.baselineDir,
          input.targetHead,
        ])
        // Baseline deps are installed here, lazily, on first need (fix-5 NEW-20).
        const ok =
          !input.install ||
          (await installDeps(input.baselineDir, input.install, { as: input.as })).ok
        baseline = ok ? 'ready' : 'failed'
      } catch {
        baseline = 'failed'
      }
    }
    return baseline === 'ready'
  }

  for (const check of input.checks) {
    const hash = configHash(input.targetConfigDir, check.configPaths)
    const base: Omit<CommandRecord, 'side' | 'exitCode'> = {
      gateId: check.gateId,
      profileKey: check.profileKey,
      outputs: [],
      oom: false,
      evicted: false,
      configRef: input.targetHead,
      configHash: hash,
    }
    if (input.reused.has(check.gateId)) {
      records.push({ ...base, side: 'change', exitCode: null, skipped: 'reused' })
    } else if (hash !== input.fetchedHashes.get(check.gateId)) {
      records.push({ ...base, side: 'change', exitCode: null, notRun: 'config-tampered' })
    } else {
      // The tool reads the target's config: the fetched copy is laid over the worktree's.
      // Written as the Agent uid: the worktree is the Agent's, a planted symlink must not steer a root write.
      for (const p of check.configPaths) {
        const src = join(input.targetConfigDir, p)
        if (!existsSync(src)) continue
        await writeAs(join(input.repoDir, p), readFileSync(src), input.as)
      }
      const name = `check-${check.gateId}-change.log`
      const file = join(input.outDir, name)
      let r = await runOne(check, input.repoDir, input.toolsDir, file, input.as)
      let rerun: CommandRecord['rerun']
      if (check.rerunRedsOnce && r.exitCode !== null && r.exitCode !== 0) {
        const first = r.exitCode
        r = await runOne(check, input.repoDir, input.toolsDir, file, input.as) // G-04: only the second run is recorded
        rerun = { firstExitCode: first }
      }
      input.onProgress()
      gateOom ||= r.oom
      outputs.push({ name, file }, ...r.declared)
      records.push({
        ...base,
        side: 'change',
        exitCode: r.exitCode,
        oom: r.oom,
        outputs: recordOutputs(name, file, r.declared),
        ...(rerun ? { rerun } : {}),
        ...(r.notRun ? { notRun: r.notRun } : {}),
      })
      // Baseline side: only when the change side is red and the preflight did not reuse it (Q-022).
      if (check.baseline && r.exitCode !== null && r.exitCode !== 0) {
        if (input.baselineReused.has(check.gateId)) {
          records.push({ ...base, side: 'baseline', exitCode: null, skipped: 'reused' })
        } else if (!(await ensureBaseline())) {
          records.push({
            ...base,
            side: 'baseline',
            exitCode: null,
            notRun: 'baseline-install-failed',
          })
        } else {
          const bname = `check-${check.gateId}-baseline.log`
          const bfile = join(input.outDir, bname)
          const b = await runOne(check, input.baselineDir, input.toolsDir, bfile, input.as)
          input.onProgress()
          gateOom ||= b.oom
          outputs.push({ name: bname, file: bfile }, ...b.declared)
          records.push({
            ...base,
            side: 'baseline',
            exitCode: b.exitCode,
            oom: b.oom,
            outputs: recordOutputs(bname, bfile, b.declared),
            ...(b.notRun ? { notRun: b.notRun } : {}),
          })
        }
      }
    }
  }
  return { records, outputs, gateOom }
}
