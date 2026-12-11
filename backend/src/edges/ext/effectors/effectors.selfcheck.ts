// EXT Effectors selfcheck (no database). Run from backend/ with required env/DB:
//   cd backend && npx ts-node --transpile-only src/edges/ext/effectors/effectors.selfcheck.ts
// Every Effector runs through PluginHost (catalogue + PH result contract) against fake ports that keep
// external state. Invariant: running an Effect twice with the same idempotency key never repeats the
// side effect, and the confirm read recognises it as applied (K-222, K-231). Also: E3/E5 mapping,
// projection monotonicity, notify dedupe and the E8 Admin fallback, target-branch map, Hold question.
import assert from 'node:assert/strict'
import { registeredPlugins } from '../../../visit/ph/catalogue'
import '../../../visit/ph/core-plugins'
import { PluginHost } from '../../../visit/ph/plugin-host'
import type { EffectRequest, PluginId } from '../../../visit/ph/sdk'
import { marker } from '../ports/port-support'
import type { PortRead, WriteOutcome } from '../ports/types'
import { EXT_EFFECTORS } from './core-effectors'
import { holdQuestion, targetRefOf } from './effect-context'

const at = '2026-11-29T00:00:00Z' as never
const content = <T>(value: T): PortRead<T> => ({
  kind: 'content',
  value,
  observedAt: at,
  fromCache: false,
})
const applied = <T>(value: T, confirmedByReadBack = false): WriteOutcome<T> => ({
  kind: 'applied',
  value,
  confirmedByReadBack,
})
const ev = (error: string) => ({ subject: 'gitlab-write' as const, op: 'x', error, tries: 1, at })

// ---- fake external systems (state + marker semantics like the real ports)
const ticket = {
  comments: [] as string[],
  status: new Map<string, string>(),
  last: new Map<string, { round: number; state: string }>(),
}
const ticketPort = {
  async projectStatus(ref: string, p: { state: string; round: number }) {
    const l = ticket.last.get(ref)
    if (l && p.round < l.round) return applied({ skipped: 'older-round' as const })
    if (l && p.state === l.state) return applied({ skipped: 'same-state' as const })
    ticket.last.set(ref, p)
    ticket.status.set(ref, p.state)
    return applied({})
  },
  async comment(_ref: string, body: string, w: { idempotencyKey: string }) {
    ticket.comments.push(`${body}\n[${marker(w.idempotencyKey)}]`)
    return applied({ commentId: String(ticket.comments.length) })
  },
  async confirm(op: { kind: string; ref: string; state?: string }, w: { idempotencyKey: string }) {
    if (op.kind === 'projectStatus')
      return content({ applied: ticket.status.get(op.ref) === op.state })
    return content({ applied: ticket.comments.some((c) => c.includes(marker(w.idempotencyKey))) })
  },
}

interface Mr {
  iid: number
  source: string
  state: string
  title: string
  description: string
  head: string
  notes: string[]
}
const mrs: Mr[] = []
let nextMergeOutcome: WriteOutcome<{ mergeSha: string }> | null = null
const gitPort = {
  async publishMr(
    req: { project: string; sourceBranch: string; title: string; description: string },
    w: { idempotencyKey: string; scope: { repositories: string[] } },
  ) {
    if (!w.scope.repositories.includes(req.project))
      return {
        kind: 'failed',
        reason: 'core/external:scope-rejected',
        evidence: ev('repo outside scope'),
      }
    const open = mrs.find((m) => m.source === req.sourceBranch && m.state === 'opened')
    if (open)
      return open.description.includes(marker(w.idempotencyKey))
        ? applied({ project: req.project, iid: open.iid }, true)
        : { kind: 'refused', verbatim: 'another MR', needsRebase: false }
    mrs.push({
      iid: mrs.length + 1,
      source: req.sourceBranch,
      state: 'opened',
      title: req.title,
      description: `${req.description}\n${marker(w.idempotencyKey)}`,
      head: 'h1',
      notes: [],
    })
    return applied({ project: req.project, iid: mrs.length })
  },
  async merge(ref: { iid: number }, w: { expect: string }) {
    if (nextMergeOutcome) {
      const o = nextMergeOutcome
      nextMergeOutcome = null
      return o
    }
    const m = mrs[ref.iid - 1]
    if (m.head !== w.expect) return { kind: 'version-mismatch', current: m.head }
    if (m.state === 'merged') return applied({ mergeSha: 'm1' }, true)
    m.state = 'merged'
    return applied({ mergeSha: 'm1' })
  },
  async closeMr(ref: { iid: number }) {
    const m = mrs[ref.iid - 1]
    if (m.state === 'closed') return applied(undefined, true)
    m.state = 'closed'
    return applied(undefined)
  },
  async updateMr(ref: { iid: number }, patch: { title?: string }) {
    const m = mrs[ref.iid - 1]
    if (patch.title === undefined || m.title === patch.title) return applied(undefined, true)
    m.title = patch.title
    return applied(undefined)
  },
  async comment(ref: { iid: number }, body: string, w: { idempotencyKey: string }) {
    mrs[ref.iid - 1].notes.push(`${body}\n${marker(w.idempotencyKey)}`)
    return applied({ noteId: mrs[ref.iid - 1].notes.length })
  },
  async confirm(
    op: { kind: string; ref?: { iid: number }; sourceBranch?: string; title?: string },
    w: { idempotencyKey: string },
  ) {
    if (op.kind === 'publishMr') {
      const m = mrs.find(
        (x) => x.source === op.sourceBranch && x.description.includes(marker(w.idempotencyKey)),
      )
      return content(
        m ? { applied: true, value: { project: 'g/r', iid: m.iid } } : { applied: false },
      )
    }
    const m = mrs[op.ref!.iid - 1]
    if (op.kind === 'comment')
      return content({ applied: m.notes.some((n) => n.includes(marker(w.idempotencyKey))) })
    if (op.kind === 'merge') return content({ applied: m.state === 'merged' })
    if (op.kind === 'closeMr') return content({ applied: m.state === 'closed' })
    return content({ applied: m.title === op.title })
  },
}

