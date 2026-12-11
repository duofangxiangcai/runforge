import { Logger } from '@nestjs/common'
import type { Readable } from 'node:stream'
import { makeFactBag, type CallerViews, type PluginHost } from '../ph/plugin-host'
import {
  makeFinding,
  type ArtifactTypeName,
  type CheckManifest,
  type Evidence,
  type FactBag,
  type FactTypeName,
  type FactValue,
  type Finding,
  type FindingRef,
  type JsonValue,
  type PluginId,
  type ReasonRef,
  type RuntimeProfileFact,
  type SourceRequest,
} from '../ph/sdk'
import type { JdgStore, VerdictRow } from './jdg.store'
import {
  NOT_RUN_REASONS,
  type ChainRequest,
  type ChainResult,
  type ChargeRequest,
  type CommandRecord,
  type GateDecl,
  type JdgModelGateway,
  type NotRunReason,
  type RedOut,
  type RuleExpr,
  type RuntimeProfileView,
  type SourceBinding,
  type StoredVerdict,
  type ValidationIssue,
  type VerdictKeyInput,
} from './jdg.types'
import { panelRound, type PanelConfig } from './panel/panel-round'
import {
  gateKey,
  panelFingerprint,
  runScope,
  treeHashFor,
  verdictKey,
  type KeyContext,
} from './verdict-key'

// JDG §9.1–§9.3: the gate chain. Returns a typed ChainResult; never writes Run state, never counts a
// Counter (charges go back to VEX), never runs a Composer or Locator.

export interface JdgDeps {
  store: JdgStore
  host: PluginHost
  gateway: JdgModelGateway | null
  raise: (subject: string, cause: string, evidence: Record<string, unknown>) => Promise<unknown>
  // STO get(id): command outputs for core.command-run@1.
  readArtifact?: (id: string) => Promise<{ kind: 'content'; stream: Readable } | { kind: string }>
  panel: PanelConfig
}

export const COMMAND_RUN_FACT = 'core.command-run@1' as FactTypeName
export const RUNTIME_PROFILE_FACT = 'core.runtime-profile@1' as FactTypeName
export const BASELINE_FACT = 'core.baseline@1' as FactTypeName
export const FLAKE_FACT = 'core.flake@1' as FactTypeName
const OUTPUT_MAX = 1024 * 1024
const OUTPUTS_TOTAL_MAX = 4 * 1024 * 1024

type Eval =
  | { kind: 'verdict'; v: StoredVerdict; escalate?: { why: string } }
  | { kind: 'failure'; reason: ReasonRef; evidence: Evidence }
  | {
      kind: 'inputFailed'
      fact: string
      reason: ReasonRef
      persistence: 'transient' | 'permanent'
      evidence: Evidence
    }

const ref = (element: `core/${string}`, name: string): ReasonRef => ({ element, name })

function extend(bag: FactBag, add: FactValue[]): FactBag {
  if (add.length === 0) return bag
  const values = new Map<FactTypeName, FactValue>()
  for (const t of bag.types()) values.set(t, bag.get(t))
  for (const v of add) values.set(v.type, v)
  return makeFactBag(values.values())
}

function profileOf(facts: FactBag): RuntimeProfileView | null {
  if (!facts.types().includes(RUNTIME_PROFILE_FACT)) return null
  const f = facts.get<JsonValue>(RUNTIME_PROFILE_FACT)
  return f.state === 'content' ? (f.value as unknown as RuntimeProfileFact) : null
}

const isBlocking = (f: Finding): boolean => f.kind !== 'question' && f.severity !== 'minor'

export class GateRunner {
  private readonly logger = new Logger('JDG')

  constructor(private readonly d: JdgDeps) {}

  verdictKey(i: VerdictKeyInput): string | null {
    return verdictKey(i)
  }

