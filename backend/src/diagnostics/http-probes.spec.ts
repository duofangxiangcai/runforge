import { confluenceAuthHeader } from '../connector-credentials/connector-credential'
import { JiraHttpError } from '../relay/jira/jira-rest-client'
import {
  confluenceProbe,
  jiraProbe,
  oidcProbe,
  teiProbes,
  victoriaLogsProbe,
  type FetchFn,
} from './http-probes'

const signal = new AbortController().signal

type Reply = { status?: number; body?: unknown } | Error
interface Call {
  url: string
  init?: RequestInit
}

// Fake fetch keyed by URL; an unlisted URL answers 404.
function fake(routes: Record<string, Reply>) {
  const calls: Call[] = []
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init })
    const r = routes[url]
    if (r instanceof Error) throw r
    return new Response(JSON.stringify(r?.body ?? {}), { status: r ? (r.status ?? 200) : 404 })
  }) as unknown as FetchFn
  return { fetchFn, calls }
}

const oidcEnv = {
  OIDC_ENABLED: 'true',
  OIDC_ISSUER_URL: 'https://idp.example/realms/x',
  OIDC_CLIENT_ID: 'id',
  OIDC_CLIENT_SECRET: 'secret',
  OIDC_REDIRECT_URI: 'https://app.example/cb',
  OIDC_ALLOWED_DOMAINS: 'de.example.com:DE',
}
const DISCOVERY = 'https://idp.example/realms/x/.well-known/openid-configuration'

describe('oidcProbe', () => {
  it('is not configured unless OIDC_ENABLED=true', async () => {
    const { fetchFn } = fake({})
    expect(await oidcProbe({}, fetchFn).run(signal)).toMatchObject({ status: 'not-configured' })
  })
  it('fails listing the config problems', async () => {
    const { fetchFn } = fake({})
    const out = await oidcProbe({ OIDC_ENABLED: 'true' }, fetchFn).run(signal)
    expect(out).toMatchObject({ status: 'fail', reason: expect.stringContaining('OIDC_CLIENT_ID') })
  })
  it('is ok when the issuer matches, tolerating a trailing slash on one side', async () => {
    const { fetchFn, calls } = fake({
      [DISCOVERY]: { body: { issuer: 'https://idp.example/realms/x/' } },
    })
    const out = await oidcProbe(oidcEnv, fetchFn).run(signal)
    expect(out).toMatchObject({
      status: 'ok',
      reason: expect.stringContaining('client secret not verified'),
    })
    expect(calls[0].init?.signal).toBe(signal)
  })
  it('fails when the issuer differs', async () => {
    const { fetchFn } = fake({ [DISCOVERY]: { body: { issuer: 'https://other.example' } } })
    expect(await oidcProbe(oidcEnv, fetchFn).run(signal)).toMatchObject({ status: 'fail' })
  })
  it('fails when the fetch rejects', async () => {
    const { fetchFn } = fake({ [DISCOVERY]: new Error('connect ECONNREFUSED') })
    expect(await oidcProbe(oidcEnv, fetchFn).run(signal)).toMatchObject({
      status: 'fail',
      reason: 'connect ECONNREFUSED',
    })
  })
})

describe('teiProbes', () => {
  const EMB = 'http://tei:8080'
  it('is not configured without KB_EMBEDDER_URL', async () => {
    const [p] = teiProbes({}, fake({}).fetchFn)
    expect(p.id).toBe('tei.embedder')
    expect(await p.run(signal)).toMatchObject({
      status: 'not-configured',
      hint: 'KB runs on the mock embedder',
    })
  })
  it('is ok with the model id from /info', async () => {
    const { fetchFn, calls } = fake({
      [`${EMB}/health`]: {},
      [`${EMB}/info`]: { body: { model_id: 'intfloat/multilingual-e5-large' } },
    })
    const [p] = teiProbes({ KB_EMBEDDER_URL: `${EMB}/` }, fetchFn)
    expect(await p.run(signal)).toMatchObject({
      status: 'ok',
      reason: expect.stringContaining('intfloat/multilingual-e5-large'),
    })
    expect(calls.every((c) => c.init?.signal === signal)).toBe(true)
  })
  it('warns when /info is 404', async () => {
    const { fetchFn } = fake({ [`${EMB}/health`]: {} })
    const [p] = teiProbes({ KB_EMBEDDER_URL: EMB }, fetchFn)
    expect(await p.run(signal)).toMatchObject({ status: 'warn' })
  })
  it('fails when /health is 503', async () => {
    const { fetchFn } = fake({ [`${EMB}/health`]: { status: 503 } })
    const [p] = teiProbes({ KB_EMBEDDER_URL: EMB }, fetchFn)
    expect(await p.run(signal)).toMatchObject({ status: 'fail' })
  })
  it('adds the reranker only when its URL is set and rerank is not switched off', async () => {
    const { fetchFn } = fake({ 'http://rr:80/health': {} })
    const env = { KB_EMBEDDER_URL: EMB, KB_RERANKER_URL: 'http://rr:80' }
    expect(teiProbes(env, fetchFn).map((p) => p.id)).toEqual(['tei.embedder', 'tei.reranker'])
    for (const e of [{ ...env, KB_RERANK_ENABLED: 'Off' }, { KB_EMBEDDER_URL: EMB }]) {
      const rr = teiProbes(e, fetchFn)[1]
      expect(rr.id).toBe('tei.reranker')
      expect(await rr.run(signal)).toMatchObject({ status: 'not-configured' })
    }
    const rr = teiProbes(env, fetchFn)[1]
    expect(await rr.run(signal)).toMatchObject({ status: 'ok' })
  })
})

