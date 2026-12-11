import { Injectable } from '@nestjs/common'
import type { Readable } from 'node:stream'
import type { VexHumanPort } from '../../engine/hac/hac.ports'
import { ArtifactStore } from '../../edges/sto/artifact.store'
import {
  parseResultJson,
  type Heartbeat,
  type MountPlan,
  type ResultCall,
  type VerdictKeyAnswer,
  type VerdictKeyRequest,
} from '../../runner/rnr/contract'
import type {
  BoundAttempt,
  HandlerReply,
  RunnerAttemptHandler,
} from '../../runner/rnr/server/runner-attempt.port'
import type { JsonValue } from '../ph'
import { VisitExecutor, type CollectedResult } from './visit-executor.service'

/**
 * VEX behind RNR's :3002 endpoints (VEX §2.3). RNR authenticates (token → Attempt, 401/403, FF-22); VEX owns the
 * Attempt state: 410 when the Attempt no longer runs, 409 on a state conflict.
 */
@Injectable()
export class VexRunnerHandler implements RunnerAttemptHandler {
  constructor(
    private readonly vex: VisitExecutor,
    private readonly sto: ArtifactStore,
  ) {}

  async started(a: BoundAttempt): Promise<HandlerReply> {
    return { status: await this.vex.started(a.attemptId) }
  }

  async heartbeat(a: BoundAttempt, hb: Heartbeat): Promise<HandlerReply> {
    return {
      status: await this.vex.heartbeat(a.attemptId, {
        progressSeq: hb.progressSeq,
        phase: hb.phase,
      }),
    }
  }

  async ping(a: BoundAttempt): Promise<HandlerReply> {
    const manual = await this.vex.manualState(a.attemptId)
    return manual ? { status: 200, body: { manual } } : { status: 204 }
  }

  async mount(a: BoundAttempt): Promise<HandlerReply<MountPlan>> {
    if (!(await this.vex.attemptLive(a.attemptId))) return { status: 410 }
    const plan = await this.vex.mountContent(a.attemptId)
    return plan ? { status: 200, body: plan } : { status: 404 }
  }

  async verdictKeys(
    a: BoundAttempt,
    req: VerdictKeyRequest,
  ): Promise<HandlerReply<VerdictKeyAnswer>> {
    if (!(await this.vex.attemptLive(a.attemptId))) return { status: 410 }
    return {
      status: 200,
      body: await this.vex.verdictKeys(a.attemptId, {
        treeHashes: req.treeHashes,
        peerHeads: req.peerHeads,
        fresh: req.fresh,
      }),
    }
  }

  async tool(a: BoundAttempt, input: string, args: unknown): Promise<HandlerReply> {
    if (!(await this.vex.attemptLive(a.attemptId))) return { status: 410 }
    return {
      status: 200,
      body: await this.vex.tool(a.attemptId, input, (args ?? null) as JsonValue),
    } // K-039: as is
  }

  async result(a: BoundAttempt, call: ResultCall): Promise<HandlerReply> {
    const parsed = await this.readResult(call.artifactRef)
    return {
      status: await this.vex.collect(
        a.attemptId,
        { artifactRef: call.artifactRef, sha256: call.sha256 },
        parsed,
      ),
    }
  }

  /** result.json from STO with schema N or N-1 (FF-15); empty, partial, invalid or duplicate gate keys → refused. */
  private async readResult(
    ref: string,
  ): Promise<{ ok: true; result: CollectedResult } | { ok: false; error: string }> {
    const g = await this.sto.get(ref)
    if (g.kind !== 'content') return { ok: false, error: `result.json ${g.kind}` }
    const chunks: Buffer[] = []
    for await (const c of g.stream as Readable) chunks.push(Buffer.from(c as Buffer))
    return parseCollected(Buffer.concat(chunks).toString('utf8'))
  }
}

export function parseCollected(
  text: string,
): { ok: true; result: CollectedResult } | { ok: false; error: string } {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (e) {
    return { ok: false, error: `result.json unparsable: ${(e as Error).message}` }
  }
  const r = parseResultJson(raw)
  if (!r.ok) return { ok: false, error: r.error }
  const keys = r.result.checkRuns.map((c) => `${c.gateId}/${c.side}`)
  if (new Set(keys).size !== keys.length)
    return { ok: false, error: 'duplicate gate keys in checkRuns' }
  return { ok: true, result: r.result as unknown as CollectedResult }
}

/** HAC → VEX (HAC §14): Route resolution for a human send-back, rejudge preparation. */
@Injectable()
export class VexHacAdapter implements VexHumanPort {
  constructor(private readonly vex: VisitExecutor) {}

  async resolveRoute(
    req: Parameters<VexHumanPort['resolveRoute']>[0],
  ): ReturnType<VexHumanPort['resolveRoute']> {
    const reopen = req.reopen as { artifacts: string[]; units: string[] } | undefined
    const r = await this.vex.resolveRouteForHuman({
      runId: req.runId,
      entryKey: req.entryKey,
      routeId: req.routeId,
      target: req.target,
      reopen,
    })
    if ('kind' in r) return { ok: false, refusal: { kind: r.kind, detail: JSON.stringify(r) } }
    return { ok: true, route: r }
  }

  async prepareRejudge(req: {
    runId: string
    entryKey: string
  }): Promise<{ ok: true } | { ok: false; why: string }> {
    const r = await this.vex.prepareRejudge(req)
    return r.ok ? { ok: true } : r
  }

  // §9.12 manual mode, behind HAC's manual.claim / manual.done / manual.revoke.
  claimManual(req: { attemptId: string; claimant: string; actionRecordId: string }) {
    return this.vex.claimManual(req)
  }
  manualDone(req: { attemptId: string; actionRecordId: string }) {
    return this.vex.manualDone(req)
  }
  revokeClaim(req: { attemptId: string; actionRecordId: string }) {
    return this.vex.revokeClaim(req)
  }
}