  // ---------------------------------------------------------------- §9.1
  async runChain(req: ChainRequest): Promise<ChainResult> {
    const { store } = this.d
    const gates = req.phase.gates
    const verdicts: StoredVerdict[] = []
    if (gates.length === 0) {
      // K-143: an empty chain is red.
      const f = makeFinding({
        severity: 'major',
        source: `${req.station}/${req.phase.name}`,
        category: 'empty-chain',
        fault: 'environment',
        reproduction: {
          kind: 'steps',
          steps: ['The phase declares no gates.', 'Declare at least one gate.'],
        },
        title: 'empty-chain',
        detail: 'The gate chain is empty; an empty chain never passes (K-143).',
      })
      return {
        kind: 'red',
        verdicts,
        reds: [{ gateId: '-', finding: f, unit: req.unit }],
        advisory: [],
        facts: [],
        charges: [],
      }
    }
    if (req.run.id && req.overrides.length > 0)
      await store.upsertOverrides(req.run.id, req.entryKey, req.overrides)
    const ov = req.run.id ? await store.overrides(req.run.id, req.entryKey) : []
    // The override that covers a Finding: same ref and, where recorded, same severity (JDG.md §12 "越过放行持久化":
    // the same ref reworded or on another line stays overridden). contentHash is kept with the override for audit
    // only; a wording change never revives an overridden red.
    const coveredBy = (f: Finding): string | null =>
      ov.find((o) => o.findingRef === f.ref && (o.severity === null || o.severity === f.severity))
        ?.actionRecordId ?? null

    const reds: RedOut[] = []
    const advisory: Finding[] = []
    const newFacts: FactValue[] = []
    const charges: ChargeRequest[] = []
    let facts = req.facts

    for (const gate of gates) {
      if (req.signal.aborted) return { kind: 'deferred', retryAfterS: this.d.panel.deferS }
      if (gate.when) {
        const w = this.evalWhen(gate.when, facts)
        if (typeof w === 'object') {
          if ('error' in w)
            return {
              kind: 'failure',
              verdicts,
              gateId: gate.id,
              reason: w.error,
              evidence: w.detail,
            }
          return {
            kind: 'inputFailed',
            gateId: gate.id,
            fact: w.failed,
            reason: w.reason,
            persistence: 'permanent',
            evidence: { message: `when rule input ${w.failed} failed` },
          }
        }
        if (!w) {
          await store.audit(req.attemptId, req.run.id, gate.id, 'skippedByWhen')
          continue
        }
      }

      let v: StoredVerdict
      if (gate.kind === 'human') {
        const decided =
          req.humanDecisions.find((h) => h.gateId === gate.id && h.outcome === 'accepted')
            ?.actionRecordId ?? (await store.humanVerdict(req.retryChainId, gate.id))
        if (!decided) {
          return {
            kind: 'awaitHuman',
            verdicts,
            gateId: gate.id,
            policy: gate.human?.policy ?? 'default',
            detached: gate.human?.detached ?? false,
          }
        }
        v = this.verdict(gate, null, null, 'passed', [], [], false)
        v.human = { actionRecordId: decided }
        if (!req.humanDecisions.some((h) => h.gateId === gate.id)) v.reused = true
        else
          await store.putUnkeyed({
            ...v,
            runId: req.run.id,
            chainId: req.retryChainId,
            attemptId: req.attemptId,
          })
        await store.audit(req.attemptId, req.run.id, gate.id, v.reused ? 'reused' : 'ran', {
          human: decided,
        })
      } else if (gate.kind === 'panel') {
        const fp = panelFingerprint(gate)
        const key = req.fresh ? null : gateKey(gate, fp, null, this.keyCtx(req))
        const row = key ? await store.getVerdict(key) : null
        if (row) {
          v = this.fromRow(row, gate, true) // Q-002: same tree, same lanes and criteria: no new round
        } else {
          const p = await panelRound(gate, req, facts, {
            store,
            gateway: this.d.gateway,
            raise: this.d.raise,
            evalWhen: (w, f) => {
              const r = this.evalWhen(w, f)
              return typeof r === 'object' ? { failed: 'failed' in r ? r.failed : r.error.name } : r
            },
            config: this.d.panel,
            logger: this.logger,
          })
          if (p.kind === 'pending') return { kind: 'pending', charges: p.charges }
          if (p.kind === 'deferred') return p
          if (p.kind === 'failure') {
            return {
              kind: 'failure',
              verdicts,
              gateId: gate.id,
              reason: p.reason,
              evidence: { message: p.message },
            }
          }
          if (p.kind === 'inputFailed') {
            return {
              kind: 'inputFailed',
              gateId: gate.id,
              fact: p.fact,
              reason: ref('core/check', 'input-absent'),
              persistence: 'permanent',
              evidence: { message: p.message },
            }
          }
          if (p.kind === 'escalate') {
            if (p.why === 'lane-no-verdict-at-limit') {
              await store.audit(req.attemptId, req.run.id, gate.id, 'onAbsentApplied', {
                notRun: 'no-verdict',
              })
            }
            return { kind: 'escalate', verdicts, gateId: gate.id, why: p.why, findings: p.findings }
          }
          charges.push(...p.charges)
          v = this.verdict(gate, fp, key, p.passed ? 'passed' : 'red', p.findings, [], false)
          await this.persist(v, gate, req, null, 'change')
        }
      } else if (gate.kind === 'check') {
        const e = await this.runCheck(gate, req, facts)
        if (e.kind === 'failure')
          return {
            kind: 'failure',
            verdicts,
            gateId: gate.id,
            reason: e.reason,
            evidence: e.evidence,
          }
        if (e.kind === 'inputFailed') {
          return {
            kind: 'inputFailed',
            gateId: gate.id,
            fact: e.fact,
            reason: e.reason,
            persistence: e.persistence,
            evidence: e.evidence,
          }
        }
        v = e.v
        if (e.escalate) {
          verdicts.push(v)
          return {
            kind: 'escalate',
            verdicts,
            gateId: gate.id,
            why: 'check-escalate',
            findings: v.findings,
          } // K-147
        }
      } else {
        throw new Error(`JDG: unknown gate kind ${(gate as { kind: string }).kind}`)
      }
      verdicts.push(v)

      if (v.outcome === 'notRun') {
        const reason = v.notRun ?? 'no-verdict'
        const mode = gate.onAbsent.byReason?.[reason] ?? gate.onAbsent.default // X-017
        await store.audit(req.attemptId, req.run.id, gate.id, 'onAbsentApplied', {
          notRun: reason,
          mode,
        })
        if (mode === 'notRun') continue // recorded, never passed
        if (mode === 'hold' && gate.onAbsent.hold) {
          return {
            kind: 'hold',
            verdicts,
            gateId: gate.id,
            awaits: gate.onAbsent.hold.awaits,
            deadline: gate.onAbsent.hold,
          }
        }
        return {
          kind: 'absent',
          verdicts,
          gateId: gate.id,
          notRun: reason,
          reason: ref('core/check', reason),
          evidence: { message: `gate ${gate.id} did not run: ${reason}` },
        }
      }
      if (v.outcome === 'red') {
        const overridden = v.findings.filter((f) => coveredBy(f) !== null)
        if (overridden.length > 0) {
          v.overridden = overridden.map((f) => ({
            findingRef: f.ref,
            actionRecordId: coveredBy(f)!,
          }))
          v.findings = v.findings.filter((f) => coveredBy(f) === null)
          await store.audit(req.attemptId, req.run.id, gate.id, 'overridden', {
            refs: overridden.map((f) => f.ref),
          })
        }
        const gating = v.findings.filter(isBlocking)
        if (gating.length > 0) {
          if (v.force === 'advisory')
            advisory.push(...v.findings) // K-154, K-155
          else {
            reds.push(...gating.map((f) => ({ gateId: gate.id, finding: f, unit: req.unit })))
            if (req.phase.mode === 'stopAtFirstRed') break // K-149
          }
        }
      }
      if (v.facts.length > 0) {
        newFacts.push(...v.facts)
        facts = extend(facts, v.facts) // facts to later gates and Panels (K-150)
      }
    }
    if (reds.length === 0) return { kind: 'green', verdicts, advisory, facts: newFacts, charges }
    return { kind: 'red', verdicts, reds, advisory, facts: newFacts, charges }
  }