const inbox = new Map<string, string[]>()
const notifyPort = {
  async deliver(msg: { audience: string[]; dedupeKey: string }) {
    for (const a of msg.audience) inbox.set(`${msg.dedupeKey}:${a}`, msg.audience) // unique per (key, principal)
    return { kind: 'delivered' as const, channelMessageId: msg.dedupeKey }
  },
}

const RUN = { ticket: 'HD-7', repo: 'g/r', repos: ['g/r'], targetBranch: 'develop' }
function req(
  key: string,
  params: Record<string, unknown>,
  extra: Partial<EffectRequest> = {},
): EffectRequest {
  return {
    meta: { runId: 'r1', entryKey: 'e1', attemptId: null, correlationId: 'c', now: at },
    idempotencyKey: key,
    subject: { runId: 'r1', planId: null },
    entryKey: 'e1',
    conclusion: null,
    artifact: null,
    params: { run: RUN, ...params } as never,
    expectVersion: null,
    deadline: at,
    signal: new AbortController().signal,
    ...extra,
  }
}

async function main(): Promise<void> {
  const host = new PluginHost(
    { 'ticket.write': ticketPort, 'gitHost.write': gitPort, 'notify.send': notifyPort } as never,
    null,
  )
  const loaded = await host.loadCatalogue({ plugins: registeredPlugins() })
  assert.deepEqual(loaded.refused, [], 'catalogue accepts every EXT Effector')
  const id = (name: string) => `core/effector/${name}` as PluginId
  for (const p of EXT_EFFECTORS) {
    const m = p.manifest
    assert.ok(m.confirm === !!p.confirm, `${m.id}: confirm() iff manifest.confirm`)
    assert.ok(
      m.confirm || m.ports.every((x) => x === 'notify.send'),
      `${m.id}: every non-notify write has a confirm read (Inv 9)`,
    )
  }
  const twice = async (name: string, r: EffectRequest) => [
    await host.invokeEffector(id(name), r),
    await host.invokeEffector(id(name), r),
  ]

  // ticket projection: once, then same-state skipped (still done), older round skipped; read-back.
  const pr = req('k-proj', { projection: { ticketRef: 'HD-7', state: 'In QA', round: 4 } })
  const [p1, p2] = await twice('ticket-projection', pr)
  assert.equal(p1.kind, 'done')
  assert.equal(p2.kind, 'done')
  assert.equal(ticket.last.get('HD-7')?.round, 4)
  assert.equal(
    (
      await host.invokeEffector(
        id('ticket-projection'),
        req('k-old', { projection: { ticketRef: 'HD-7', state: 'Open', round: 2 } }),
      )
    ).kind,
    'done',
  )
  assert.equal(ticket.status.get('HD-7'), 'In QA', 'an older round never moves the ticket back')
  assert.deepEqual(await host.confirmEffect(id('ticket-projection'), pr), {
    kind: 'applied',
    externalRef: 'ticket:HD-7:In QA',
  })

  // ticket comment with the Hold question: posted once, repeat finds the marker.
  const tc = req('k-tc', { hold: { id: 'h1', reason: 'question', question: 'Which DB?' } })
  assert.equal((await host.confirmEffect(id('ticket-comment'), tc)).kind, 'notApplied')
  const [c1, c2] = await twice('ticket-comment', tc)
  assert.equal(c1.kind, 'done')
  assert.equal(c2.kind, 'done')
  assert.equal(ticket.comments.length, 1, 'no second comment')
  assert.ok(ticket.comments[0].includes('Which DB?'))
  assert.equal((await host.confirmEffect(id('ticket-comment'), tc)).kind, 'applied')
  assert.equal(
    (await host.invokeEffector(id('ticket-comment'), req('k-none', {}))).kind,
    'refused',
    'nothing to say',
  )
  // E5: no Run context → scope-refused (the drainer holds at once).
  const noRun = await host.invokeEffector(id('ticket-comment'), { ...tc, params: { body: 'x' } })
  assert.equal(noRun.kind === 'failed' && noRun.reasonRef.name, 'scope-refused')

  // MR publish from the `from` Artifact's ref: one MR; repeat answers the same MR.
  const pub = req(
    'k-pub',
    {},
    { artifact: { hash: 'a', type: 'x.mr-head@1', body: { ref: 'agent/hd-7', headSha: 'h1' } } },
  )
  const [m1, m2] = await twice('mr-publish', pub)
  assert.deepEqual(
    [m1, m2].map((x) => x.kind === 'done' && x.externalRef),
    ['g/r!1', 'g/r!1'],
  )
  assert.equal(mrs.length, 1, 'no second MR')
  assert.deepEqual(await host.confirmEffect(id('mr-publish'), pub), {
    kind: 'applied',
    externalRef: 'g/r!1',
  })
  const foreign = await host.invokeEffector(
    id('mr-publish'),
    req(
      'k-f',
      {},
      {
        artifact: pub.artifact,
        params: { run: { ...RUN, repo: 'other/x', repos: ['g/r'] } } as never,
      },
    ),
  )
  assert.equal(
    foreign.kind === 'failed' && foreign.reasonRef.name,
    'scope-refused',
    'repo outside the Run set',
  )
  assert.deepEqual((foreign as { detail: { data: unknown } }).detail.data, {
    reason: 'core/external:scope-rejected',
  })

  // MR comment / update / close: once each.
  const mr = { mr: { iid: 1 } }
  await twice('mr-comment', req('k-mc', { ...mr, body: 'looks good' }))
  assert.equal(mrs[0].notes.length, 1)
  await twice('mr-update', req('k-mu', { ...mr, title: 'HD-7: new title' }))
  assert.equal(mrs[0].title, 'HD-7: new title')
  assert.equal(
    (await host.confirmEffect(id('mr-update'), req('k-mu', { ...mr, title: 'HD-7: new title' })))
      .kind,
    'applied',
  )

  // MR merge: no bound head → refused; moved head → expectMismatch (E3); merged once at the head.
  assert.equal((await host.invokeEffector(id('mr-merge'), req('k-m0', mr))).kind, 'refused')
  assert.equal(
    (await host.invokeEffector(id('mr-merge'), req('k-m1', mr, { expectVersion: 'h0' }))).kind,
    'expectMismatch',
  )
  const mg = req('k-mg', { mr: { iid: 1, headSha: 'h1' } })
  const [g1, g2] = await twice('mr-merge', mg)
  assert.equal(g1.kind, 'done')
  assert.equal(g2.kind, 'done', 'already merged at that head = applied')
  assert.equal((await host.confirmEffect(id('mr-merge'), mg)).kind, 'applied')
  // E1 / transient / permanent mapping.
  nextMergeOutcome = { kind: 'unknown', evidence: ev('timeout') }
  assert.equal((await host.invokeEffector(id('mr-merge'), mg)).kind, 'unknown')
  nextMergeOutcome = { kind: 'failed', reason: 'core/external:timeout', evidence: ev('t') }
  const tr = await host.invokeEffector(id('mr-merge'), mg)
  assert.equal(tr.kind === 'failed' && tr.reasonRef.name, 'transient')
  nextMergeOutcome = {
    kind: 'failed',
    reason: 'core/plugin-host:port-unconfigured',
    evidence: ev('no token'),
  }
  const pm = await host.invokeEffector(id('mr-merge'), mg)
  assert.equal(pm.kind === 'failed' && pm.reasonRef.name, 'external-permanent')
  assert.equal(
    host.reason((pm as unknown as { reasonRef: never }).reasonRef)?.persistence,
    'permanent',
  )

  // close after merge in a fresh MR
  mrs.push({
    iid: 2,
    source: 'agent/x',
    state: 'opened',
    title: 't',
    description: '',
    head: 'h',
    notes: [],
  })
  await twice('mr-close', req('k-cl', { mr: { iid: 2 } }))
  assert.equal(mrs[1].state, 'closed')

  // notify: dedupe by key per principal; empty audience → AccountRole Admin (E8).
  await twice('notify', req('k-n', { audience: ['user:a', 'user:b'], subject: 's', body: 'b' }))
  assert.equal([...inbox.keys()].filter((k) => k.startsWith('k-n:')).length, 2)
  await host.invokeEffector(id('notify'), req('k-n0', { subject: 's' }))
  assert.ok(inbox.has('k-n0:role:Admin'))

  // context helpers
  assert.equal(targetRefOf(JSON.stringify({ 'g/r': 'main', '*': 'trunk' }), 'g/r'), 'main')
  assert.equal(targetRefOf(JSON.stringify({ '*': 'trunk' }), 'g/x'), 'trunk')
  assert.equal(targetRefOf('{bad', 'g/x'), 'develop')
  assert.equal(targetRefOf(JSON.stringify({ toString: 'x' }), 'toString'), 'x')
  assert.equal(targetRefOf('{}', '__proto__'), 'develop')
  assert.equal(holdQuestion({ questions: [{ text: 'A?' }, { text: 'B?' }] }), 'A?\n\nB?')
  assert.equal(holdQuestion({ error: { raw: 'boom' } }), 'boom')

  console.log(`effectors selfcheck OK (${EXT_EFFECTORS.length} Effectors)`)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
