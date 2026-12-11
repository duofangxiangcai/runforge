import { registerPlugin } from '../ph/catalogue'
import type { JsonValue, SourcePlugin, SourceResult } from '../ph/sdk'

// The core Sources JDG owns (PH §2.13). Pure plugins: they read through ports only.
//  - command-run: `run.read.commandRun({ attemptId, gateId, side })` — the caller's run view (VEX)
//    over the Attempt's result.json checkRuns; JDG itself builds the same fact from the records it
//    is handed (commandRunFact in gate-runner.ts).
//  - check-config: `gitHost.read.readFile(repo, targetRef, path)` — Check config at the target ref,
//    never the worktree the Agent wrote (D-13.4).
//  - late-verdicts: `run.read.lateVerdicts({ runId, station, gate })` — JdgRunRead (jdg-run-read.ts),
//    merged by the caller into its run view.

type PortRead =
  | { kind: 'content'; value: JsonValue }
  | { kind: 'absent'; why: string }
  | { kind: 'failed'; reason: string; evidence?: { message?: string } }

const OWNER = 'jdg'
const MIB = 1024 * 1024

function fromPort(r: PortRead, maxBytes: number): SourceResult {
  if (r.kind === 'absent') return { kind: 'absent', why: r.why }
  if (r.kind === 'failed') {
    const message = r.evidence?.message ?? r.reason
    const name =
      r.reason === 'core/plugin-host:port-unconfigured'
        ? 'port-unconfigured'
        : r.reason === 'core/external:credential-rejected'
          ? 'port-auth'
          : r.reason === 'core/external:malformed'
            ? 'content-invalid'
            : r.reason === 'core/external:cut'
              ? 'cut'
              : 'port-transient'
    return name === 'cut'
      ? {
          kind: 'failed',
          reason: 'cut',
          detail: { message },
          cut: { what: 'port read', keptBytes: 0, totalBytes: null },
        }
      : { kind: 'failed', reason: name, detail: { message } }
  }
  const bytes = Buffer.byteLength(JSON.stringify(r.value) ?? '')
  if (bytes > maxBytes) {
    return {
      kind: 'failed',
      reason: 'cut',
      detail: { message: `content of ${bytes} bytes over ${maxBytes}` },
      cut: { what: 'whole value', keptBytes: 0, totalBytes: bytes },
    }
  }
  return { kind: 'content', value: r.value, bytes }
}

const param = (params: JsonValue, key: string): string | null => {
  const v = params && typeof params === 'object' && !Array.isArray(params) ? params[key] : undefined
  return typeof v === 'string' && v.length > 0 ? v : null
}
const bad = (message: string): SourceResult => ({
  kind: 'failed',
  reason: 'content-invalid',
  detail: { message },
})

const OUTPUT = {
  type: 'object',
  required: ['path', 'artifactRef', 'bytes'],
  properties: {
    path: { type: 'string' },
    artifactRef: { type: 'string' },
    bytes: { type: 'number' },
    content: { type: 'string' },
  },
}

export const COMMAND_RUN_SOURCE: SourcePlugin = registerPlugin({
  manifest: {
    id: 'core/source/command-run',
    slot: 'Source',
    contractMajor: 1,
    owner: OWNER,
    describe: 'core.command-run@1 from the runner upload (result.json checkRuns) of this Attempt',
    failureReasons: [],
    paramsSchema: {
      type: 'object',
      properties: { gate: { type: 'string' }, side: { enum: ['change', 'baseline'] } },
    },
    produces: {
      name: 'core.command-run@1',
      origin: 'harness',
      schema: {
        type: 'object',
        required: ['profileKey', 'exitCode', 'outputs', 'oom', 'evicted', 'ref'],
        properties: {
          profileKey: { type: 'string' },
          exitCode: { type: ['number', 'null'] },
          durationMs: { type: 'number' },
          outputs: { type: 'array', items: OUTPUT },
          oom: { type: 'boolean' },
          evicted: { type: 'boolean' },
          ref: { type: 'string' },
          rerun: {
            type: 'object',
            required: ['firstExitCode'],
            properties: { firstExitCode: { type: 'number' } },
          },
        },
      },
    },
    modes: ['preload', 'onDemand'],
    ports: ['run.read'],
    maxBytes: 8 * MIB,
  },
  async read(req, ports) {
    const attemptId = req.meta.attemptId
    if (!attemptId) return { kind: 'notApplicable' }
    const port = ports['run.read'] as {
      commandRun(q: { attemptId: string; gateId: string | null; side: string }): Promise<PortRead>
    }
    return fromPort(
      await port.commandRun({
        attemptId,
        gateId: param(req.params, 'gate'),
        side: param(req.params, 'side') ?? 'change',
      }),
      8 * MIB,
    )
  },
})

