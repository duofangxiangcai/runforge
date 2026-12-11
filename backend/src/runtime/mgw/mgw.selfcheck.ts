// MGW selfcheck. Run from backend/ with required env/DB: cd backend && set -a && . ./.env && set +a &&
//   npx ts-node --transpile-only src/runtime/mgw/mgw.selfcheck.ts
// Part 1 is pure (counting, filter, semaphore). Part 2 uses the dev database and a local fake
// Anthropic upstream on 127.0.0.1; every row it writes is tagged `selfcheck` and deleted at the end.
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { Pool } from 'pg'
import { OutboundWrapperService } from '../../edges/ext/ports/outbound-wrapper'
import { applySchemas } from '../../engine/shell'
import { AttemptTokens } from '../../runner/rnr/server/attempt-tokens'
import '../../runner/rnr/server/rnr.schema'
import { countUsage } from './count-usage'
import {
  applyPseudonyms,
  detectPii,
  piiKey,
  redact,
  reverse,
  StreamReverser,
  tripwire,
} from './filter'
import { DEFAULT_MGW_OPTIONS, MgwService, type MgwBudget } from './gateway.service'
import { Gate, QueueDeadline, RouteSemaphore } from './lanes'
import './mgw.schema'

async function part1(): Promise<void> {
  // countUsage: one message counted once (final event wins, repeats ignored), messages summed.
  const u = (input: number, output: number) => ({ input, output, cacheRead: 0, cacheWrite: 0 })
  assert.deepEqual(
    countUsage([
      { messageId: 'm1', usage: u(10, 1), final: false },
      { messageId: 'm1', usage: u(10, 7), final: true },
      { messageId: 'm1', usage: u(10, 3), final: false },
      { messageId: 'm2', usage: u(5, 5), final: true },
    ]),
    { input: 15, output: 12, cacheRead: 0, cacheWrite: 0 },
  )

  // Filter: detectors, pseudonym application, reversal (also across stream chunks), tripwire, redaction.
  const text =
    'Mail alice@example.com or call +49 30 1234 5678, IBAN DE89 3704 0044 0532 0130 00, v1.2.3, 2026-11-29.'
  const hits = detectPii(text)
  assert.deepEqual(
    hits.map((h) => h.kind),
    ['email', 'phone', 'account'],
  )
  const map = new Map(
    hits.map((h, i) => [piiKey(h.kind, h.original), `<${h.kind.toUpperCase()}_${i + 1}>`]),
  )
  const out = applyPseudonyms(text, map)
  assert.equal(out.applied, 3)
  assert.ok(!out.text.includes('alice@example.com') && out.text.includes('<EMAIL_1>'))
  const back = new Map(hits.map((h, i) => [`<${h.kind.toUpperCase()}_${i + 1}>`, h.original]))
  assert.equal(reverse(out.text, back), text)
  const sr = new StreamReverser(back)
  const chunks = ['to <EM', 'AIL_', '1> ok <', 'b>']
  assert.equal(chunks.map((c) => sr.push(c)).join('') + sr.flush(), 'to alice@example.com ok <b>')
  assert.equal(tripwire('token glpat-abcdefghij0123456789 here'), 'gitlab-pat')
  assert.equal(tripwire('sk-ant-oat01-' + 'x'.repeat(30), true), null)
  assert.equal(tripwire('plain text'), null)
  assert.equal(redact('host 10.1.2.3 up'), 'host <IP> up')

  // Semaphore: round-robin across Runs, strict turn (a big round is not starved), deadline bound.
  const s = new RouteSemaphore(2)
  assert.ok(s.tryTake(2))
  const order: string[] = []
  const a1 = s.acquire('A', Date.now() + 5000).then(() => order.push('A1'))
  const a2 = s.acquire('A', Date.now() + 5000).then(() => order.push('A2'))
  const b1 = s.acquire('B', Date.now() + 5000).then(() => order.push('B1'))
  s.release(1)
  await a1
  s.release(1)
  await b1
  s.release(1)
  await a2
  assert.deepEqual(order, ['A1', 'B1', 'A2'])
  assert.ok(!s.tryTake(1), 'all permits held')
  await assert.rejects(s.acquire('C', Date.now() + 20), QueueDeadline)
  let roundGranted = 0
  const big = new RouteSemaphore(3)
  big.tryTake(3)
  big.enqueueRound('R', 'round-1', 2, 5, (k) => (roundGranted = k))
  const small = big.acquire('S', Date.now() + 5000)
  big.release(1)
  assert.equal(roundGranted, 0, 'round needs 2, only 1 free: the single behind it waits too')
  big.release(1)
  assert.equal(roundGranted, 2)
  big.release(1)
  await small
  const g = new Gate(1)
  await g.take()
  let second = false
  const p = g.take().then(() => (second = true))
  await new Promise((r) => setImmediate(r))
  assert.equal(second, false)
  g.give()
  await p
  console.log('part 1 ok')
}