  // ---------------------------------------------------------------- §9.3
  private async runCheck(gate: GateDecl, req: ChainRequest, facts: FactBag): Promise<Eval> {
    const { host, store } = this.d
    const c = gate.check!
    const entry = host.entry(c.plugin)
    if (!entry || entry.slot !== 'Check') {
      return {
        kind: 'failure',
        reason: ref('core/plugin-host', 'plugin-missing'),
        evidence: { message: `${c.plugin} is not a catalogued Check` },
      }
    }
    const manifest = entry.plugin.manifest as CheckManifest
    const fp = entry.fingerprint
    const argv = this.argvFor(gate, manifest, profileOf(facts))
    const ctx = this.keyCtx(req)
    const key = gateKey(gate, fp, argv, ctx)
    if (key && !req.fresh) {
      const row = await store.getVerdict(key)
      if (row) return { kind: 'verdict', v: this.fromRow(row, gate, true) } // Q-002, Q-022
    }
    let f = facts
    for (const b of c.facts) {
      const fv = await host.invokeSource(b.plugin, this.sourceRequest(req, b), this.views(req))
      if (fv.state === 'failed') {
        return {
          kind: 'inputFailed',
          fact: fv.type,
          reason: fv.reason,
          persistence: fv.persistence,
          evidence: fv.detail,
        }
      }
      f = extend(f, [fv])
    }
    let rec: CommandRecord | undefined
    if (c.runsIn === 'workspace') {
      rec = req.workspaceRecords.find((r) => r.gateId === gate.id && r.side === 'change')
      if (!rec) {
        return this.finishEarly(
          { kind: 'notRun', reason: 'no-verdict', detail: { message: 'no command record' } },
          gate,
          req,
          fp,
          key,
        ) // C6
      }
      if (rec.skipped === 'reused') return this.finishEarly({ kind: 'reused' }, gate, req, fp, key)
      const bad = this.recordProblem(rec, req)
      if (bad) return bad
      f = extend(f, [await this.commandRunFact(rec)])
    }
    const out = this.evaluate(gate, req, f, treeHashFor(gate.treeScope, req.tree))
    if (out.kind !== 'ok') return this.finishEarly(out, gate, req, fp, key)
    let { passed, findings, facts: outFacts } = out.res
    let flipped: FindingRef[] = []
    if (!passed && c.baseline && c.runsIn === 'workspace') {
      const base = await this.baselineVerdict(gate, req, f, fp, argv)
      if (!base || base.outcome === 'notRun') {
        // fix-5 NEW-20: never guess green, never a config Hold; the red stands unflipped.
        outFacts = [
          ...outFacts,
          {
            state: 'content',
            type: BASELINE_FACT,
            value: { gateId: gate.id, baseline: 'unavailable', why: base?.notRun ?? 'missing' },
          },
        ]
      } else {
        const onBase = new Set(base.findings.map((x) => x.ref))
        const regressions = findings.filter((x) => !onBase.has(x.ref)) // K-141; a regression on a red target stays (K-140)
        flipped = findings.filter((x) => onBase.has(x.ref)).map((x) => x.ref)
        findings = regressions
        passed = !regressions.some(isBlocking)
        if (flipped.length > 0)
          await store.audit(req.attemptId, req.run.id, gate.id, 'flipped', { refs: flipped })
      }
    }
    if (manifest.incremental && out.res.evidenceByBlob && req.run.id) {
      const scope = runScope(req.run, req.peerHeads)!
      await store.putBlobEvidence(scope, req.run.id, gate.id, fp, out.res.evidenceByBlob)
    }
    if (rec?.rerun && passed) {
      outFacts = [
        ...outFacts,
        {
          state: 'content',
          type: FLAKE_FACT,
          value: { gateId: gate.id, firstExitCode: rec.rerun.firstExitCode },
        },
      ]
    }
    const v = this.verdict(gate, fp, key, passed ? 'passed' : 'red', findings, outFacts, false)
    v.flipped = flipped
    await this.persist(v, gate, req, c.plugin, 'change', argv)
    return { kind: 'verdict', v, ...(out.res.escalate ? { escalate: out.res.escalate } : {}) }
  }

