import { Body, Controller, INestApplication, Post } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { Test } from '@nestjs/testing'
import { request as httpRequest } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import {
  configureApp,
  configureLifecycle,
  MODEL_BRIDGE_MAX_BYTES,
  WIKI_EVENT_MAX_BYTES,
} from './bootstrap'
import { MODEL_GATEWAY_MAX_BYTES } from './core/ai-provider'
import { ModelBridgeController } from './core/model-bridge/model-bridge.controller'
import { WikiEventService } from './core/kb/write/wiki-event.service'
import type { EventFinding, WikiPageEvent } from './core/kb/write/write-shapes'
import { IntegrationSettings } from './core/settings/integration-settings'
import { KbEventsController } from './kb-api/kb-events.controller'

// The wiki webhook of D7 (WP-39.6) over REAL HTTP, wired by the same `configureApp` production uses.
// Two things about this route can only be seen from outside the controller class, and both were wrong
// before this file existed:
//
//   * the STATUS. `@Post` with no `@HttpCode` answers 201, while the plan
//     (`docs/plans/wp-39.6-write-gate.md:409`) and the design record
//     (`docs/superpowers/specs/2026-09-09-kb-write-gate-design.md:208`) both state 202. 202 is the
//     honest code here: the handler answers BEFORE the sweep and deliberately keeps the findings out
//     of the response, because the event checks are "the backstop and not the gate"
//     (know-knowledge-and-context-architecture.md:645) and the platform is not their audience.
//   * the BODY LIMIT. A GitLab `wiki_page` delivery carries the page CONTENT, and Nest's json parser
//     defaults to 100 KB, so a delivery for a large page was refused with a 413 before the receiver
//     ever ran. The re-index and the two cache invalidations of the event scenario
//     (`:651-656`) then silently did not happen for exactly the pages most likely to matter, and the
//     bypass check never saw the edit at all.
//
// Both are asserted through a real request rather than through routing metadata, for the reason
// `harness/artifact/artifact-http.spec.ts` gives about the same pair of questions: metadata is where
// the mistake would be made, so reading it back would only restate the mistake.

const SECRET = 'the-kb-wiki-webhook-secret'

// Spelled out rather than composed from the exported route constants, deliberately: this is the URL
// the hook in GitLab is configured with, so it is a public address and not an implementation detail,
// and a literal is what fails when it moves.
const WIKI = '/api/kb/events/wiki'

// Each request on its OWN connection, the trap `artifact-http.spec.ts` documents: a 413 is answered
// without draining the request body and the connection is closed, so a pooled client sends the next
// request onto a socket the server has already finished with and the FOLLOWING test fails with a
// socket error instead of its own assertion.
async function req(
  url: string,
  init: { method: string; headers?: Record<string, string>; body?: string | Buffer },
): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const r = httpRequest(
      url,
      { method: init.method, headers: init.headers, agent: false },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('end', () =>
          resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }),
        )
      },
    )
    r.on('error', reject)
    if (init.body !== undefined) r.write(init.body)
    r.end()
  })
}

// A delivery trimmed to the fields the endpoint reads, plus the one field it never reads: the page
// content, which is what makes a real delivery large.
function delivery(content = 'A short page.'): string {
  return JSON.stringify({
    object_kind: 'wiki_page',
    project: { path_with_namespace: 'workbench-demo/general-wiki' },
    object_attributes: {
      slug: 'guidelines/node',
      title: 'Node',
      action: 'update',
      message: 'docs(wiki): update the node guideline',
      content,
    },
  })
}

// A second, ordinary route, here for the same reason `artifact-http.spec.ts` carries one: it proves
// the limit was raised for ONE endpoint and not for the application. A global raise would widen the
// memory-exhaustion surface of every human-facing route (`core/http/bounded-body.ts` states why).
@Controller('probe')
class ProbeController {
  @Post()
  echo(@Body() body: unknown): { size: number } {
    return { size: JSON.stringify(body).length }
  }
}