describe('victoriaLogsProbe', () => {
  it('is not configured while the log system is off', async () => {
    expect(await victoriaLogsProbe({}, fake({}).fetchFn).run(signal)).toMatchObject({
      status: 'not-configured',
    })
  })
  it('is ok when /health answers 200', async () => {
    const { fetchFn, calls } = fake({ 'http://vl:9428/health': {} })
    const env = { LOG_SYSTEM_ENABLED: 'true', LOG_VICTORIALOGS_URL: 'http://vl:9428/' }
    expect(await victoriaLogsProbe(env, fetchFn).run(signal)).toMatchObject({ status: 'ok' })
    expect(calls[0].init?.signal).toBe(signal)
  })
})

describe('confluenceProbe', () => {
  const env = { KB_CONFLUENCE_BASE_URL: 'https://wiki.example/', KB_CONFLUENCE_TOKEN: 'T' }
  const URL_ = 'https://wiki.example/wiki/rest/api/space?limit=1'
  it('is not configured when unset', async () => {
    expect(await confluenceProbe({}, fake({}).fetchFn).run(signal)).toMatchObject({
      status: 'not-configured',
    })
  })
  it('is ok on 200', async () => {
    const { fetchFn, calls } = fake({ [URL_]: {} })
    expect(await confluenceProbe(env, fetchFn).run(signal)).toMatchObject({ status: 'ok' })
    expect(calls[0].init?.headers).toEqual({ Authorization: confluenceAuthHeader('T') })
    expect(calls[0].init?.signal).toBe(signal)
  })
  it('fails on 401', async () => {
    const { fetchFn } = fake({ [URL_]: { status: 401 } })
    expect(await confluenceProbe(env, fetchFn).run(signal)).toMatchObject({ status: 'fail' })
  })
})

describe('jiraProbe', () => {
  const env = { JIRA_BASE_URL: 'https://x.atlassian.net/', JIRA_PROJECT_KEYS: 'WB' }
  const STATUS = 'https://x.atlassian.net/status'
  it('is not configured without a Jira config', async () => {
    expect(await jiraProbe({}, null, fake({}).fetchFn).run(signal)).toMatchObject({
      status: 'not-configured',
    })
  })
  it('fails with the thrown message on a malformed project key', async () => {
    const out = await jiraProbe(
      { ...env, JIRA_PROJECT_KEYS: 'wb, 1bad' },
      null,
      fake({}).fetchFn,
    ).run(signal)
    expect(out).toMatchObject({ status: 'fail', reason: expect.stringContaining('1BAD') })
  })
  it('warns when reachable but the Admin has no stored token', async () => {
    const { fetchFn, calls } = fake({ [STATUS]: {} })
    expect(await jiraProbe(env, null, fetchFn).run(signal)).toMatchObject({
      status: 'warn',
      reason: 'reachable; no usable Jira token is stored for you, so no credential was proved',
    })
    expect(calls[0].init?.signal).toBe(signal)
  })
  it('is ok as the authenticated user', async () => {
    const { fetchFn } = fake({ [STATUS]: {} })
    expect(await jiraProbe(env, async () => 'Jane', fetchFn).run(signal)).toMatchObject({
      status: 'ok',
      reason: 'authenticated as Jane',
    })
  })
  it('fails when myself rejects', async () => {
    const { fetchFn } = fake({ [STATUS]: {} })
    const myself = async () => {
      throw new Error('Jira 401')
    }
    expect(await jiraProbe(env, myself, fetchFn).run(signal)).toMatchObject({ status: 'fail' })
  })
  it('treats any HTTP answer from /status as reachable', async () => {
    const { fetchFn } = fake({ [STATUS]: { status: 401 } })
    expect(await jiraProbe(env, async () => 'Jane', fetchFn).run(signal)).toMatchObject({
      status: 'ok',
    })
  })
  it('keeps the response body out of the myself failure', async () => {
    const { fetchFn } = fake({ [STATUS]: {} })
    const myself = async () => {
      throw new JiraHttpError(401, 'GET /rest/api/3/myself: 401 SECRETMARKER proxy page')
    }
    const out = (await jiraProbe(env, myself, fetchFn).run(signal)) as { reason: string }
    expect(out.reason).toBe('/myself returned 401')
    expect(out.reason).not.toContain('SECRETMARKER')
  })
  it('fails when /status cannot be fetched', async () => {
    const { fetchFn } = fake({ [STATUS]: new Error('ECONNREFUSED') })
    expect(await jiraProbe(env, null, fetchFn).run(signal)).toMatchObject({ status: 'fail' })
  })
})

describe('non-JSON answers', () => {
  const html = (url: string): FetchFn =>
    (async (u: string) =>
      u === url
        ? new Response('<!DOCTYPE html>SECRETMARKER', { status: 200 })
        : new Response('{}', { status: 200 })) as unknown as FetchFn
  it('does not quote the body when /info is not JSON', async () => {
    const [p] = teiProbes({ KB_EMBEDDER_URL: 'http://tei:8080' }, html('http://tei:8080/info'))
    expect(await p.run(signal)).toEqual({ status: 'warn', reason: '/info did not return JSON' })
  })
  it('does not quote the body when discovery is not JSON', async () => {
    const out = await oidcProbe({ ...oidcEnv }, html(DISCOVERY)).run(signal)
    expect(out).toEqual({ status: 'fail', reason: 'discovery did not return JSON' })
  })
})