async function part2(): Promise<void> {
  // a throwaway schema, dropped at the end: nothing is left in the app schema
  const schema = `sc_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const pool = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT ?? 5432),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    options: `-c search_path=${schema}`,
  })
  await pool.query(`create schema if not exists "${schema}"`)
  await applySchemas(pool, ['mgw', 'rnr'])

  // Fake Anthropic upstream: echoes the user text it received; 403 for FORBIDDEN.
  const seen: string[] = []
  const server = createServer((req: IncomingMessage, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      seen.push(raw)
      const body = JSON.parse(raw) as { messages: { content: { text?: string }[] | string }[] }
      const userText = body.messages
        .map((m) =>
          typeof m.content === 'string' ? m.content : m.content.map((b) => b.text ?? '').join(''),
        )
        .join(' ')
      if (userText.includes('FORBIDDEN')) {
        res.statusCode = 403
        return res.end('{"error":"content"}')
      }
      res.setHeader('content-type', 'text/event-stream')
      const ev = (type: string, data: object): boolean =>
        res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
      ev('message_start', {
        message: { id: 'msg_1', model: 'fake', usage: { input_tokens: 1000, output_tokens: 1 } },
      })
      ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      const reply = `echo: ${userText}`
      ev('content_block_delta', {
        index: 0,
        delta: { type: 'text_delta', text: reply.slice(0, 9) },
      })
      ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: reply.slice(9) } })
      ev('content_block_stop', { index: 0 })
      ev('message_delta', { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1000 } })
      ev('message_stop', {})
      res.end()
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port

  const P = 'selfcheck:mgw'
  const PL = 'selfcheck:mgw-local-only'
  const ROUTE = 'selfcheck-mgw-route'
  const TICKET = 'SELFCHECK-MGW'
  const alerts: string[] = []
  const limits = new Map<string, number>()
  const la: MgwBudget = {
    async checkBudget(_tx, q) {
      const limit = q.scope.kind === 'run' ? limits.get(q.scope.runId) : undefined
      if (limit === undefined || q.used + q.estimate <= limit)
        return { kind: 'allow', remaining: (limit ?? Infinity) - q.used }
      return { kind: 'breach', budget: 'cost', rule: 'noNewDispatchHoldLimit' }
    },
  }
  const tokens = new AttemptTokens(pool)
  const mgw = new MgwService(
    pool,
    la,
    { has: (ref) => ref === 'selfcheck-cred', resolve: () => ({ value: 'selfcheck-key' }) },
    new OutboundWrapperService({}),
    tokens,
    { raise: async (s, c) => alerts.push(`${s}|${c}`), recover: async () => undefined },
    Buffer.alloc(32, 7),
    { ...DEFAULT_MGW_OPTIONS, sampleProbability: 1 },
  )
  // A Run id without a run row: LA's own selfcheck covers budget_meter; here the Budget port is a
  // stand-in with LA's comparison (used + estimate <= limit) so MGW's side (used = v_run_cost) is what is checked.
  const runId = randomUUID()
  const ceiling = await pool.query(
    `select per_day, zone from spend_ceiling where scope = 'account'`,
  )
  try {
    await pool.query(
      `insert into spend_ceiling (scope, per_day, zone) values ('account', 1000000, 'Europe/Berlin')
       on conflict (scope) do update set per_day = 1000000`,
    )
    await pool.query(
      `insert into purpose (name, protocol, tools, counts_to_budget) values ($1, 'anthropic', false, true), ($2, null, false, false)`,
      [P, PL],
    )
    await pool.query(`update purpose set local_only = true where name = $1`, [PL])
    await pool.query(
      `insert into provider_route (id, provider, model, protocol, region, endpoint, price_in_per_mtok, price_out_per_mtok, concurrency, local)
       values ($1, 'selfcheck', 'fake-model', 'anthropic', 'eu-local', $2, 1, 2, 2, false)`,
      [ROUTE, `http://127.0.0.1:${port}`],
    )
    await pool.query(
      `insert into purpose_route (purpose, model, route_id) values ($1, 'fake-model', $3), ($2, 'fake-model', $3)`,
      [P, PL, ROUTE],
    )
    const ctx = {
      attribution: { agentId: 'agent:selfcheck', agentVersion: 'v1', ticketId: TICKET },
    }
    const msg = (content: string) => ({
      purpose: P,
      maxOutputTokens: 100,
      messages: [{ role: 'user' as const, content, untrusted: true }],
    })

    // Admission: unregistered purpose; route without credential (non-local) -> not admitted.
    const unknown = await mgw.call(ctx, { ...msg('x'), purpose: 'selfcheck:nope' })
    assert.ok(!unknown.ok && unknown.refusal === 'purpose-not-admitted' && unknown.deterministic)
    const noCred = await mgw.call(ctx, msg('hello'))
    assert.ok(
      !noCred.ok && noCred.refusal === 'purpose-not-admitted',
      'non-local route without credential',
    )
    await pool.query(`update provider_route set local = true where id = $1`, [ROUTE])
    const priceless = await pool.query(
      `update provider_route set price_out_per_mtok = null where id = $1`,
      [ROUTE],
    )
    assert.equal(priceless.rowCount, 1)
    const noPrice = await mgw.call(ctx, msg('hello'))
    assert.ok(
      !noPrice.ok &&
        noPrice.refusal === 'purpose-not-admitted' &&
        noPrice.evidence.includes('price'),
    )
    await pool.query(`update provider_route set price_out_per_mtok = 2 where id = $1`, [ROUTE])
    // localOnly is enforced here, not by the caller: a credentialed cloud route is still refused.
    await pool.query(
      `update provider_route set local = false, credential_ref = 'selfcheck-cred' where id = $1`,
      [ROUTE],
    )
    const localOnly = await mgw.call(ctx, { ...msg('x'), purpose: PL })
    assert.ok(!localOnly.ok && localOnly.refusal === 'local-only', JSON.stringify(localOnly))
    await pool.query(
      `update provider_route set local = true, credential_ref = null where id = $1`,
      [ROUTE],
    )

    // Pseudonymisation round trip: the upstream never sees the address; the caller gets it back.
    const r1 = await mgw.call(ctx, msg('Please write to bob.selfcheck@example.org today'))
    assert.ok(r1.ok, JSON.stringify(r1))
    const sent1 = seen[seen.length - 1]
    assert.ok(
      !sent1.includes('bob.selfcheck@example.org') && sent1.includes('<EMAIL_'),
      'pseudonym left the backend, not the address',
    )
    assert.ok(r1.ok && r1.text.includes('bob.selfcheck@example.org'), 'reply reversed in-flight')
    const pseudo = /<EMAIL_\d+>/.exec(sent1)![0]
    await mgw.call(ctx, msg('again bob.selfcheck@example.org'))
    assert.ok(
      seen[seen.length - 1].includes(pseudo),
      'same original -> same pseudonym within the ticket',
    )
    const deltas: string[] = []
    const st = await mgw.stream(ctx, msg('stream bob.selfcheck@example.org'), (d) => deltas.push(d))
    assert.ok(
      st.ok &&
        deltas.join('').includes('bob.selfcheck@example.org') &&
        !deltas.join('').includes('<EMAIL_'),
    )
    assert.equal(
      await mgw.reversePseudonym({
        ticketId: TICKET,
        pseudonym: pseudo,
        actor: 'user:admin',
        reason: 'selfcheck',
      }),
      'bob.selfcheck@example.org',
    )
    const rev = await pool.query(
      `select count(*)::int as n from pseudonym_reversal where ticket_id = $1`,
      [TICKET],
    )
    assert.equal(rev.rows[0].n, 1, 'reversal recorded')
    // Usage row: tokens counted once, cost = 1000*1/1e6 + 1000*2/1e6, no prompt body stored, region set.
    const ul = await pool.query<{
      cost: string
      region: string
      tokens_in: number
      tokens_out: number
    }>(`select cost, region, tokens_in, tokens_out from usage_log where id = $1`, [
      r1.ok ? r1.usageLogId : '',
    ])
    assert.equal(Number(ul.rows[0].cost), 0.003)
    assert.equal(ul.rows[0].region, 'eu-local')
    assert.deepEqual([ul.rows[0].tokens_in, ul.rows[0].tokens_out], [1000, 1000])

    // Tripwire: nothing is sent.
    const before = seen.length
    const trip = await mgw.call(ctx, msg('here is glpat-abcdefghij0123456789 for you'))
    assert.ok(!trip.ok && trip.refusal === 'tripwire' && trip.deterministic)
    assert.equal(seen.length, before, 'tripwire: request not sent')
    assert.ok(alerts.includes('security|security-tripwire'))

    // Deterministic refusal, then the same request hash is never re-sent (K-306).
    const actx = { attribution: { ...ctx.attribution, attemptId: 'selfcheck-att-x', runId } }
    const f1 = await mgw.call(actx, msg('FORBIDDEN content'))
    assert.ok(!f1.ok && f1.refusal === 'content-filter-403' && f1.deterministic)
    const n403 = seen.length
    const f2 = await mgw.call(actx, msg('FORBIDDEN content'))
    assert.ok(!f2.ok && f2.refusal === 'resend-refused')
    assert.equal(seen.length, n403, 'not re-sent')

    // Run cost Budget via LA: spend view == sum(usage_log); breach refuses before sending.
    limits.set(runId, 0.0031)
    const c1 = await mgw.call(actx, msg('budget one'))
    assert.ok(c1.ok)
    const rc = await pool.query<{ cost: string }>(`select cost from v_run_cost where run_id = $1`, [
      runId,
    ])
    const sum = await pool.query<{ s: string }>(
      `select sum(cost) as s from usage_log where run_id = $1`,
      [runId],
    )
    assert.equal(Number(rc.rows[0].cost), Number(sum.rows[0].s))
    assert.equal(Number(rc.rows[0].cost), 0.003)
    const sentBefore = seen.length
    const c2 = await mgw.call(actx, msg('budget two'))
    assert.ok(!c2.ok && c2.refusal === 'cost-budget', JSON.stringify(c2))
    assert.equal(seen.length, sentBefore, 'cost-budget refused before sending')
    limits.delete(runId)

    // Grant + alias + token Budget + scope + revoke + route-busy (all-or-none permits).
    await pool.query(`update provider_route set concurrency = 1 where id = $1`, [ROUTE])
    const grantReq = {
      attemptId: 'selfcheck-att-1',
      runId,
      ticketId: TICKET,
      entryKey: 'e1',
      unit: 'u1',
      agentId: 'toy',
      agentVersion: 'v1',
      purposes: [P],
      model: 'fake-model',
      tokenBudget: 1500,
      durationBudgetSec: 600,
      subscriptionLogin: false,
    }
    const g0 = await mgw.grantAttemptToken(grantReq)
    assert.ok(g0.ok, JSON.stringify(g0))
    // a re-grant of the same Attempt replaces the earlier one: concurrency 1 still admits it (no leaked permit)
    const g1 = await mgw.grantAttemptToken(grantReq)
    assert.ok(g1.ok, `re-grant of the same Attempt: ${JSON.stringify(g1)}`)
    const busy = await mgw.grantAttemptToken({ ...grantReq, attemptId: 'selfcheck-att-2' })
    assert.ok(!busy.ok && busy.refusal === 'route-busy')
    if (!g1.ok) throw new Error('unreachable')
    assert.deepEqual(await mgw.verifyScopedToken(g1.modelToken, 'heartbeat'), {
      ok: false,
      refusal: 'token-scope',
    })
    const v = await mgw.verifyScopedToken(g1.runnerToken, 'heartbeat')
    assert.ok(v.ok && v.attemptId === 'selfcheck-att-1' && v.attribution.agentId === 'toy')
    const body = {
      model: 'wb-author',
      max_tokens: 50,
      run_id: 'forged',
      messages: [{ role: 'user', content: 'alias hi' }],
    }
    const a1 = await mgw.aliasCall('anthropic', g1.modelToken, body)
    assert.ok(!('tokenRefusal' in a1) && a1.result.ok)
    const forged = await pool.query<{ run_id: string; model: string }>(
      `select run_id, model from usage_log where attempt_id = 'selfcheck-att-1'`,
    )
    assert.ok(
      forged.rows.every((r) => r.run_id === runId && r.model === 'fake-model'),
      'attribution from the token only (K-124)',
    )
    assert.ok(!('tokenRefusal' in a1) && JSON.stringify(a1.message).includes('alias hi'))
    const a2 = await mgw.aliasCall('anthropic', g1.modelToken, {
      ...body,
      messages: [{ role: 'user', content: 'alias two' }],
    })
    assert.ok(!('tokenRefusal' in a2) && !a2.result.ok && a2.result.refusal === 'token-budget')
    await mgw.revokeAttempt('selfcheck-att-1', 'attempt-end')
    assert.deepEqual(await mgw.verifyScopedToken(g1.modelToken, 'model'), {
      ok: false,
      refusal: 'revoked',
    })
    const g2 = await mgw.grantAttemptToken({ ...grantReq, attemptId: 'selfcheck-att-2' })
    assert.ok(g2.ok, 'permit released by revoke')
    // Reviewer independence: a reviewer call on the author's model is refused.
    const same = await mgw.call(ctx, {
      ...msg('review'),
      reviewOf: { attemptId: 'selfcheck-att-2' },
    })
    assert.ok(!same.ok && same.refusal === 'same-model')
    assert.equal(await mgw.routeIndependent('fake-model', P, P), false)
    assert.equal(await mgw.routeIndependent('other-model', P, P), true)
    const killed = await mgw.revokeRun(runId)
    assert.ok(killed.tokens >= 2)

    // Lanes: reserve at minimum quorum; a second round queues; release grants it on the next ask.
    await pool.query(`update provider_route set concurrency = 2 where id = $1`, [ROUTE])
    const deadline = new Date(Date.now() + 60_000).toISOString()
    const l1 = await mgw.reserveLanes({
      roundKey: 'sc-r1',
      runId,
      purpose: P,
      min: 1,
      max: 5,
      deadlineAt: deadline,
    })
    assert.ok('leaseId' in l1 && l1.granted === 2)
    const l2 = await mgw.reserveLanes({
      roundKey: 'sc-r2',
      runId: 'other-run',
      purpose: P,
      min: 1,
      max: 1,
      deadlineAt: deadline,
    })
    assert.ok('queued' in l2)
    if ('leaseId' in l1) mgw.releaseLanes(l1.leaseId)
    const l2b = await mgw.reserveLanes({
      roundKey: 'sc-r2',
      runId: 'other-run',
      purpose: P,
      min: 1,
      max: 1,
      deadlineAt: deadline,
    })
    assert.ok('leaseId' in l2b && l2b.granted === 1)
    if ('leaseId' in l2b) mgw.releaseLanes(l2b.leaseId)

    // Spend ceiling (account/day), counted with or without Run attribution.
    await pool.query(`update spend_ceiling set per_day = 0.001 where scope = 'account'`)
    const ceil = await mgw.call(
      { attribution: { agentId: 'sat', agentVersion: 'v1' } },
      msg('advisor'),
    )
    assert.ok(!ceil.ok && ceil.refusal === 'spend-ceiling')
    assert.ok(alerts.includes('spend|quota-exhausted'))

    // Admission view and the PH port.
    await pool.query(`update spend_ceiling set per_day = 1000000 where scope = 'account'`)
    await mgw.deriveAdmission()
    const adm = await mgw.purposeAdmission(P)
    assert.ok(adm.kind === 'content' && adm.value.admitted === true, JSON.stringify(adm))
    const admLo = await mgw.purposeAdmission(PL)
    assert.ok(admLo.kind === 'content' && admLo.value.admitted === true)
    assert.equal((await mgw.purposeAdmission('selfcheck:nope')).kind, 'absent')
    const refusals = await pool.query<{ reason: string }>(
      `select reason from v_attempt_refusals where attempt_id = 'selfcheck-att-x' order by at`,
    )
    // RefusalKind -> core/gateway names; Budget outcomes are not FailureReasons (K-012).
    assert.deepEqual(
      refusals.rows.map((r) => r.reason),
      ['content-refused', 'content-refused'],
    )
    console.log('part 2 ok')
  } finally {
    server.close()
    await pool.query(
      `delete from usage_log where ticket_id = $1 or purpose like 'selfcheck:%' or agent_id = 'sat'`,
      [TICKET],
    )
    await pool.query(`delete from pseudonym_map where ticket_id = $1`, [TICKET])
    await pool.query(`delete from pseudonym_reversal where ticket_id = $1`, [TICKET])
    await pool.query(`delete from attempt_grant where run_id = $1`, [runId])
    await pool.query(`delete from rnr_attempt_token where run_id = $1`, [runId])
    await pool.query(`delete from purpose_admission_state where purpose like 'selfcheck:%'`)
    await pool.query(`delete from purpose where name like 'selfcheck:%'`)
    await pool.query(`delete from provider_route where id = $1`, [ROUTE])
    if (ceiling.rows[0])
      await pool.query(`update spend_ceiling set per_day = $1, zone = $2 where scope = 'account'`, [
        ceiling.rows[0].per_day,
        ceiling.rows[0].zone,
      ])
    else await pool.query(`delete from spend_ceiling where scope = 'account'`)
    await pool.query(`drop schema if exists "${schema}" cascade`).catch(() => undefined)
    await pool.end()
  }
}

part1()
  .then(part2)
  .then(() => console.log('mgw selfcheck ok'))
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