  // The problems of a command record that end the gate before the Check is asked.
  private recordProblem(rec: CommandRecord, req: ChainRequest): Eval | null {
    if (rec.oom) {
      return {
        kind: 'failure',
        reason: ref(
          'core/workspace',
          rec.oomResizable === false ? 'oom-at-ceiling' : 'oom-resizable',
        ),
        evidence: { message: `gate command ${rec.profileKey} was OOM-killed` },
      } // K-162
    }
    if (rec.evicted) {
      return {
        kind: 'failure',
        reason: ref('core/workspace', 'evicted'),
        evidence: { message: `gate command ${rec.profileKey} was evicted` },
      }
    }
    if (rec.configRef !== req.targetRef) {
      // D-13.4: the config must come from the target ref, never from the worktree the Agent wrote.
      return {
        kind: 'failure',
        reason: ref('core/check', 'command-missing'),
        evidence: { message: `config read from ${rec.configRef}, target ref is ${req.targetRef}` },
      }
    }
    return null
  }

  private evaluate(
    gate: GateDecl,
    req: ChainRequest,
    facts: FactBag,
    treeHash: string,
  ):
    | {
        kind: 'ok'
        res: {
          passed: boolean
          findings: Finding[]
          facts: FactValue[]
          escalate?: { why: string }
          evidenceByBlob?: Record<string, JsonValue>
        }
      }
    | { kind: 'notRun'; reason: NotRunReason; detail: Evidence }
    | { kind: 'failure'; reason: ReasonRef; detail: Evidence } {
    const c = gate.check!
    const out = this.d.host.invokeCheck(c.plugin, {
      meta: this.meta(req),
      artifacts: req.deliverable.artifacts.map((a) => ({
        type: a.type as ArtifactTypeName,
        version: a.version,
        hash: a.hash,
        body: a.body ?? null,
      })),
      facts,
      tree: { hash: treeHash, scope: gate.treeScope },
    })
    if (out.kind === 'failed') {
      return { kind: 'failure', reason: out.reasonRef, detail: out.detail } // PH always names the catalogue row
    }
    if (out.kind === 'notRun') return { kind: 'notRun', reason: out.reason, detail: out.detail }
    // K-213: a gating red needs a reproduction (PH enforces makeFinding; a breach is the Check's).
    if (!out.passed && out.findings.some((x) => isBlocking(x) && !x.reproduction)) {
      return {
        kind: 'notRun',
        reason: 'unparsable',
        detail: { message: 'gating Finding without reproduction' },
      }
    }
    return { kind: 'ok', res: out }
  }

