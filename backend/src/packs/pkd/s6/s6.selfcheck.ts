// Runnable selfcheck for the S6 plugins (pure; no database). Run from backend/ with required env/DB:
//   cd backend && npx ts-node --transpile-only src/packs/pkd/s6/s6.selfcheck.ts
// Plugins run through PluginHost, so PH's contract checks apply to every result.
import assert from 'node:assert/strict'
import '../../../visit/ph/core-plugins'
import { makeFactBag, PluginHost } from '../../../visit/ph/plugin-host'
import type {
  CheckInput,
  EffectRequest,
  FactTypeName,
  FactValue,
  InvocationMeta,
  JsonValue,
  PluginId,
  Verdict,
} from '../../../visit/ph/sdk'
import { PACK_MANIFESTS } from '../../workflows/manifests'
import { registerPkdPlugins } from '../index'
import { S6_PLUGINS } from './index'
import { docsLedgerWrites } from './ledger'
import type { DocChange } from './lib/doc'

const meta: InvocationMeta = {
  runId: 'r1',
  entryKey: 'e1',
  attemptId: 'a1',
  correlationId: 'run:r1',
  now: '2026-11-29T10:00:00Z',
}
const content = (type: string, value: unknown): FactValue => ({
  state: 'content',
  type: type as FactTypeName,
  value: value as JsonValue,
})
const absent = (type: string): FactValue => ({
  state: 'absent',
  type: type as FactTypeName,
  why: 'x',
})
const factsIn = (id: string) =>
  (PACK_MANIFESTS.find((m) => m.id === id) as { factsIn: FactTypeName[] }).factsIn
const enc = (s: string) => new TextEncoder().encode(s)
const W = 'grp/general-wiki'
const PAGE = `${W}:howto/export-report`
const GOOD =
  '# Export report\n\nThe export in `src/export/report.ts` renders every amount in EUR.\n'

