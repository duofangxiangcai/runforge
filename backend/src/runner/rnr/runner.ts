import {
  chmodSync,
  chownSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { DEFAULT_CREDENTIAL_PATTERNS, credentialMatcher } from '../../edges/sto/credential-filter'
import { adapterFor } from '../../runtime/agt/cli/adapters'
import type { AgentCliPort } from '../../runtime/agt/agt.types'
import { runAgent } from './agent'
import type { BackendPort } from './backend-client'
import {
  configHash,
  fetchTargetConfig,
  runChecks,
  type CheckOutput,
  type ChecksResult,
} from './checks'
import {
  RESULT_VERSION,
  RUNNER_CONFIG,
  ZERO_USAGE,
  resultJsonSchema,
  type AttemptSpec,
  type CommandRecord,
  type Heartbeat,
  type JournalEntry,
  type ResultJson,
  type RunnerFailureReason,
  type RunnerMarker,
  type RunnerPhase,
} from './contract'
import { depsFingerprint, installDeps } from './deps'
import { probeEgress, reachable } from './egress'
import {
  RUNNER_IDENTITY,
  cloneUnit,
  excludeHarnessFiles,
  git,
  gitOk,
  gitRunsAs,
  reviewCommits,
  treeHashes,
  withGitRetry,
  writeBundle,
} from './git'
import { filesAs, readAs, run, writeAs, type AgentIds } from './proc'
import { LaunchRefError, expandLaunch, type ExpandedLaunch } from './refs'
import { Spool, type Timing } from './spool'
import { sha256Hex } from '../../core/util/sha256'

// The runner process (RNR §3): one state machine, a 60 s tick (heartbeat + best-effort checkpoint) and
// the spool uploader. It reports a FailureReason or a marker and never classifies (K-024).

export interface RunnerEnv {
  harnessDir: string // /harness: attempt.json, token, model-token, bundle/, target-config/
  workDir: string // /work: repo/, scratch/, baseline/, peers/
  spoolDir: string // /spool
  agentHome: string // /home/agent (session data under .session/)
  agentUid?: { uid: number; gid: number }
  podName: string
  backend: BackendPort
  timing: Timing
  log: (fields: Record<string, unknown>) => void
  probe?: (entry: string) => Promise<boolean>
  tickMs?: number // default RUNNER_CONFIG.heartbeatSec; the sandbox shortens it
}

export type RunEnd =
  | { kind: 'done'; result: ResultJson }
  | { kind: 'terminated' }
  | { kind: 'refused'; status: number }

const isCredential = credentialMatcher([...DEFAULT_CREDENTIAL_PATTERNS, '*token*'])

class Failed extends Error {
  constructor(
    readonly reason: RunnerFailureReason,
    readonly detail: string,
    readonly outcome: ResultJson['outcome'] = 'provision-failed',
  ) {
    super(`${reason}: ${detail}`)
  }
}
class Stopped extends Error {}

export class Runner {
  private phase: RunnerPhase = 'boot'
  private progressSeq = 0
  private checkpointSeq = 0
  private checkpointRef?: string
  private readonly markers = new Set<RunnerMarker>()
  private readonly abort = new AbortController()
  private terminating = false
  private stopStatus = 0
  private tick?: NodeJS.Timeout
  private baseHead?: string
  private tokens = 0
  private innerRevisions = 0
  private readonly spool: Spool
  private readonly repoDir: string
  private readonly scratch: string
  private readonly gitOut: string // runner-private dir the Agent uid may write: bundles and session tgz
  private readonly agent?: AgentIds
  private readonly timings = { cloneMs: 0, installMs: 0, agentMs: 0, checksMs: 0, uploadMs: 0 }

  constructor(
    private readonly spec: AttemptSpec,
    private readonly env: RunnerEnv,
  ) {
    this.spool = new Spool(env.spoolDir, env.backend, spec.unit, env.timing)
    this.repoDir = join(env.workDir, 'repo')
    this.scratch = join(env.workDir, 'runner') // runner-private; the Agent's scratch is /work/scratch
    this.gitOut = join(this.scratch, 'git')
    if (env.agentUid) this.agent = { ...env.agentUid, home: env.agentHome }
  }

  private log(msg: string, extra: Record<string, unknown> = {}): void {
    this.env.log({
      msg,
      runId: this.spec.runId,
      entryKey: this.spec.entryKey,
      attemptId: this.spec.attemptId,
      unit: this.spec.unit,
      n: this.spec.n,
      workspace: this.env.podName,
      phase: this.phase,
      ...extra,
    })
  }

  private setPhase(p: RunnerPhase): void {
    if (this.terminating && p !== 'terminating') throw new Stopped()
    this.phase = p
    this.progressSeq++
    this.log('phase')
  }

  private progress = (): void => {
    this.progressSeq++
  }

  // ------------------------------------------------------------------ tick loop (§3, K-081, W20)
  private startTick(): void {
    const ms = this.env.tickMs ?? RUNNER_CONFIG.heartbeatSec * 1000
    let busy = false
    this.tick = setInterval(() => {
      if (busy || this.phase === 'boot' || this.phase === 'done' || this.phase === 'terminating')
        return
      busy = true
      void this.beat()
        .then(() => (this.stopStatus === 0 ? this.checkpoint() : undefined)) // 410/401: the upload would be refused
        .catch((e) => this.log('tick failed', { error: String(e) }))
        .finally(() => (busy = false))
    }, ms)
    this.tick.unref()
  }

  private async beat(): Promise<void> {
    const hb: Heartbeat = {
      at: new Date(this.env.timing.now()).toISOString(),
      phase: this.phase,
      tokensMetered: this.tokens,
      innerRevisions: this.innerRevisions,
      progressSeq: this.progressSeq,
      checkpointSeq: this.checkpointSeq,
      ...(this.checkpointRef ? { checkpointRef: this.checkpointRef } : {}),
      spoolDepth: this.spool.depth,
    }
    const r = await this.env.backend.heartbeat(hb)
    // 410: the Attempt no longer runs; 401: its token was revoked. Either way the runner stops (VEX §2.3).
    if (r.status === 410 || r.status === 401) {
      this.log('backend stopped the attempt', { status: r.status })
      this.stopStatus = r.status
      void this.terminate()
    }
  }

  /** One checkpoint at a time: a tick and terminate share the in-flight one (no two writers of checkpoint-<seq>). */
  private inFlight: Promise<void> | null = null
  private checkpoint(): Promise<void> {
    this.inFlight ??= this.writeCheckpoint().finally(() => (this.inFlight = null))
    return this.inFlight
  }

  /** Best effort: the Unit branch as a bundle plus the CLI session (credential-shaped files excluded). */
  private async writeCheckpoint(): Promise<void> {
    if (!this.baseHead || !existsSync(join(this.repoDir, '.git'))) return
    const seq = this.checkpointSeq + 1
    try {
      const bundle = join(this.gitOut, `checkpoint-${seq}.bundle`)
      const b = await writeBundle(this.repoDir, this.spec.repo.ref, this.baseHead, bundle)
      const put = await this.env.backend.put(
        'checkpoint',
        `checkpoint-${seq}.bundle`,
        b.bytes,
        this.spec.unit,
      )
      if (put.status < 200 || put.status >= 300 || !put.body)
        throw new Error(`checkpoint upload ${put.status}`)
      const session = join(this.env.agentHome, '.session')
      if (existsSync(session)) {
        const tgz = join(this.gitOut, `checkpoint-${seq}-session.tgz`)
        const excludes = [...DEFAULT_CREDENTIAL_PATTERNS, '*token*'].map((p) => `--exclude=${p}`)
        // The session dir is the Agent's: tar runs as the Agent uid (a planted symlink cannot reach /harness).
        const ids = this.agent ? { uid: this.agent.uid, gid: this.agent.gid } : {}
        const t = await run(
          'tar',
          ['--ignore-case', ...excludes, '-czf', tgz, '-C', session, '.'],
          { timeoutMs: 30_000, ...ids },
        )
        if (t.code === 0)
          await this.env.backend.put(
            'checkpoint',
            `checkpoint-${seq}-session.tgz`,
            await readAs(tgz, this.agent),
            this.spec.unit,
          )
      }
      this.checkpointSeq = seq
      this.checkpointRef = put.body.id
      this.log('checkpoint', { head: b.head, commits: b.commits })
    } catch (e) {
      this.log('checkpoint failed', { error: String(e) }) // W20: next tick retries; state unchanged
    }
  }

  // ------------------------------------------------------------------ SIGTERM (§3, L3.3)
  async terminate(): Promise<void> {
    if (this.terminating) return
    this.terminating = true
    this.phase = 'terminating'
    this.abort.abort()
    this.log('terminating')
    const graceEnd = this.env.timing.now() + RUNNER_CONFIG.sigtermCheckpointSec * 1000
    // 410/401: the backend stopped the Attempt or revoked its token, a new checkpoint would only be refused; an
    // in-flight one is still awaited (within the grace) so nothing writes after terminate returns.
    const cp = this.stopStatus === 0 ? this.checkpoint() : this.inFlight
    if (cp)
      await Promise.race([cp, this.env.timing.sleep(RUNNER_CONFIG.sigtermCheckpointSec * 1000)])
    if (this.stopStatus === 0) {
      this.markers.add('evicted-sigterm')
      this.spool.enqueue(
        'log-tail',
        'oob.json',
        JSON.stringify({ attemptId: this.spec.attemptId, oob: [...this.markers] }),
      )
    }
    const left = Math.max(1000, graceEnd + 10_000 - this.env.timing.now())
    await Promise.race([this.spool.drain(), this.env.timing.sleep(left)])
    if (this.tick) clearInterval(this.tick)
  }

  // ------------------------------------------------------------------ main state machine
  async run(): Promise<RunEnd> {
    gitRunsAs(undefined) // clone and integrate run as the runner, before any Agent code exists
    this.startTick()
    mkdirSync(this.gitOut, { recursive: true })
    const t0 = this.env.timing.now()
    const deadlineAt = t0 + this.spec.budgets.durationSec * 1000
    let failure: Failed | null = null
    const out: Partial<ResultJson> = {}
    let checks: ChecksResult = { records: [], outputs: [], gateOom: false }
    try {
      // cloning
      this.setPhase('cloning')
      const c0 = this.env.timing.now()
      const cloned = await cloneUnit(this.repoDir, this.spec.repo, this.env.timing, {
        unitMustExist: this.spec.mode === 'checks-only',
        ...(this.spec.change
          ? { start: { branch: this.spec.change.sourceBranch, sha: this.spec.change.headSha } }
          : {}),
      })
      if (!cloned.ok) throw new Failed(cloned.reason, cloned.detail)
      this.baseHead = this.spec.mode === 'checks-only' ? cloned.targetHead : cloned.baseHead
      const targetHead = cloned.targetHead
      const peerHeads = await this.clonePeers()
      excludeHarnessFiles(this.repoDir)
      this.timings.cloneMs = this.env.timing.now() - c0

      if (this.spec.integrate) out.integration = await this.integrate(this.spec.integrate.unitRefs)

      // mounting: .harness, worktree deliverables, read-only target config (D-13.4). Before hand-off, so
      // every runner write lands while nothing Agent-controlled has run yet.
      this.setPhase('mounting')
      const fetchedHashes = await this.mount(targetHead, deadlineAt)
      // From here on the worktree is the Agent uid's and everything touching it runs with that uid
      // (install scripts, git, Checks): Unit-branch code is Agent-written code (D-13.1, inv 5).
      await this.handToAgent()

      // installing
      this.setPhase('installing')
      let depsFp: string | null = null
      if (this.spec.install) {
        const i = await installDeps(this.repoDir, this.spec.install, {
          depCache: this.spec.depCache,
          as: this.agent,
        })
        this.timings.installMs = i.ms
        if (!i.ok) throw new Failed(i.reason, i.detail)
        depsFp = i.fingerprint
      }
      const agentMode = this.spec.mode === 'agent' && !this.spec.integrate

      let launch: ExpandedLaunch | null = null
      let adapter: AgentCliPort | undefined
      if (agentMode) {
        adapter = adapterFor(this.spec.adapter.cliFamily)
        if (!adapter)
          throw new Failed(
            'core/runner:spec-invalid',
            `no adapter for ${this.spec.adapter.cliFamily}`,
          )
        launch = this.expand(this.spec.launch)
        for (const f of launch.files) await writeAs(f.path, f.content, this.agent)
        // probing
        this.setPhase('probing')
        const egress = await probeEgress(this.spec.egressProbe, this.env.probe ?? reachable)
        if (!egress.ok) throw new Failed('core/runner:egress-policy', egress.detail)
      }
      const started = await this.postStarted()
      if (!started) return { kind: 'refused', status: this.stopStatus }

      if (agentMode && adapter && launch) {
        this.setPhase('agent')
        const a = await runAgent({
          adapter,
          launch,
          context: this.spec.context,
          sessionIdShape: this.spec.launch.sessionIdShape,
          innerLoop: this.spec.innerLoop,
          expand: (l) => this.expand(l),
          cwd: this.repoDir,
          home: this.env.agentHome,
          deadlineAt,
          agentUid: this.env.agentUid,
          transcriptFile: join(this.scratch, 'transcript.jsonl'),
          timing: this.env.timing,
          onProgress: (tokens) => {
            this.progress()
            this.tokens = tokens
          },
          onPhase: (p) => (this.phase = p),
          signal: this.abort.signal,
        })
        if (this.terminating) throw new Stopped()
        this.timings.agentMs = a.agentMs
        this.tokens = a.usage.tokens
        this.innerRevisions = a.innerRevisions
        out.usage = { sessionReported: a.usage.sessionReported, metered: a.usage.metered }
        out.innerLoop = { revisions: a.innerRevisions, handedToGates: a.handedToGates }
        if (a.budgetStop) out.budgetStop = 'duration'
        if (a.uidFailed) throw new Failed('core/runner:uid-switch-failed', a.spawnError ?? '')
        if (a.spawnError) throw new Failed('core/agent:cli-error', a.spawnError, 'cli-failed')
        if (a.zeroTraffic) {
          this.markers.add('zero-traffic')
          throw new Failed('core/agent:no-traffic', 'zero tokens and no first output', 'cli-failed')
        }
        if (a.streamCutExhausted) {
          this.markers.add('stream-cut')
          throw new Failed(
            'core/agent:stream-cut',
            `stream cut after ${a.resumes} resume(s)`,
            'cli-failed',
          )
        }
        if (!a.budgetStop && !a.handedToGates && a.exitCode !== 0) {
          throw new Failed(
            'core/agent:cli-error',
            `exit ${a.exitCode}: ${a.stderrTail.slice(-300)}`,
            'cli-failed',
          )
        }

        // post-agent
        this.setPhase('post-agent')
        const review = await reviewCommits(this.repoDir, this.baseHead)
        if (review.missingTrailer.length) {
          out.evidence = {
            kind: 'core/runner:trailer-mismatch',
            detail: `commits without AI-Contribution: ${review.missingTrailer.join(',')}`,
          }
        }
        if (
          this.spec.install &&
          depsFp !== null &&
          depsFingerprint(this.repoDir, this.spec.install) !== depsFp
        ) {
          const i = await installDeps(this.repoDir, this.spec.install, {
            offline: true,
            as: this.agent,
          })
          if (!i.ok) throw new Failed(i.reason, i.detail, 'cli-failed')
        }
        out.journal = await this.readJournal()
        out.rejections =
          (await this.readJson<{ findingId: string; reason: string }[]>('rejections.json')) ??
          undefined
        out.innerLoop.reviewRecord = await this.reviewRecord()
        const esc = out.journal.find((e) => e.kind === 'escalate')
        if (esc) {
          out.outcome = 'escalated'
          out.escalate = {
            questions: Array.isArray(esc.questions)
              ? (esc.questions as { text: string; about: string }[])
              : [],
            ...(typeof esc.environment === 'boolean' ? { environment: esc.environment } : {}),
          }
        } else if (!a.budgetStop) {
          const commits = Number(
            (await gitOk(this.repoDir, ['rev-list', '--count', `${this.baseHead}..HEAD`])) || 0,
          )
          if (commits === 0)
            throw new Failed('core/agent:no-commit', 'no commit on the unit branch', 'cli-failed')
          if (out.journal.length === 0)
            throw new Failed(
              'core/agent:no-journal',
              '.harness/journal.json missing or empty',
              'cli-failed',
            )
        }
      }

      if (this.spec.mode === 'manual') {
        // Manual mode (VEX §9.12): a human works in this Workspace (debug terminal, Agent uid); the runner
        // idles until VEX reports the human's admitted manual.done, then the same Checks and upload run.
        this.setPhase('manual')
        if (!(await this.awaitHuman(deadlineAt))) out.budgetStop = 'duration'
        this.setPhase('post-agent')
        const review = await reviewCommits(this.repoDir, this.baseHead)
        if (review.missingTrailer.length) {
          out.evidence = {
            kind: 'core/runner:trailer-mismatch',
            detail: `commits without AI-Contribution: ${review.missingTrailer.join(',')}`,
          }
        }
        if (
          this.spec.install &&
          depsFp !== null &&
          depsFingerprint(this.repoDir, this.spec.install) !== depsFp
        ) {
          const i = await installDeps(this.repoDir, this.spec.install, {
            offline: true,
            as: this.agent,
          })
          if (!i.ok) throw new Failed(i.reason, i.detail, 'cli-failed')
        }
        out.journal = await this.readJournal()
      }

      // tree hashes, verdictKey preflight, checks
      const head = await gitOk(this.repoDir, ['rev-parse', 'HEAD'])
      out.treeHashes = await treeHashes(this.repoDir, head)
      if (this.spec.workspaceChecks.some((c) => c.baseline))
        out.treeHashes.baseline = await treeHashes(this.repoDir, targetHead)
      if (
        out.outcome !== 'escalated' &&
        !out.budgetStop &&
        out.integration?.status !== 'conflict' &&
        out.integration?.status !== 'fetch-failed'
      ) {
        this.setPhase('checks')
        const k0 = this.env.timing.now()
        const pre =
          this.spec.mode === 'checks-only' ? null : await this.preflight(out.treeHashes, peerHeads)
        checks = await runChecks({
          checks: this.spec.workspaceChecks,
          repoDir: this.repoDir,
          baselineDir: join(this.env.workDir, 'baseline'),
          targetHead,
          targetConfigDir: join(this.env.harnessDir, 'target-config'),
          fetchedHashes,
          toolsDir: join(this.env.harnessDir, 'bundle', 'tools'),
          outDir: join(this.scratch, 'checks'),
          reused: new Set(pre?.reused ?? []),
          baselineReused: new Set(pre?.baselineReused ?? []),
          install: this.spec.install,
          as: this.agent,
          onProgress: this.progress,
        })
        if (checks.gateOom) this.markers.add('gate-oom')
        this.timings.checksMs = this.env.timing.now() - k0
      }
      out.outcome ??= 'completed'
    } catch (e) {
      if (e instanceof Stopped || this.terminating) return { kind: 'terminated' }
      failure =
        e instanceof Failed
          ? e
          : new Failed(
              this.phase === 'cloning' ? 'core/runner:clone-transient' : 'core/runner:spec-invalid',
              String(e),
            )
      if (e instanceof LaunchRefError) failure = new Failed(e.reason, e.message)
      this.log('failed', { reason: failure.reason, detail: failure.detail })
    }
    return this.upload(out, failure, checks)
  }

  // ------------------------------------------------------------------ helpers of the phases
  private expand(l: AttemptSpec['launch']): ExpandedLaunch {
    return expandLaunch(l, { baseUrl: this.spec.backend.baseUrl, harnessDir: this.env.harnessDir })
  }

  private async clonePeers(): Promise<{ url: string; head: string }[]> {
    const heads: { url: string; head: string }[] = []
    for (const [i, p] of this.spec.repo.peerRepos.entries()) {
      const dir = join(this.env.workDir, 'peers', String(i))
      const r = await withGitRetry(
        () =>
          git(null, ['clone', '--quiet', '--depth', '1', '--branch', p.ref, p.url, dir], 600_000),
        this.env.timing,
      )
      if (!r.ok) throw new Failed(r.reason, `peer ${i}: ${r.detail}`)
      heads.push({
        url: p.url.replace(/^([a-z]+:\/\/)[^/@]*@/i, '$1'),
        head: await gitOk(dir, ['rev-parse', 'HEAD']),
      })
    }
    return heads
  }

  /** Join Workspace (VEX §9.7): merge the pushed Unit branches in order; no Agent. */
  private async integrate(refs: string[]): Promise<NonNullable<ResultJson['integration']>> {
    for (const ref of refs) {
      const f = await withGitRetry(
        () =>
          git(
            this.repoDir,
            ['fetch', '--quiet', 'origin', `+refs/heads/${ref}:refs/remotes/origin/${ref}`],
            300_000,
          ),
        this.env.timing,
      )
      if (!f.ok) return { status: 'fetch-failed', conflicts: [ref] }
      const m = await git(this.repoDir, [
        ...RUNNER_IDENTITY,
        'merge',
        '--no-ff',
        '--no-verify',
        '-m',
        `Merge ${ref}\n\nAI-Contribution: ai-auto\n`,
        `origin/${ref}`,
      ])
      if (m.code !== 0) {
        const conflicts = (
          await git(this.repoDir, ['diff', '--name-only', '--diff-filter=U'])
        ).stdout
          .split('\n')
          .filter(Boolean)
        await git(this.repoDir, ['merge', '--abort'])
        return { status: 'conflict', conflicts }
      }
    }
    return { status: 'merged' }
  }

  private async mount(targetHead: string, deadlineAt: number): Promise<Map<string, string>> {
    const harness = join(this.repoDir, '.harness')
    mkdirSync(harness, { recursive: true })
    for (const m of this.spec.mounts) {
      mkdirSync(dirname(join(harness, m.path)), { recursive: true })
      writeFileSync(join(harness, m.path), m.content)
    }
    writeFileSync(
      join(harness, 'budget.json'),
      JSON.stringify({
        durationSec: this.spec.budgets.durationSec,
        deadline: new Date(deadlineAt).toISOString(),
        tokens: this.spec.budgets.tokens,
      }),
    )
    if (this.spec.worktreeDeliverables.length) {
      const r = await this.env.backend.mount()
      if (r.status !== 200 || !r.body)
        throw new Failed('core/runner:spec-invalid', `mount plan ${r.status}`)
      const wanted = new Set(this.spec.worktreeDeliverables.map((d) => d.path))
      for (const f of r.body.worktree) {
        if (!wanted.has(f.path) || f.path.startsWith('/') || f.path.split('/').includes('..'))
          continue
        mkdirSync(dirname(join(this.repoDir, f.path)), { recursive: true })
        writeFileSync(join(this.repoDir, f.path), Buffer.from(f.contentBase64, 'base64'))
      }
    }
    const configDir = join(this.env.harnessDir, 'target-config')
    await fetchTargetConfig(this.repoDir, targetHead, this.spec.workspaceChecks, configDir)
    return new Map(
      this.spec.workspaceChecks.map((c) => [c.gateId, configHash(configDir, c.configPaths)]),
    )
  }

  /**
   * The worktree, the Agent's scratch, home and baseline dir become the Agent uid's. In .harness the dirs
   * are the Agent's (it writes journal.json, out/) and every file the runner mounted is root's and 0444.
   * /work and /spool (emptyDirs, 0777) become 0755, so the Agent cannot swap the runner's own dirs for
   * symlinks. From now on git runs as the Agent uid.
   */
  private async handToAgent(): Promise<void> {
    mkdirSync(join(this.env.agentHome, '.session'), { recursive: true })
    if (!this.agent) return
    const owner = `${this.agent.uid}:${this.agent.gid}`
    const agentDirs = [
      this.repoDir,
      join(this.env.workDir, 'scratch'),
      join(this.env.workDir, 'baseline'),
      this.gitOut,
      this.env.agentHome,
    ]
    for (const d of agentDirs) {
      mkdirSync(d, { recursive: true })
      const r = await run('chown', ['-R', owner, d])
      if (r.code !== 0) throw new Failed('core/runner:uid-switch-failed', r.stderr.trim())
    }
    const lock = (p: string) => {
      for (const e of readdirSync(p)) {
        const f = join(p, e)
        const st = lstatSync(f)
        if (st.isDirectory()) lock(f)
        else if (st.isFile()) {
          chownSync(f, 0, 0)
          chmodSync(f, 0o444)
        }
      }
    }
    const harness = join(this.repoDir, '.harness')
    if (existsSync(harness)) lock(harness)
    for (const d of [this.env.workDir, this.env.spoolDir]) {
      mkdirSync(d, { recursive: true })
      chmodSync(d, 0o755)
    }
    gitRunsAs(this.agent)
  }

  /** true on manual.done; false at the deadline. A 410/401 from the tick terminates (Stopped). */
  private async awaitHuman(deadlineAt: number): Promise<boolean> {
    const every = this.env.tickMs ?? RUNNER_CONFIG.heartbeatSec * 1000
    for (;;) {
      if (this.terminating) throw new Stopped()
      const p = await this.env.backend.ping()
      if ((p.body as { manual?: string } | undefined)?.manual === 'done') return true
      this.progress() // a human at work is progress (K-089), not a stall
      if (this.env.timing.now() >= deadlineAt) return false
      await this.env.timing.sleep(Math.min(every, Math.max(1, deadlineAt - this.env.timing.now())))
    }
  }

  private async postStarted(): Promise<boolean> {
    for (let i = 0; i < RUNNER_CONFIG.upload.maxTries; i++) {
      const r = await this.env.backend.started({
        podName: this.env.podName,
        startedAt: new Date(this.env.timing.now()).toISOString(),
      })
      if (r.status >= 200 && r.status < 300) return true
      if (r.status >= 400 && r.status < 500) {
        this.stopStatus = r.status
        this.log('started refused', { status: r.status })
        return false
      }
      await this.env.timing.sleep(
        Math.min(RUNNER_CONFIG.upload.maxBackoffSec, RUNNER_CONFIG.upload.minBackoffSec * 2 ** i) *
          1000,
      )
    }
    this.stopStatus = 0
    return false
  }

  private async preflight(
    trees: ResultJson['treeHashes'],
    peerHeads: { url: string; head: string }[],
  ) {
    const r = await this.env.backend.verdictKeys(
      { schemaVersion: RESULT_VERSION, treeHashes: trees, peerHeads, fresh: false },
      RUNNER_CONFIG.verdictKeyTimeoutSec * 1000,
    )
    return r.status === 200 && r.body ? r.body : null // no answer: everything runs
  }

  // Everything under .harness is Agent-writable: read with the Agent uid's rights (a symlink to
  // /harness/token must never come back as the token).
  private async readJson<T>(name: string): Promise<T | null> {
    try {
      return JSON.parse(
        (await readAs(join(this.repoDir, '.harness', name), this.agent)).toString('utf8'),
      ) as T
    } catch {
      return null
    }
  }

  private async readJournal(): Promise<JournalEntry[]> {
    const j = await this.readJson<unknown>('journal.json')
    return Array.isArray(j)
      ? (j.filter(
          (e) => e && typeof e === 'object' && typeof (e as JournalEntry).kind === 'string',
        ) as JournalEntry[])
      : []
  }

  /** K-109: an unreadable or oversized (> 1 MiB) inner review record is dropped; the result is delivered. */
  private async reviewRecord(): Promise<'ok' | 'dropped' | undefined> {
    if (this.spec.innerLoop === 'none') return undefined
    try {
      const body = await readAs(join(this.repoDir, '.harness', 'review-record.json'), this.agent)
      if (body.length > RUNNER_CONFIG.reviewRecordMaxBytes) return 'dropped'
      JSON.parse(body.toString('utf8'))
      return 'ok'
    } catch {
      return 'dropped'
    }
  }

  private async deliverableFiles(): Promise<{ path: string; body: Buffer }[]> {
    const root = join(this.repoDir, '.harness', 'out')
    const files: { path: string; body: Buffer }[] = []
    for (const p of (await filesAs(root, this.agent)).sort()) {
      if (isCredential(p)) continue
      try {
        files.push({ path: relative(root, p), body: await readAs(p, this.agent) })
      } catch {
        // not readable by the Agent uid: not the Agent's deliverable
      }
    }
    return files
  }

  // ------------------------------------------------------------------ uploading (K-092, K-057, D-10)
  private async upload(
    out: Partial<ResultJson>,
    failure: Failed | null,
    checks: { records: CommandRecord[]; outputs: CheckOutput[] },
  ): Promise<RunEnd> {
    try {
      this.setPhase('uploading')
    } catch {
      return { kind: 'terminated' }
    }
    const u0 = this.env.timing.now()
    let bundle = { head: '', commits: 0, digest: '' }
    const hasRepo = this.baseHead !== undefined && existsSync(join(this.repoDir, '.git'))
    if (hasRepo) {
      const file = join(this.gitOut, 'unit.bundle')
      try {
        const b = await writeBundle(this.repoDir, this.spec.repo.ref, this.baseHead as string, file)
        bundle = { head: b.head, commits: b.commits, digest: b.digest }
        this.spool.enqueue('bundle', 'unit.bundle', b.bytes)
      } catch (e) {
        this.log('bundle failed', { error: String(e) })
      }
    }
    const transcript = join(this.scratch, 'transcript.jsonl')
    if (existsSync(transcript))
      this.spool.enqueue('transcript', 'transcript.jsonl', readFileSync(transcript))
    const deliverables = hasRepo ? await this.deliverableFiles() : []
    for (const d of deliverables) this.spool.enqueue('deliverable', d.path, d.body)
    for (const o of checks.outputs) this.spool.enqueue('log-tail', o.name, readFileSync(o.file))
    if (!(await this.drainOrLinger())) return { kind: 'terminated' }

    const refOf = (cls: string, name: string) => this.spool.ref(cls, name)?.id ?? ''
    const result: ResultJson = {
      schemaVersion: RESULT_VERSION,
      attemptId: this.spec.attemptId,
      bundleDigest: bundle.digest,
      outcome: failure ? failure.outcome : (out.outcome ?? 'completed'),
      ...(failure ? { failureReason: failure.reason } : {}),
      ...(out.budgetStop ? { budgetStop: out.budgetStop } : {}),
      ...(failure
        ? { evidence: { kind: failure.reason, detail: failure.detail.slice(0, 2000) } }
        : out.evidence
          ? { evidence: out.evidence }
          : {}),
      unitBranch: {
        ref: this.spec.repo.ref,
        head: bundle.head,
        commits: bundle.commits,
        bundleRef: refOf('bundle', 'unit.bundle'),
      },
      ...(this.spec.change ? { change: this.spec.change } : {}),
      treeHashes: out.treeHashes ?? { whole: '', codeNoCi: '' },
      deliverables: deliverables.map((d) => ({ path: d.path, sha256: sha256Hex(d.body) })),
      journal: out.journal ?? [],
      ...(out.rejections ? { rejections: out.rejections } : {}),
      checkRuns: checks.records.map((r) => ({
        ...r,
        outputs: r.outputs.map((o) => ({ ...o, artifactRef: refOf('log-tail', o.artifactRef) })),
      })),
      ...(out.escalate ? { escalate: out.escalate } : {}),
      ...(out.integration ? { integration: out.integration } : {}),
      usage: out.usage ?? { sessionReported: { ...ZERO_USAGE }, metered: { ...ZERO_USAGE } },
      innerLoop: out.innerLoop ?? { revisions: 0, handedToGates: false },
      timings: { ...this.timings, uploadMs: this.env.timing.now() - u0 },
      oob: [...this.markers],
    }
    // W10: the runner validates against the bundle schema before writing; an invalid file is never written.
    const valid = resultJsonSchema.safeParse(result)
    if (!valid.success)
      throw new Error(`result.json does not match its schema: ${valid.error.message}`)
    if (this.terminating) return { kind: 'terminated' }
    const body = JSON.stringify(result)
    this.spool.enqueue('result', 'result.json', body) // last seq: every earlier item is acknowledged
    if (!(await this.drainOrLinger())) return { kind: 'terminated' }
    const ref = this.spool.ref('result', 'result.json')
    if (!ref) throw new Error('result.json was refused by the store')
    const sha256 = sha256Hex(body)
    for (let i = 0; ; i++) {
      const r = await this.env.backend.result({
        schemaVersion: RESULT_VERSION,
        artifactRef: ref.id,
        sha256,
      })
      if ((r.status >= 200 && r.status < 300) || (r.status >= 400 && r.status < 500)) {
        this.log('result posted', { status: r.status })
        break
      }
      if (i >= RUNNER_CONFIG.upload.maxTries) {
        if (!(await this.linger())) return { kind: 'terminated' }
        i = 0
      }
      await this.env.timing.sleep(RUNNER_CONFIG.upload.minBackoffSec * 1000)
    }
    this.phase = 'done'
    if (this.tick) clearInterval(this.tick)
    return { kind: 'done', result }
  }

  /** Drains the spool; on exhaustion marks upload-exhausted and lingers until the backend is back. */
  private async drainOrLinger(): Promise<boolean> {
    for (;;) {
      if (this.terminating) return false
      const d = await this.spool.drain()
      if (d.kind === 'drained') return true
      this.markers.add('upload-exhausted')
      this.log('upload exhausted', { evidence: d.evidence })
      if (!(await this.linger())) return false
    }
  }

  private async linger(): Promise<boolean> {
    this.phase = 'lingering'
    for (;;) {
      await this.env.timing.sleep(RUNNER_CONFIG.lingerProbeSec * 1000)
      if (this.terminating) return false
      const p = await this.env.backend.ping()
      if (p.status >= 200 && p.status < 300) {
        this.phase = 'uploading'
        return true
      }
      if (p.status === 410 || p.status === 401) {
        this.stopStatus = p.status
        return false
      }
    }
  }
}