  private async finishEarly(
    out: Exclude<ReturnType<GateRunner['evaluate']>, { kind: 'ok' }> | { kind: 'reused' },
    gate: GateDecl,
    req: ChainRequest,
    fp: string,
    key: string | null,
  ): Promise<Eval> {
    if (out.kind === 'failure') return { kind: 'failure', reason: out.reason, evidence: out.detail }
    if (out.kind === 'reused') {
      // Preflight hit: the runner skipped the command; a miss here (row deleted since) is no-verdict.
      const row = key ? await this.d.store.getVerdict(key) : null
      if (row) return { kind: 'verdict', v: this.fromRow(row, gate, true) }
      out = {
        kind: 'notRun',
        reason: 'no-verdict',
        detail: { message: 'command skipped as reused, no stored Verdict' },
      }
    }
    const v = this.verdict(gate, fp, key, 'notRun', [], [], false)
    v.notRun = out.reason
    await this.persist(v, gate, req, gate.check!.plugin, 'change')
    return { kind: 'verdict', v }
  }

  // The same Check on the baseline tree (the target ref); cached under its own key (G-03).
  private async baselineVerdict(
    gate: GateDecl,
    req: ChainRequest,
    facts: FactBag,
    fp: string,
    argv: string[] | null,
  ): Promise<StoredVerdict | null> {
    if (!req.tree.baseline) return null
    const ctx = { ...this.keyCtx(req), tree: req.tree.baseline }
    const key = gateKey(gate, fp, argv, ctx)
    const row = key && !req.fresh ? await this.d.store.getVerdict(key) : null
    if (row) return this.fromRow(row, gate, true)
    const rec = req.workspaceRecords.find((r) => r.gateId === gate.id && r.side === 'baseline')
    if (!rec || rec.skipped === 'reused') return null
    let v: StoredVerdict
    if (rec.oom || rec.evicted || rec.configRef !== req.targetRef) {
      v = { ...this.verdict(gate, fp, key, 'notRun', [], [], false), notRun: 'undecided' }
    } else {
      const out = this.d.host.invokeCheck(gate.check!.plugin, {
        meta: this.meta(req),
        artifacts: [],
        facts: extend(facts, [await this.commandRunFact(rec)]),
        tree: { hash: treeHashFor(gate.treeScope, req.tree.baseline), scope: gate.treeScope },
      })
      v =
        out.kind === 'verdict'
          ? this.verdict(gate, fp, key, out.passed ? 'passed' : 'red', out.findings, [], false)
          : {
              ...this.verdict(gate, fp, key, 'notRun', [], [], false),
              notRun: out.kind === 'notRun' ? out.reason : 'undecided',
            }
    }
    await this.persist(v, gate, req, gate.check!.plugin, 'baseline', argv, req.tree.baseline)
    return v
  }