async function main(): Promise<void> {
  registerPkdPlugins()
  const writes: Array<{ page: string; expect: string; authorizationId: string }> = []
  let current = 'sha256:base'
  const host = new PluginHost(
    {
      'wiki.write': {
        write: async (
          page: string,
          _patch: string,
          w: { expect: string; authorizationId: string },
        ) => {
          if (w.expect !== current) return { kind: 'version-mismatch', current }
          writes.push({ page, expect: w.expect, authorizationId: w.authorizationId })
          return { kind: 'applied', value: { revision: 'sha256:new' } }
        },
        deletePage: async (page: string, w: { expect: string; authorizationId: string }) => {
          if (w.expect !== current) return { kind: 'version-mismatch', current }
          writes.push({
            page: `deleted:${page}`,
            expect: w.expect,
            authorizationId: w.authorizationId,
          })
          return { kind: 'applied', value: { revision: '' } }
        },
        confirm: async () => ({ kind: 'content', value: { applied: true } }),
      },
    },
    null,
  )
  const loaded = await host.loadCatalogue({})
  assert.equal(
    loaded.refused.filter((i) => i.at.startsWith('pkd/')).length,
    0,
    JSON.stringify(loaded.refused),
  )

  const rule = (id: string, facts: FactValue[]) => {
    const r = host.evalRule(id as PluginId, makeFactBag(facts, factsIn(id)), null)
    assert.equal(r.kind, 'value', `${id} evaluates: ${JSON.stringify(r)}`)
    return (r as { value: boolean }).value
  }
  type Out = {
    kind: string
    passed?: boolean
    findings?: Array<{ fault: string; severity: string; title: string }>
    facts?: FactValue[]
  }
  const check = (id: string, change: DocChange, facts: FactValue[] = []): Out =>
    host.invokeCheck(
      id as PluginId,
      {
        meta,
        artifacts: [
          { type: 'pkd.doc-change@1', version: 1, hash: 'h', body: change as unknown as JsonValue },
        ],
        facts: makeFactBag([content('pkd.artifact@1', {}), ...facts], factsIn(id)),
        tree: { hash: 't', scope: 'none' },
      } as CheckInput,
    ) as Out
  const compile = (files: Record<string, string>, docs: unknown, facts: FactValue[] = []) =>
    host.invokeCompiler('pkd/compiler/doc-change' as PluginId, {
      meta,
      deliverable: {
        files: new Map(Object.entries(files).map(([k, v]) => [k, enc(v)])),
        tree: { hash: 't' },
        resultJson: { docs } as JsonValue,
      },
      facts: makeFactBag(facts),
    }) as {
      kind: string
      artifacts?: Array<{ body: DocChange }>
      refusals?: Array<{ entry: string }>
      reason?: string
    }

  // ---- compiler: nothing to write is a legal Artifact (K-378); file/list mismatches are refused
  const none = compile(
    {},
    {
      nothingToWrite: true,
      dropped: [{ subject: 'internal refactor', because: 'no user-visible behaviour' }],
    },
  )
  assert.ok(none.kind === 'compiled' && none.artifacts?.[0].body.nothingToWrite === true)
  assert.equal(
    compile({}, { pages: [] }).kind,
    'failed',
    'neither pages nor nothingToWrite is unparsable',
  )
  const wiki = content('pkd.wiki-page@1', {
    pages: [
      { page: PAGE, revision: current, content: '# Export report\n\nOld line.\n', class: 'L5' },
    ],
  })
  const c = compile(
    { 'docs/report.md': GOOD, 'docs/stray.md': 'x' },
    { pages: [{ page: PAGE, file: 'report.md' }, { page: `${W}:missing` }] },
    [wiki],
  )
  assert.equal(c.kind, 'compiled')
  assert.deepEqual(c.refusals?.map((r) => r.entry).sort(), [`${W}:missing`, 'docs/stray.md'].sort())
  const change = c.artifacts![0].body
  assert.equal(change.pages[0].base, current, 'the base is the revision the wiki holds')
  assert.equal(change.pages[0].removedLines, 1, 'one line removed, measured against the wiki copy')

  // ---- the class decision (F-230, UC-KNOW-12): removals and L1–L3 are forced; an L5 addition is free
  const classes = (ch: DocChange) =>
    (
      check('pkd/check/doc-classes', ch).facts?.[0] as unknown as {
        value: { forced: boolean; reasons: Array<{ kind: string }> }
      }
    ).value
  const add: DocChange = {
    nothingToWrite: false,
    dropped: [],
    pages: [
      {
        page: `${W}:howto/new-page`,
        kind: 'added',
        content: GOOD,
        base: null,
        removedLines: 0,
        addedLines: 3,
      },
    ],
  }
  assert.equal(classes(add).forced, false)
  assert.equal(classes(change).forced, true, 'a modification that deletes a line is a removal')
  const unknownCount: DocChange = {
    ...add,
    pages: [{ ...add.pages[0], kind: 'modified', base: 'b', removedLines: null }],
  }
  assert.equal(classes(unknownCount).forced, true, 'an unmeasurable removal count is forced')
  const rules: DocChange = { ...add, pages: [{ ...add.pages[0], page: `${W}:guidelines/review` }] }
  assert.deepEqual(
    classes(rules).reasons.map((r) => r.kind),
    ['rule-layer'],
    'guidelines are L3',
  )
  assert.equal(
    rule('pkd/rule/needs-human-confirmation', [content('pkd.doc-classes@1', classes(add))]),
    false,
  )
  assert.equal(
    rule('pkd/rule/needs-human-confirmation', [content('pkd.doc-classes@1', classes(rules))]),
    true,
  )
  assert.equal(
    rule('pkd/rule/needs-human-confirmation', [absent('pkd.doc-classes@1')]),
    true,
    'unknown classes ask a person',
  )

  // ---- the mechanical Checks (F-228), fault docs
  const diff = content('pkd.diff@1', {
    files: [{ path: 'src/export/report.ts', status: 'modified', added: 3, removed: 1 }],
  })
  const page = (text: string, slug = 'howto/export-report'): DocChange => ({
    ...add,
    pages: [{ ...add.pages[0], page: `${W}:${slug}`, content: text }],
  })
  for (const id of [
    'pkd/check/doc-links',
    'pkd/check/doc-template',
    'pkd/check/doc-terminology',
    'pkd/check/doc-secrets',
  ]) {
    assert.equal(check(id, page(GOOD)).passed, true, `${id} passes a clean page`)
  }
  assert.equal(
    check('pkd/check/doc-secrets', page(`${GOOD}\nUse token glpat-abcdefghijklmnopqrst1.\n`))
      .findings?.[0].fault,
    'docs',
  )
  assert.equal(
    check('pkd/check/doc-secrets', page(`${GOOD}\nUse token glpat-abcdefghijklmnopqrst1.\n`))
      .passed,
    false,
    'a credential is red',
  )
  assert.equal(check('pkd/check/doc-terminology', page(`${GOOD}\nIt is seamless.\n`)).passed, false)
  assert.equal(check('pkd/check/doc-links', page(`${GOOD}\nSee [x](/abs/page).\n`)).passed, false)
  assert.equal(check('pkd/check/doc-template', page(GOOD, 'howto/Export_Report')).passed, false)
  assert.equal(check('pkd/check/doc-claims', page(GOOD), [diff]).passed, true)
  assert.equal(
    check('pkd/check/doc-claims', page('# Export report\n\nUnrelated words.\n'), [diff]).passed,
    false,
    'not tied to what shipped',
  )
  assert.equal(check('pkd/check/doc-scope', page(GOOD), [diff]).passed, true)
  const stale: DocChange = {
    ...add,
    pages: [
      { ...add.pages[0], page: PAGE, kind: 'modified', base: 'sha256:older', removedLines: 0 },
    ],
  }
  assert.equal(
    check('pkd/check/doc-base-fresh', stale, [wiki]).passed,
    false,
    'a stale base is red (K-227)',
  )
  assert.equal(check('pkd/check/doc-base-fresh', change, [wiki]).passed, true)
  const unverified = check('pkd/check/doc-base-fresh', change, [absent('pkd.wiki-page@1')])
  assert.ok(
    unverified.passed === true && unverified.findings?.length === 1,
    'no wiki read: stated, write-wiki still expects the base',
  )
  assert.equal(
    check('pkd/check/doc-template', none.artifacts![0].body).passed,
    true,
    'nothing to write has no page to judge',
  )

  // ---- composer: gating red fails; a passed Check's minor Finding stays advisory
  const red = check('pkd/check/doc-terminology', page(`${GOOD}\nIt is seamless.\n`))
  const unv = unverified
  const v = (gateId: string, o: Out): Verdict => ({
    gateId,
    pluginFingerprint: 'fp1:x',
    verdictKey: null,
    outcome: o.passed ? 'passed' : 'red',
    findings: (o.findings ?? []) as unknown as Verdict['findings'],
    facts: [],
    force: 'gating',
  })
  const composed = (vs: Verdict[]) =>
    (
      host.invokeComposer('pkd/composer/docs' as PluginId, {
        meta,
        verdicts: vs,
        facts: makeFactBag([]),
        attempts: [],
      }) as { conclusion: { passed: boolean; advisory: unknown[] } }
    ).conclusion
  assert.equal(composed([v('doc-terminology', red)]).passed, false)
  const pass = composed([v('doc-base-fresh', unv)])
  assert.ok(pass.passed && pass.advisory.length === 1)

  // ---- Rules
  const art = (ch: DocChange) => content('pkd.artifact@1', { type: 'pkd.doc-change@1', body: ch })
  assert.equal(
    rule('pkd/rule/has-doc-change', [art(none.artifacts![0].body)]),
    false,
    'nothing to write, no Effect',
  )
  assert.equal(rule('pkd/rule/has-doc-change', [art(change)]), true)
  const rel = (entries: unknown[]) =>
    content('core.ledger@1', {
      name: 'release',
      entries: entries.map((payload, i) => ({
        key: `k${i}`,
        payload,
        updatedAt: `2026-11-29T0${i}:00:00Z`,
      })),
    })
  assert.equal(
    rule('pkd/rule/docs-eligible', [rel([{ mergeSha: 'm', level: 0, released: { at: 't' } }])]),
    true,
  )
  assert.equal(
    rule('pkd/rule/docs-eligible', [
      rel([
        { mergeSha: 'm', level: 0, released: { at: 't' } },
        { mergeSha: 'm', level: 0, rolledBack: true },
      ]),
    ]),
    false,
    'rolled back is not shipped',
  )
  assert.equal(
    rule('pkd/rule/docs-eligible', [
      rel([
        { mergeSha: 'm', level: 0, go: { by: 'ops', at: 't', auto: false, withoutBinding: true } },
      ]),
    ]),
    true,
    'a person confirmed the release',
  )
  assert.equal(rule('pkd/rule/docs-eligible', [rel([])]), false, 'never released')
  assert.equal(
    rule('pkd/rule/action-is-confirm', [
      content('core.action@1', { name: 'pendingItem.act', args: { action: 'confirm' } }),
    ]),
    true,
  )
  assert.equal(
    rule('pkd/rule/action-is-confirm', [
      content('core.action@1', { name: 'pendingItem.act', args: { action: 'discard' } }),
    ]),
    false,
  )
  const docsLedger = content('core.ledger@1', {
    name: 'docs',
    entries: [{ key: 'k', state: 'open', payload: { entry: 'review-rejected' } }],
  })
  assert.equal(rule('pkd/rule/reviewer-rejected', [docsLedger]), true)

  // ---- wiki-write: one-time authorisation, expect = base (E3), removals never faked
  const eff = (ch: DocChange, params: unknown): EffectRequest => ({
    meta,
    idempotencyKey: 'i1',
    subject: { runId: 'r1', planId: null },
    entryKey: 'e1',
    conclusion: null,
    artifact: { hash: 'h', type: 'pkd.doc-change@1', body: ch as unknown as JsonValue },
    params: params as JsonValue,
    expectVersion: null,
    deadline: meta.now,
    signal: new AbortController().signal,
  })
  const write = (ch: DocChange, params: unknown) =>
    host.invokeEffector('pkd/effector/wiki-write' as PluginId, eff(ch, params)) as Promise<{
      kind: string
      reason?: string
      reasonRef?: { name: string }
    }>
  const noAuth = await write(change, {})
  assert.ok(
    noAuth.kind === 'failed' && JSON.stringify(noAuth).includes('no-authorization'),
    JSON.stringify(noAuth),
  )
  assert.equal((await write(change, { authorizationId: 'x1' })).kind, 'done')
  assert.deepEqual(writes, [{ page: PAGE, expect: current, authorizationId: 'x1' }])
  current = 'sha256:moved'
  assert.equal(
    (await write(change, { authorizationId: 'x2' })).kind,
    'expectMismatch',
    'a moved page re-reads',
  )
  const removal: DocChange = {
    ...change,
    pages: [{ ...change.pages[0], kind: 'removed', content: '', base: 'sha256:moved' }],
  }
  assert.equal(
    (await write(removal, { authorizationId: 'x3' })).kind,
    'done',
    'a removal goes through deletePage',
  )
  assert.equal(writes.at(-1)?.page, `deleted:${PAGE}`)
  assert.equal((await write(none.artifacts![0].body, { authorizationId: 'x4' })).kind, 'done')

  // ---- docs Ledger writes: one entry per page
  const led = docsLedgerWrites(
    eff(change, { ledger: 'docs', entry: 'confirmed', actionRecord: { actor: 'dev1' } }),
  )
  assert.deepEqual(
    led.map((w) => w.keyParts),
    [{ page: PAGE }],
  )
  assert.throws(() => docsLedgerWrites(eff(change, { ledger: 'docs', entry: 'bogus' })))
  // review-rejected writes only when the conclusion carries reds of the review gate
  const rejParams = { ledger: 'docs', entry: 'review-rejected', gate: 'doc-review' }
  assert.deepEqual(docsLedgerWrites(eff(change, rejParams)), [], 'no review red, nothing recorded')
  const finding = {
    ref: 'fr1:x',
    title: 'inaccurate',
    severity: 'major',
    source: 'rev-docs-accuracy',
    fault: 'docs',
    detail: 'd',
    reproduction: { kind: 'steps', steps: ['s'] },
  }
  const rejected = docsLedgerWrites({
    ...eff(change, rejParams),
    conclusion: {
      passed: false,
      reds: [{ gateId: 'doc-review', finding, unit: null }],
      advisory: [],
      questions: [],
      demotions: [],
      flippedAttempts: [],
    } as never,
  })
  assert.equal((rejected[0].payload as { entry: string }).entry, 'review-rejected')
  const twoLedgers = [
    content('core.ledger@1', { name: 'release', entries: [] }),
    content('core.ledger@1', {
      name: 'docs',
      entries: [{ key: 'k', state: 'open', payload: rejected[0].payload }],
    }),
  ]
  assert.equal(
    rule('pkd/rule/reviewer-rejected', twoLedgers),
    true,
    'the docs Ledger is found beside the release Ledger (FactBag.all)',
  )
  assert.equal(
    rule('pkd/rule/docs-eligible', [...twoLedgers].reverse()),
    false,
    'release Ledger read by name, not position',
  )

  console.log(`s6 selfcheck OK (${S6_PLUGINS.length} plugins)`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