export const CHECK_CONFIG_SOURCE: SourcePlugin = registerPlugin({
  manifest: {
    id: 'core/source/check-config',
    slot: 'Source',
    contractMajor: 1,
    owner: OWNER,
    describe: 'A Check configuration file read at the target ref (D-13.4), never from the worktree',
    failureReasons: [],
    paramsSchema: {
      type: 'object',
      required: ['path'],
      properties: { path: { type: 'string', minLength: 1 } },
    },
    produces: {
      name: 'core.check-config@1',
      origin: 'harness',
      schema: {
        type: 'object',
        required: ['path', 'ref', 'content'],
        properties: {
          path: { type: 'string' },
          ref: { type: 'string' },
          content: { type: 'string' },
        },
      },
    },
    modes: ['preload', 'onDemand'],
    ports: ['gitHost.read'],
    maxBytes: MIB,
  },
  async read(req, ports) {
    const path = param(req.params, 'path')
    if (!path) return bad('params.path missing')
    if (req.ref.kind !== 'mergeBase' || !req.ref.sha)
      return bad('check-config reads only the target ref (ref: mergeBase)')
    const port = ports['gitHost.read'] as {
      readFile(
        project: string,
        ref: string,
        path: string,
        maxBytes: number,
        ctx: unknown,
      ): Promise<PortRead>
    }
    const r = await port.readFile(req.run.repo, req.ref.sha, path, MIB, {
      correlation: {
        runId: req.meta.runId ?? undefined,
        entryKey: req.meta.entryKey ?? undefined,
        attemptId: req.meta.attemptId ?? undefined,
      },
      deadline: req.deadline,
      signal: req.signal,
    })
    if (r.kind !== 'content') return fromPort(r, MIB)
    return fromPort(
      { kind: 'content', value: { path, ref: req.ref.sha, content: String(r.value) } },
      MIB,
    )
  },
})

export const LATE_VERDICTS_SOURCE: SourcePlugin = registerPlugin({
  manifest: {
    id: 'core/source/late-verdicts',
    slot: 'Source',
    contractMajor: 1,
    owner: OWNER,
    describe:
      'Lane verdicts that arrived after their Panel gate was decided (lateVerdicts: keep, G-14)',
    failureReasons: [],
    paramsSchema: {
      type: 'object',
      required: ['station', 'gate'],
      properties: {
        station: { type: 'string', minLength: 1 },
        gate: { type: 'string', minLength: 1 },
      },
    },
    produces: {
      name: 'core.late-verdict@1',
      origin: 'harness',
      schema: {
        type: 'array',
        items: {
          type: 'object',
          required: ['station', 'gate', 'lane', 'entryKey', 'verdict', 'arrivedAt'],
          properties: {
            station: { type: 'string' },
            gate: { type: 'string' },
            lane: { type: 'string' },
            entryKey: { type: 'string' },
            verdict: {},
            arrivedAt: { type: 'string' },
          },
        },
      },
    },
    modes: ['preload', 'onDemand'],
    ports: ['run.read'],
    maxBytes: 2 * MIB,
  },
  async read(req, ports) {
    const station = param(req.params, 'station')
    const gate = param(req.params, 'gate')
    if (!station || !gate) return bad('params.station and params.gate are required')
    const port = ports['run.read'] as {
      lateVerdicts(q: { runId: string; station: string; gate: string }): Promise<PortRead>
    }
    const r = await port.lateVerdicts({ runId: req.run.id, station, gate })
    if (r.kind === 'content' && Array.isArray(r.value) && r.value.length === 0)
      return { kind: 'notApplicable' }
    return fromPort(r, 2 * MIB)
  },
})