  // core.command-run@1 (PH §2.10); outputs inlined from STO so the pure Check can read them.
  async commandRunFact(rec: CommandRecord): Promise<FactValue> {
    let total = 0
    const outputs: JsonValue[] = []
    for (const o of rec.outputs) {
      let content: string | undefined
      if (this.d.readArtifact && total < OUTPUTS_TOTAL_MAX) {
        const got = await this.d.readArtifact(o.artifactRef)
        if (got.kind === 'content') {
          content = await readCapped(
            (got as { stream: Readable }).stream,
            Math.min(OUTPUT_MAX, OUTPUTS_TOTAL_MAX - total),
          )
          total += Buffer.byteLength(content)
        }
      }
      outputs.push({
        path: o.path,
        artifactRef: o.artifactRef,
        bytes: o.bytes,
        ...(content !== undefined ? { content } : {}),
      })
    }
    return {
      state: 'content',
      type: COMMAND_RUN_FACT,
      value: {
        profileKey: rec.profileKey,
        exitCode: rec.exitCode,
        durationMs: rec.durationMs ?? 0,
        outputs,
        oom: rec.oom,
        evicted: rec.evicted,
        ref: rec.configRef,
        ...(rec.rerun ? { rerun: { firstExitCode: rec.rerun.firstExitCode } } : {}),
      },
    }
  }

  // ---------------------------------------------------------------- helpers

  private evalWhen(
    w: RuleExpr,
    facts: FactBag,
  ): boolean | { failed: string; reason: ReasonRef } | { error: ReasonRef; detail: Evidence } {
    if ('all' in w) {
      for (const x of w.all) {
        const r = this.evalWhen(x, facts)
        if (r !== true) return r
      }
      return true
    }
    if ('any' in w) {
      for (const x of w.any) {
        const r = this.evalWhen(x, facts)
        if (r !== false) return r
      }
      return false
    }
    if ('not' in w) {
      const r = this.evalWhen(w.not, facts)
      return typeof r === 'boolean' ? !r : r
    }
    const r = this.d.host.evalRule(w.rule, facts, w.params)
    if (r.kind === 'value') return r.value
    if (r.kind === 'failed') return { failed: r.fact, reason: r.reason }
    return { error: r.reason, detail: r.detail }
  }

  private argvFor(
    gate: GateDecl,
    m: CheckManifest,
    profile: RuntimeProfileView | null,
  ): string[] | null {
    if (gate.check?.runsIn !== 'workspace') return null
    const k = gate.check.command ?? m.command?.profileKey
    return (k && profile?.commands[k]) || null
  }

  private keyCtx(req: ChainRequest): KeyContext {
    return { run: req.run, tree: req.tree, peerHeads: req.peerHeads, image: req.image }
  }

  private meta(req: ChainRequest) {
    return {
      runId: req.run.id,
      entryKey: req.entryKey,
      attemptId: req.attemptId,
      correlationId: req.correlationId ?? req.attemptId,
      now: new Date().toISOString(),
    }
  }

  private views(req: ChainRequest): CallerViews {
    return req.views ?? {}
  }

  private sourceRequest(req: ChainRequest, b: SourceBinding): SourceRequest {
    const ctx = req.source
    return {
      meta: this.meta(req),
      run: {
        id: req.run.id ?? '',
        ticket: ctx?.ticket ?? { system: '', key: '' },
        repo: ctx?.repo ?? '',
        planId: req.run.planId,
      },
      visit: { entryKey: req.entryKey, station: req.station, n: 0, reentry: false },
      unit: req.unit,
      ref: { kind: b.ref, sha: b.ref === 'mergeBase' ? req.targetRef : null },
      params: b.params,
      deadline: req.deadline,
      signal: req.signal,
    }
  }

  private force(gate: GateDecl): 'gating' | 'advisory' {
    if (gate.kind !== 'check' || !gate.check) return gate.force
    const m = this.d.host.entry(gate.check.plugin)?.plugin.manifest as CheckManifest | undefined
    return m?.evidence === 'opinion' ? 'advisory' : gate.force // K-155
  }

  private verdict(
    gate: GateDecl,
    fp: string | null,
    key: string | null,
    outcome: StoredVerdict['outcome'],
    findings: Finding[],
    facts: FactValue[],
    reused: boolean,
  ): StoredVerdict {
    return {
      gateId: gate.id,
      pluginFingerprint: fp,
      verdictKey: key,
      outcome,
      findings,
      facts,
      force: this.force(gate),
      reused,
      flipped: [],
    }
  }

