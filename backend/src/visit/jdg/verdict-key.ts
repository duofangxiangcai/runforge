import { canonicalJson } from '../ph/sdk'
import type { Finding } from '../ph/sdk'
import type { ChainRequest, GateDecl, VerdictKeyInput } from './jdg.types'
import { sha256Hex } from '../../core/util/sha256'

// JDG §9.2 (D-05): the one verdictKey function. Every input is varied by FF-16 (jdg.selfcheck.ts).
export function verdictKey(i: VerdictKeyInput): string | null {
  if (i.treeScope === 'none' || i.runScope === null) return null
  return `vk1:${sha256Hex(
    canonicalJson({
      v: 1,
      gate: i.gateId,
      fp: i.pluginFingerprint,
      cmd: i.commandProfile ? [i.commandProfile, ...i.commandArgv] : null,
      image: i.image,
      scope: i.treeScope,
      tree: i.treeHash,
      peers: [...i.peerHeads].sort((a, b) => (a.repo < b.repo ? -1 : a.repo > b.repo ? 1 : 0)),
      run: i.runScope,
    }),
  )}`
}

// K-161: a Plan with peer heads shares Verdicts across its Runs; otherwise per Run. No Run → no reuse.
export function runScope(
  run: ChainRequest['run'],
  peerHeads: ChainRequest['peerHeads'],
): string | null {
  if (!run.id) return null
  return run.planId && peerHeads.length > 0 ? `plan:${run.planId}` : `run:${run.id}`
}

export function treeHashFor(
  scope: GateDecl['treeScope'],
  tree: { whole: string; codeNoCi: string },
): string {
  return scope === 'code-no-ci' ? tree.codeNoCi : tree.whole
}

// sha256(sorted lane ids, criteria texts, reviewer Agent fingerprints).
export function panelFingerprint(gate: GateDecl): string {
  const lanes = [...(gate.panel?.lanes ?? [])].sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  )
  return `pfp1:${sha256Hex(
    canonicalJson(
      lanes.map((l) => ({
        id: l.id,
        criteria: l.criteria.map((c) => c.text),
        reviewer: l.reviewerFingerprint ?? l.reviewerAgent,
      })),
    ),
  ).slice(0, 32)}`
}

export interface KeyContext {
  run: ChainRequest['run']
  tree: { whole: string; codeNoCi: string }
  peerHeads: ChainRequest['peerHeads']
  image: string
}

// The key of one gate for one side (change or baseline tree).
export function gateKey(
  gate: GateDecl,
  fp: string | null,
  argv: string[] | null,
  ctx: KeyContext,
): string | null {
  return verdictKey({
    gateId: gate.id,
    pluginFingerprint: fp,
    commandProfile: gate.check?.runsIn === 'workspace' ? (gate.check.command ?? null) : null,
    commandArgv: argv ?? [],
    image: ctx.image,
    treeScope: gate.treeScope,
    treeHash: treeHashFor(gate.treeScope, ctx.tree),
    peerHeads: ctx.peerHeads,
    runScope: runScope(ctx.run, ctx.peerHeads),
  })
}

// NEW-R3-4: the content of a Finding, beside its stable ref, for override keys.
export function findingContentHash(
  f: Pick<Finding, 'title' | 'detail' | 'reproduction' | 'locus'>,
): string {
  return `fh1:${sha256Hex(
    canonicalJson({
      title: f.title,
      detail: f.detail,
      reproduction: f.reproduction,
      locus: f.locus ?? null,
    }),
  ).slice(0, 32)}`
}