describe('the wiki event route over real HTTP', () => {
  let app: INestApplication
  let base: string
  let handled: WikiPageEvent[]

  const json = (token?: string): Record<string, string> => ({
    'content-type': 'application/json',
    ...(token === undefined ? {} : { 'x-gitlab-token': token }),
  })

  beforeAll(async () => {
    handled = []
    const moduleRef = await Test.createTestingModule({
      controllers: [KbEventsController, ProbeController],
      providers: [
        {
          provide: WikiEventService,
          useValue: {
            handle: (event: WikiPageEvent): Promise<EventFinding[]> => {
              handled.push(event)
              return Promise.resolve([])
            },
          },
        },
        {
          provide: IntegrationSettings,
          useValue: new IntegrationSettings([], { KB_WIKI_WEBHOOK_SECRET: SECRET }),
        },
      ],
    }).compile()
    app = moduleRef.createNestApplication()
    // The production wiring, verbatim. Anything this function stops doing, these tests stop seeing.
    configureApp(app)
    await app.listen(0)
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await app.close()
  })

  it('answers 202 Accepted, the code the plan and the design record both state', async () => {
    const res = await req(`${base}${WIKI}`, {
      method: 'POST',
      headers: json(SECRET),
      body: delivery(),
    })
    expect({ status: res.status, body: res.text }).toEqual({
      status: 202,
      body: JSON.stringify({ accepted: true }),
    })
  })

  it('accepts a delivery whose page content is past the framework 100 KB default', async () => {
    const body = delivery('# Node\n\n'.concat('Prose about the node guideline. '.repeat(7_000)))
    expect(body.length).toBeGreaterThan(100 * 1024)
    const res = await req(`${base}${WIKI}`, { method: 'POST', headers: json(SECRET), body })
    expect(res.status).toBe(202)
    // The event reached the service, so the body arrived PARSED and not as raw text, and the content
    // that made it large is still not read: the landed page is read from the store instead.
    //
    // `.md`, not the bare slug the delivery carries. A page is addressed by its FILE PATH in the
    // wiki's git repository, which is what `wiki-page-path.ts` exists to spell in one place — a page
    // looked up under its bare slug matches no stored id, so `memory` would classify as L5 instead
    // of the L1/L2 that `UC-KNOW-12` forces a human confirmation for. That module and the
    // controller's `wikiPagePath(slug, format)` call both landed in `cb8cdb7a`, and this assertion
    // was left behind on the older spelling.
    const event = handled[handled.length - 1]
    expect(event.page).toBe('guidelines/node.md')
    expect(JSON.stringify(event)).not.toContain('Prose about the node guideline')
  })

  it('still answers 401 for a large delivery with no secret, so the token check stays first', async () => {
    const before = handled.length
    const body = delivery('x'.repeat(200 * 1024))
    const res = await req(`${base}${WIKI}`, { method: 'POST', headers: json(), body })
    expect(res.status).toBe(401)
    expect(handled).toHaveLength(before)
  })

  it('refuses a delivery past the declared limit with a 413, and triggers nothing', async () => {
    const before = handled.length
    const res = await req(`${base}${WIKI}`, {
      method: 'POST',
      headers: json(SECRET),
      body: delivery('y'.repeat(WIKI_EVENT_MAX_BYTES)),
    })
    expect(res.status).toBe(413)
    // The message, and not only the status: a 413 from the framework's own 100 KB default reads the
    // same from outside, so a status-only assertion would stay green if this reader never claimed the
    // route at all. This says the DECLARED limit is the one in force.
    expect(JSON.parse(res.text)).toEqual({
      statusCode: 413,
      error: 'Payload Too Large',
      message: `wiki event payload exceeds ${WIKI_EVENT_MAX_BYTES} bytes`,
    })
    expect(handled).toHaveLength(before)
  })

  it('refuses a body it cannot read with a 400, after the token check', async () => {
    const before = handled.length
    const res = await req(`${base}${WIKI}`, {
      method: 'POST',
      headers: json(SECRET),
      body: '{ not json',
    })
    expect(res.status).toBe(400)
    expect(handled).toHaveLength(before)
  })

  // The reader claims only what body-parser itself would claim. A delivery under another content type
  // is therefore not read here at all, which the controller then answers as a payload naming no page:
  // the raised limit belongs to the JSON deliveries GitLab sends, and nothing else inherits it.
  it('does not claim a delivery under another content type', async () => {
    const before = handled.length
    const res = await req(`${base}${WIKI}`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'x-gitlab-token': SECRET },
      body: delivery(),
    })
    expect(res.status).toBe(400)
    expect(handled).toHaveLength(before)
  })

  // Express matches routes case-insensitively, so a mixed-case spelling reaches the controller; it
  // must reach this reader too, or that one URL shape is back on the 100 KB limit.
  it('claims a mixed-case spelling of the route, which the controller serves as well', async () => {
    const body = delivery('Prose. '.repeat(20_000))
    expect(body.length).toBeGreaterThan(100 * 1024)
    const res = await req(`${base}${WIKI.toUpperCase()}`, {
      method: 'POST',
      headers: json(SECRET),
      body,
    })
    expect(res.status).toBe(202)
  })

  // The reader parses raw bytes; a compressed delivery is left to the framework parser, which
  // inflates it, instead of being misread here as a payload naming no page.
  it('leaves a content-encoded delivery to the framework parser', async () => {
    const before = handled.length
    const res = await req(`${base}${WIKI}`, {
      method: 'POST',
      headers: { ...json(SECRET), 'content-encoding': 'gzip' },
      body: gzipSync(delivery()),
    })
    expect(res.status).toBe(202)
    expect(handled).toHaveLength(before + 1)
  })

  it('leaves every other route on the framework default', async () => {
    const res = await req(`${base}/api/probe`, {
      method: 'POST',
      headers: json(),
      body: JSON.stringify({ pad: 'z'.repeat(120_000) }),
    })
    expect(res.status).toBe(413)
  })
})