  private fromRow(row: VerdictRow, gate: GateDecl, reused: boolean): StoredVerdict {
    return {
      gateId: gate.id,
      pluginFingerprint: row.pluginFingerprint,
      verdictKey: row.key,
      outcome: row.outcome,
      ...(row.notRun ? { notRun: row.notRun } : {}),
      findings: row.findings,
      facts: row.facts,
      force: this.force(gate),
      reused,
      flipped: row.flipped,
    }
  }

  private async persist(
    v: StoredVerdict,
    gate: GateDecl,
    req: ChainRequest,
    pluginId: PluginId | null,
    side: 'change' | 'baseline',
    argv: string[] | null = null,
    tree: { whole: string; codeNoCi: string } = req.tree,
  ): Promise<void> {
    const { store } = this.d
    // A notRun is never keyed: the next Attempt on the same tree must run the gate again.
    if (v.verdictKey && req.run.id && gate.treeScope !== 'none' && v.outcome !== 'notRun') {
      const stored = await store.putVerdict(
        {
          key: v.verdictKey,
          runId: req.run.id,
          planId: req.run.planId,
          gateId: gate.id,
          pluginId,
          pluginFingerprint: v.pluginFingerprint,
          commandProfile: argv ? (gate.check?.command ?? null) : null,
          image: req.image,
          treeHash: treeHashFor(gate.treeScope, tree),
          treeScope: gate.treeScope,
          side,
          peerHeads: req.peerHeads,
          outcome: v.outcome,
          notRun: v.notRun ?? null,
          findings: v.findings,
          facts: v.facts,
          flipped: v.flipped,
          producedBy: req.attemptId,
        },
        req.fresh,
      )
      // The first insert wins (JDG §5): a concurrent equal key answers with the stored Verdict.
      v.outcome = stored.outcome
      v.findings = stored.findings
      v.facts = stored.facts
      v.flipped = stored.flipped
    } else {
      await store.putUnkeyed({
        ...v,
        runId: req.run.id,
        chainId: req.retryChainId,
        attemptId: req.attemptId,
      })
    }
    await store.audit(req.attemptId, req.run.id, gate.id, 'ran', {
      side,
      outcome: v.outcome,
      ...(v.notRun ? { notRun: v.notRun } : {}),
      ...(v.verdictKey ? { verdictKey: v.verdictKey } : {}),
      ...(v.force !== gate.force ? { forcedAdvisory: true } : {}),
    })
  }

  // ---------------------------------------------------------------- validate / disclose / preflight

  validateChain(
    phase: { gates: GateDecl[]; mode: string },
    profile: RuntimeProfileView | null,
  ): ValidationIssue[] {
    const out: ValidationIssue[] = []
    if (phase.gates.length === 0)
      out.push({ gateId: '-', code: 'empty-chain', message: 'the phase declares no gates (K-143)' })
    for (const g of phase.gates) {
      if (phase.mode === 'collectAll' && g.kind !== 'check') {
        out.push({
          gateId: g.id,
          code: 'collectall-non-check',
          message: 'collectAll allows check gates only (K-149)',
        })
      }
      const modes = [g.onAbsent.default, ...Object.values(g.onAbsent.byReason ?? {})]
      if (modes.includes('hold') && !g.onAbsent.hold?.awaits) {
        out.push({
          gateId: g.id,
          code: 'onabsent-hold-without-awaits',
          message: 'onAbsent hold needs an awaited fact (I-1)',
        })
      }
      for (const r of Object.keys(g.onAbsent.byReason ?? {})) {
        if (!(NOT_RUN_REASONS as string[]).includes(r)) {
          out.push({
            gateId: g.id,
            code: 'onabsent-hold-without-awaits',
            message: `unknown notRun reason ${r}`,
          })
        }
      }
      if (g.kind !== 'check' || !g.check) continue
      const m = this.d.host.entry(g.check.plugin)?.plugin.manifest as CheckManifest | undefined
      if (!m || m.slot !== 'Check') {
        out.push({
          gateId: g.id,
          code: 'command-missing',
          message: `${g.check.plugin} is not a catalogued Check`,
        })
        continue
      }
      if (!m.runsIn.includes(g.check.runsIn)) {
        out.push({
          gateId: g.id,
          code: 'runs-in-mismatch',
          message: `${g.check.plugin} cannot run in ${g.check.runsIn}`,
        })
      }
      if (g.check.runsIn === 'workspace') {
        const k = g.check.command ?? m.command?.profileKey
        if (!k || !profile?.commands[k]?.length) {
          out.push({
            gateId: g.id,
            code: 'command-missing',
            message: `runtime profile ${profile?.profileKey ?? '?'} has no command ${k ?? '?'}`,
          })
        }
      }
      if (m.evidence === 'opinion' && g.force === 'gating') {
        out.push({
          gateId: g.id,
          code: 'opinion-gating',
          message: 'an opinion-only gate is forced advisory (K-155)',
        })
      }
    }
    return out
  }

  // K-179: criteria verbatim into the executor's instructions.
  disclosures(phase: { gates: GateDecl[] }): Array<{ gateId: string; text: string }> {
    const out: Array<{ gateId: string; text: string }> = []
    for (const g of phase.gates) {
      if (!g.disclose) continue
      if (g.kind === 'panel' && g.panel) {
        const lines = g.panel.lanes.flatMap((l) => l.criteria.map((c) => `- ${c.id}: ${c.text}`))
        out.push({ gateId: g.id, text: [...new Set(lines)].join('\n') })
      } else if (g.kind === 'check' && g.check) {
        const m = this.d.host.entry(g.check.plugin)?.plugin.manifest
        if (m) out.push({ gateId: g.id, text: m.describe })
      }
    }
    return out
  }

  // Q-002 / Q-022 preflight: the workspace gates whose change-side (and baseline) Verdict is stored,
  // so the runner skips their commands. Both empty when fresh.
  async reusableGates(req: {
    runId: string
    planId: string | null
    phase: { gates: GateDecl[] }
    tree: ChainRequest['tree']
    peerHeads: ChainRequest['peerHeads']
    image: string
    fresh: boolean
    profile?: RuntimeProfileView | null
  }): Promise<{ reused: string[]; baselineReused: string[] }> {
    if (req.fresh) return { reused: [], baselineReused: [] }
    const ctx: KeyContext = {
      run: { id: req.runId, planId: req.planId },
      tree: req.tree,
      peerHeads: req.peerHeads,
      image: req.image,
    }
    const change = new Map<string, string>()
    const base = new Map<string, string>()
    for (const g of req.phase.gates) {
      if (g.kind !== 'check' || g.check?.runsIn !== 'workspace') continue
      const e = this.d.host.entry(g.check.plugin)
      if (!e) continue
      const argv = this.argvFor(g, e.plugin.manifest as CheckManifest, req.profile ?? null)
      const k = gateKey(g, e.fingerprint, argv, ctx)
      if (k) change.set(k, g.id)
      if (g.check.baseline && req.tree.baseline) {
        const bk = gateKey(g, e.fingerprint, argv, { ...ctx, tree: req.tree.baseline })
        if (bk) base.set(bk, g.id)
      }
    }
    const have = await this.d.store.hasVerdicts([...change.keys(), ...base.keys()])
    return {
      reused: [...change].filter(([k]) => have.has(k)).map(([, id]) => id),
      baselineReused: [...base].filter(([k]) => have.has(k)).map(([, id]) => id),
    }
  }

  // NEW-R3-4: VEX calls this on an upstream resume.
  clearOverrides(runId: string, entryKey: string): Promise<number> {
    return this.d.store.clearOverrides(runId, entryKey)
  }

  // run.read view for core/source/late-verdicts (merged by the caller into its CallerViews.runRead).
  runReadView() {
    return {
      lateVerdicts: async (q: { runId: string; station: string; gate: string }) => {
        try {
          const rows = await this.d.store.lateVerdicts(q.runId, q.station, q.gate)
          return {
            kind: 'content' as const,
            value: rows.map((r) => ({
              station: q.station,
              gate: q.gate,
              lane: r.lane,
              entryKey: r.entryKey,
              verdict: r.verdict as JsonValue,
              arrivedAt: r.arrivedAt,
            })),
          }
        } catch (err) {
          return {
            kind: 'failed' as const,
            reason: 'core/external:transient',
            evidence: { message: err instanceof Error ? err.message : String(err) },
          }
        }
      },
    }
  }
}

async function readCapped(stream: Readable, max: number): Promise<string> {
  const chunks: Buffer[] = []
  let n = 0
  try {
    for await (const c of stream) {
      const b = Buffer.isBuffer(c) ? c : Buffer.from(c)
      chunks.push(b)
      n += b.length
      if (n >= max) break
    }
  } finally {
    stream.destroy()
  }
  return Buffer.concat(chunks).subarray(0, max).toString('utf8')
}