// One panel lane through the model bridge is ~150 KB of prompt; the framework default refused every
// lane with a 413 (sandbox, ticket 131, 2026-10-12).
describe('the model bridge route over real HTTP', () => {
  let app: INestApplication
  let base: string
  const BRIDGE = '/api/model-bridge/v1/chat/completions'
  const lane = (pad: number) =>
    JSON.stringify({
      model: 'sonnet',
      stream: true,
      messages: [{ role: 'user', content: 'x'.repeat(pad) }],
    })

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [ModelBridgeController],
      // No bridge token configured: every call that reaches the controller is a 401.
      providers: [{ provide: ConfigService, useValue: { get: () => undefined } }],
    }).compile()
    app = moduleRef.createNestApplication()
    configureApp(app)
    await app.listen(0)
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await app.close()
  })

  it('reads a lane past the framework 100 KB default, and the bearer check still answers', async () => {
    const res = await req(`${base}${BRIDGE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: lane(300 * 1024),
    })
    expect(res.status).toBe(401)
  })

  it('refuses a body past the declared limit with its own 413', async () => {
    const res = await req(`${base}${BRIDGE}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: lane(MODEL_BRIDGE_MAX_BYTES),
    })
    expect(res.status).toBe(413)
    expect(JSON.parse(res.text)).toMatchObject({
      message: `model bridge request exceeds ${MODEL_BRIDGE_MAX_BYTES} bytes`,
    })
  })
})

// The model gateway's two routes (core/ai-provider, design P§3.2): a claude-code turn carries the
// whole context, so 8 MiB, read BEFORE the controller's token check. A stub controller on the same
// paths stands in for `ModelGatewayController`, whose own spec pins the token check.
@Controller('ai/v1')
class GatewayStubController {
  @Post('chat/completions')
  chat(@Body() body: unknown): { size: number } {
    return { size: JSON.stringify(body).length }
  }

  @Post('messages')
  messages(@Body() body: unknown): { size: number } {
    return { size: JSON.stringify(body).length }
  }

  @Post('messages/count_tokens')
  countTokens(@Body() body: unknown): { size: number } {
    return { size: JSON.stringify(body).length }
  }
}

describe('the model gateway routes over real HTTP', () => {
  let app: INestApplication
  let base: string
  const body = (pad: number) => `{"model":"x","messages":[],"pad":"${'a'.repeat(pad)}"}`
  const post = (path: string, text: string) =>
    req(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: text,
    })

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [GatewayStubController, ProbeController],
    }).compile()
    app = moduleRef.createNestApplication({ logger: false })
    configureApp(app)
    await app.listen(0)
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await app.close()
  })

  it('reads a body just under 8 MiB on both paths', async () => {
    for (const path of [
      '/api/ai/v1/chat/completions',
      '/api/ai/v1/messages?beta=true',
      '/api/ai/v1/messages/count_tokens',
    ]) {
      const res = await post(path, body(MODEL_GATEWAY_MAX_BYTES - 100))
      expect({ path, status: res.status }).toEqual({ path, status: 201 })
    }
  })

  it('refuses 9 MiB with a 413 before any controller runs', async () => {
    const res = await post('/api/ai/v1/chat/completions', body(9 * 1024 * 1024))
    expect(res.status).toBe(413)
    expect(JSON.parse(res.text)).toMatchObject({
      message: `model gateway request exceeds ${MODEL_GATEWAY_MAX_BYTES} bytes`,
    })
  })

  it('reads an unparseable body as empty, so the token check still answers first', async () => {
    const res = await post('/api/ai/v1/messages', '{not json')
    expect(JSON.parse(res.text)).toEqual({ size: 2 })
  })

  it('leaves every other route on the framework default', async () => {
    expect((await post('/api/probe', body(200 * 1024))).status).toBe(413)
  })
})

// An advisor run's Pod (advisors/runtime/pod): Claude Code resends the whole conversation on every
// turn, so its messages and MCP routes take the gateway's 8 MiB. A stub stands in for
// `AdvisorPodController`, whose own spec pins the bearer check.
@Controller('advisors/llm/:runId')
class AdvisorPodStubController {
  @Post('v1/messages')
  messages(@Body() body: unknown): { size: number } {
    return { size: JSON.stringify(body).length }
  }

  @Post('mcp')
  mcp(@Body() body: unknown): { size: number } {
    return { size: JSON.stringify(body).length }
  }

  @Post('report')
  report(@Body() body: unknown): { size: number } {
    return { size: JSON.stringify(body).length }
  }
}

describe('the advisor Pod routes over real HTTP', () => {
  let app: INestApplication
  let base: string
  const body = (pad: number) => `{"model":"x","messages":[],"pad":"${'a'.repeat(pad)}"}`
  const post = (path: string, text: string) =>
    req(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: text,
    })

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [AdvisorPodStubController],
    }).compile()
    app = moduleRef.createNestApplication({ logger: false })
    configureApp(app)
    await app.listen(0)
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await app.close()
  })

  it('reads a body past the framework 100 KB default on messages and mcp', async () => {
    for (const path of ['/api/advisors/llm/7/v1/messages', '/api/advisors/llm/7/mcp']) {
      const res = await post(path, body(2 * 1024 * 1024))
      expect({ path, status: res.status }).toEqual({ path, status: 201 })
    }
  })

  it('refuses 9 MiB with its own 413', async () => {
    const res = await post('/api/advisors/llm/7/v1/messages', body(9 * 1024 * 1024))
    expect(res.status).toBe(413)
    expect(JSON.parse(res.text)).toMatchObject({
      message: `advisor run request exceeds ${MODEL_GATEWAY_MAX_BYTES} bytes`,
    })
  })

  it('leaves the other Pod routes on the framework default', async () => {
    expect((await post('/api/advisors/llm/7/report', body(200 * 1024))).status).toBe(413)
  })
})

// Without Nest's shutdown hooks a SIGTERM (a Pod being stopped) ends the process without running
// any `onApplicationShutdown`/`onModuleDestroy`, so timers, pools and child processes are never
// released. The listener is observed, not fired: Nest's handler re-raises the signal on the process.
describe('configureLifecycle', () => {
  it('subscribes the application to SIGTERM so the shutdown hooks run', async () => {
    const moduleRef = await Test.createTestingModule({}).compile()
    const app = moduleRef.createNestApplication({ logger: false })
    const before = process.listenerCount('SIGTERM')
    configureLifecycle(app)
    expect(process.listenerCount('SIGTERM')).toBe(before + 1)
    await app.close()
    expect(process.listenerCount('SIGTERM')).toBe(before)
  })

  // Without a list Nest traps every signal it knows (SIGHUP, SIGUSR2, ...), and its handler then
  // shuts the whole process down on a signal that only asked for a reload or a diagnostic dump.
  it('traps only SIGTERM and SIGINT', async () => {
    const moduleRef = await Test.createTestingModule({}).compile()
    const app = moduleRef.createNestApplication({ logger: false })
    const signals = ['SIGINT', 'SIGHUP', 'SIGUSR2', 'SIGQUIT'] as const
    const before = signals.map((s) => process.listenerCount(s))
    configureLifecycle(app)
    const after = signals.map((s) => process.listenerCount(s))
    await app.close()
    expect(after).toEqual([before[0] + 1, before[1], before[2], before[3]])
  })
})
