import { BadRequestException, Logger, UnauthorizedException } from '@nestjs/common'
import { ConfigService } from '@nestjs/config'
import { Test } from '@nestjs/testing'
import { WikiEventService } from '../core/kb/write/wiki-event.service'
import type { EventFinding, WikiPageEvent } from '../core/kb/write/write-shapes'
import { IntegrationSettings } from '../core/settings/integration-settings'
import { KbEventsController } from './kb-events.controller'

// The webhook that drives D7's second run of `UC-KNOW-22`. Two properties are asserted here and
// nothing else is: nothing happens without the shared secret, and the platform gets its answer before
// the sweep runs. The checks themselves are `event-checks.spec.ts` and `wiki-event.service.spec.ts`.
//
// The two properties this file structurally CANNOT see are in `bootstrap.spec.ts`, over real HTTP: the
// status the route answers with, 202 rather than the 201 a bare `@Post` produced, and the body limit
// it is served under, which the 100 KB framework default silently made a 413 for exactly the large
// pages the backstop exists for. Calling the method directly is blind to both, which is why neither
// was noticed here.

const SECRET = 'the-kb-wiki-webhook-secret'

// The page version's commit sha, as GitLab spells it on a wiki page event: `object_attributes.
// version_id`. It is in the DEFAULT delivery and not only in one case on purpose, because every real
// delivery carries it, and a fixture that omitted it is what let the field go unread.
const VERSION_ID = '4d9f1c2b8a7e6d5c4b3a29180f7e6d5c4b3a2918'

// A GitLab wiki page event, trimmed to the fields this endpoint reads. The real payload also carries
// the page content, which this endpoint deliberately never touches: the store is where the landed page
// is read from, and trusting a webhook body for the page it claims to describe would let the sender
// decide what the backstop checks.
function delivery(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    object_kind: 'wiki_page',
    project: { path_with_namespace: 'workbench-demo/general-wiki' },
    object_attributes: {
      slug: 'guidelines/node',
      format: 'markdown',
      title: 'Node',
      action: 'update',
      message: 'docs(wiki): update the node guideline',
      version_id: VERSION_ID,
    },
    ...over,
  }
}

function make(
  secrets: Record<string, string | undefined> = { KB_WIKI_WEBHOOK_SECRET: SECRET },
  handleImpl?: (event: WikiPageEvent) => Promise<EventFinding[]>,
) {
  const handled: WikiPageEvent[] = []
  const settings = new IntegrationSettings([], secrets)
  const ctrl = new KbEventsController(
    {
      // Recorded synchronously, before the promise, so the assertions do not depend on microtask
      // ordering: the controller answers the platform before this resolves, on purpose.
      handle: (event: WikiPageEvent) => {
        handled.push(event)
        return handleImpl ? handleImpl(event) : Promise.resolve([])
      },
    } as never,
    settings,
  )
  return { ctrl, handled, settings }
}

describe('KbEventsController, the shared secret', () => {
  // THE HOLE THESE CLOSE: this endpoint drives a store re-index and two cache invalidations on every
  // call, so an unauthenticated one is a free lever on the knowledge base for anybody who can reach
  // the port. `verifyGitlabWebhookToken` is deny-by-default (`core/gitlab/webhook-auth.ts:9-22`), and
  // the third case is the one that matters most: a half-configured deployment must be a closed door,
  // not an open one.
  it('rejects a request with no token, and nothing is triggered', () => {
    const { ctrl, handled } = make()
    expect(() => ctrl.wiki(delivery())).toThrow(UnauthorizedException)
    expect(handled).toEqual([])
  })

  it('rejects a wrong token, and nothing is triggered', () => {
    const { ctrl, handled } = make()
    expect(() => ctrl.wiki(delivery(), 'wrong')).toThrow(UnauthorizedException)
    expect(handled).toEqual([])
  })

  it('rejects every token when no secret is configured (deny by default)', () => {
    const { ctrl, handled } = make({})
    expect(() => ctrl.wiki(delivery(), 'anything')).toThrow(UnauthorizedException)
    expect(() => ctrl.wiki(delivery(), '')).toThrow(UnauthorizedException)
    expect(handled).toEqual([])
  })

  // A catalogued integration setting: a secret set or unset on the settings page applies to the next
  // delivery, without a restart.
  it('requires the secret set on the settings page from the next request on, and refuses once it is unset', () => {
    const { ctrl, handled, settings } = make()
    const row = (value: string) => ({
      key: 'KB_WIKI_WEBHOOK_SECRET' as const,
      value,
      updatedAt: '2026-10-21T00:00:00.000Z',
      updatedBy: 'admin',
    })
    settings.apply(row('the-page-secret'))
    expect(() => ctrl.wiki(delivery(), SECRET)).toThrow(UnauthorizedException)
    expect(ctrl.wiki(delivery(), 'the-page-secret')).toEqual({ accepted: true })
    settings.apply(row(''))
    expect(() => ctrl.wiki(delivery(), 'the-page-secret')).toThrow(UnauthorizedException)
    expect(() => ctrl.wiki(delivery(), '')).toThrow(UnauthorizedException)
    expect(handled).toHaveLength(1)
  })

  // The same, through Nest's injection: the secret comes from IntegrationSettings, never from the
  // ConfigService snapshot of the environment.
  it('is wired to the integration settings, not to the environment snapshot', async () => {
    const settings = new IntegrationSettings([], { KB_WIKI_WEBHOOK_SECRET: SECRET })
    const moduleRef = await Test.createTestingModule({
      controllers: [KbEventsController],
      providers: [
        { provide: WikiEventService, useValue: { handle: () => Promise.resolve([]) } },
        { provide: ConfigService, useValue: { get: () => SECRET } },
        { provide: IntegrationSettings, useValue: settings },
      ],
    }).compile()
    const ctrl = moduleRef.get(KbEventsController)
    settings.apply({
      key: 'KB_WIKI_WEBHOOK_SECRET',
      value: 'the-page-secret',
      updatedAt: '2026-10-21T00:00:00.000Z',
      updatedBy: 'admin',
    })
    expect(() => ctrl.wiki(delivery(), SECRET)).toThrow(UnauthorizedException)
    expect(ctrl.wiki(delivery(), 'the-page-secret')).toEqual({ accepted: true })
  })

  // Its own secret, so a leak on one side does not implicate the other. The workflow controller makes
  // the same choice between its three senders (`workflow-webhook.controller.ts:41,69,109`).
  it('does not accept the workflow webhook secret', () => {
    const { ctrl, handled } = make({ WORKFLOW_WEBHOOK_SECRET: 'the-workflow-secret' })
    expect(() => ctrl.wiki(delivery(), 'the-workflow-secret')).toThrow(UnauthorizedException)
    expect(handled).toEqual([])
  })
})

describe('KbEventsController, a valid delivery', () => {
  // The expectation names `commit` because a real delivery names a version. THE HOLE THIS CLOSES:
  // the parser filled four fields and never the page version sha, so `WikiPageEvent.commit` was
  // undefined for every delivery there is, the branch that prints it (`event-checks.ts`'s
  // `bypassFinding`) was dead in production, and the bypass report was missing the one datum an
  // operator can act on. The old expectation was not wrong about what the code did, it was wrong
  // about what a delivery carries: the fixture had no `version_id`, so a full-shape assertion could
  // pass over a field never read.
  it('accepts it and hands the parsed event to the service exactly once', () => {
    const { ctrl, handled } = make()
    expect(ctrl.wiki(delivery(), SECRET)).toEqual({ accepted: true })
    expect(handled).toEqual([
      {
        wiki: 'workbench-demo/general-wiki',
        page: 'guidelines/node.md',
        kind: 'update',
        commit: VERSION_ID,
        message: 'docs(wiki): update the node guideline',
      },
    ])
  })

  // Asserted on its own as well as inside the shape above, because this is the field the bypass
  // finding quotes: "the page says what to look at, the commit says what to look at it in"
  // (`event-checks.ts`'s `bypassFinding`). A report that names a page and no commit sends the
  // operator hunting through a wiki history for the edit it is talking about.
  it('carries the page version sha the delivery names', () => {
    const { ctrl, handled } = make()
    ctrl.wiki(delivery(), SECRET)
    expect(handled[0].commit).toBe(VERSION_ID)
  })

  // The slug NAMES the page and is not the path the store keys one by: a page is its file in the
  // wiki's git repository (`wiki-page-path.ts`). This assertion is the boundary half of that one
  // decision — a backstop that looked a page up under its bare slug would find nothing, and a page
  // it cannot read is a page it cannot report on, which reads exactly like a clean edit.
  it('keys the page by its file in the wiki repository and not by its slug', () => {
    const { ctrl, handled } = make()
    ctrl.wiki(delivery(), SECRET)
    expect(handled[0].page).toBe('guidelines/node.md')
  })

  it("follows the page format the delivery names, since it decides the file's extension", () => {
    const { ctrl, handled } = make()
    ctrl.wiki(delivery({ object_attributes: { slug: 'legacy/page', format: 'rdoc' } }), SECRET)
    expect(handled[0].page).toBe('legacy/page.rdoc')
  })

  // Degrades to markdown rather than to no page: every page this index holds is markdown, so the
  // default names the right file for every page the store can answer for.
  it.each([
    ['an absent format', { slug: 'guidelines/node' }],
    ['a wrong-typed format', { slug: 'guidelines/node', format: 7 }],
    ['a format nobody has heard of', { slug: 'guidelines/node', format: 'textile' }],
  ])('degrades %s to markdown', (_case, attributes) => {
    const { ctrl, handled } = make()
    ctrl.wiki(delivery({ object_attributes: attributes }), SECRET)
    expect(handled[0].page).toBe('guidelines/node.md')
  })

  it.each([
    ['create', 'create'],
    ['update', 'update'],
    ['delete', 'delete'],
  ])('passes the %s action through', (action, kind) => {
    const { ctrl, handled } = make()
    ctrl.wiki(delivery({ object_attributes: { slug: 'p', action } }), SECRET)
    expect(handled[0].kind).toBe(kind)
  })

  // The findings are deliberately NOT in the response. The platform is not the audience for them: it
  // is a webhook sender that discards the body and disables a hook that answers slowly.
  it('answers before the sweep finishes, so the hook is never auto-disabled', () => {
    // A promise that never settles: if the handler awaited it, this test would time out.
    const { ctrl, handled } = make(undefined, () => new Promise<EventFinding[]>(() => undefined))
    expect(ctrl.wiki(delivery(), SECRET)).toEqual({ accepted: true })
    expect(handled).toHaveLength(1)
  })

  // Logged at error level with the stack: a sweep that fails before the service's audit row is
  // written leaves this line as its only trace.
  it('never lets a failing sweep reach the response, and logs it as an error', async () => {
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
    try {
      const { ctrl } = make(undefined, () => Promise.reject(new Error('the store is down')))
      expect(ctrl.wiki(delivery(), SECRET)).toEqual({ accepted: true })
      // Two turns, so the rejection and the attached catch have both run.
      await Promise.resolve()
      await Promise.resolve()
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining('the store is down'),
        expect.stringContaining('Error: the store is down'),
      )
    } finally {
      error.mockRestore()
    }
  })
})

describe('KbEventsController, a payload it cannot fully parse', () => {
  // Degrade rather than reject, for the reason the workflow controller gives at
  // `workflow-webhook.controller.ts:47-50`: a rejected delivery costs an EVENT, and an event is the
  // only sight this side gets of a raw edit. An unparseable action still has to reach the service.
  it.each([
    ['an unknown action', 'renamed'],
    ['an absent action', undefined],
    ['an action of the wrong type', 7],
  ])('degrades %s to an update, which is the reading that checks the page', (_case, action) => {
    const { ctrl, handled } = make()
    ctrl.wiki(delivery({ object_attributes: { slug: 'guidelines/node', action } }), SECRET)
    expect(handled[0].kind).toBe('update')
  })

  it('falls back to the title when the slug is absent', () => {
    const { ctrl, handled } = make()
    ctrl.wiki(delivery({ object_attributes: { title: 'Node', action: 'update' } }), SECRET)
    expect(handled[0].page).toBe('Node.md')
  })

  it('carries no message when the payload holds none', () => {
    const { ctrl, handled } = make()
    ctrl.wiki(delivery({ object_attributes: { slug: 'guidelines/node' } }), SECRET)
    expect(handled[0].message).toBeUndefined()
  })

  // The version degrades exactly as the message does, and for the same reason: an event this side can
  // only half read is still the only sight of a raw edit there is. The finding then names the page
  // without a commit, which is one datum poorer and never wrong.
  it('carries no commit when the payload names no version, and the rest of the event survives', () => {
    const { ctrl, handled } = make()
    ctrl.wiki(
      delivery({
        object_attributes: { slug: 'guidelines/node', action: 'delete', message: 'a message' },
      }),
      SECRET,
    )
    expect(handled[0].commit).toBeUndefined()
    expect(handled[0]).toEqual({
      wiki: 'workbench-demo/general-wiki',
      page: 'guidelines/node.md',
      kind: 'delete',
      message: 'a message',
    })
  })

  it('degrades a wrong-typed version_id rather than rejecting the delivery', () => {
    const { ctrl, handled } = make()
    ctrl.wiki(
      delivery({ object_attributes: { slug: 'guidelines/node', version_id: { sha: 'abc' } } }),
      SECRET,
    )
    expect(handled).toHaveLength(1)
    expect(handled[0].commit).toBeUndefined()
    expect(handled[0].page).toBe('guidelines/node.md')
  })

  it.each([
    ['a wrong-typed slug', { slug: 7, title: 'Node' }],
    ['a wrong-typed message', { slug: 'guidelines/node', message: { text: 'x' } }],
  ])('degrades %s rather than rejecting the delivery', (_case, attributes) => {
    const { ctrl, handled } = make()
    ctrl.wiki(delivery({ object_attributes: attributes }), SECRET)
    expect(handled).toHaveLength(1)
  })

  it('degrades a wrong-typed project path to no wiki, as long as a page is named', () => {
    const { ctrl, handled } = make()
    ctrl.wiki(delivery({ project: { path_with_namespace: 7 } }), SECRET)
    expect(handled[0].wiki).toBe('')
    expect(handled[0].page).toBe('guidelines/node.md')
  })

  // The one payload that is refused, and it is refused because it names nothing: there is no page to
  // check and no wiki to check it in, so accepting it would answer 202 for work that cannot be done.
  // It is a 400 and not a silent accept for the same reason: a sender getting this wrong should hear
  // about it rather than believe its events are being checked.
  it.each([
    ['an empty body', {}],
    ['a body with no object_attributes', { project: {} }],
    ['a body naming a wiki but no page', { project: { path_with_namespace: 'a/b' } }],
    ['a body whose page fields are all blank', { object_attributes: { slug: '', title: '' } }],
  ])('refuses %s with a 400, and nothing is triggered', (_case, body) => {
    const { ctrl, handled } = make()
    expect(() => ctrl.wiki(body)).toThrow(UnauthorizedException)
    expect(() => ctrl.wiki(body, SECRET)).toThrow(BadRequestException)
    expect(() => ctrl.wiki(body, SECRET)).toThrow('names no page')
    expect(handled).toEqual([])
  })

  // A payload that names ANOTHER event kind is refused rather than degraded, and that is the one
  // place this endpoint does gate on a field. It is not an unparseable field, it is a different
  // event: a merge request payload carries a title of its own, so degrading it would invent a wiki
  // page out of a merge request title and report a bypass on a page that never existed.
  // That is the permanently non-empty report plan decision 6 refuses, arriving through a
  // misconfigured hook.
  it('refuses a payload that names another event kind', () => {
    const { ctrl, handled } = make()
    const mergeRequest = {
      object_kind: 'merge_request',
      project: { path_with_namespace: 'workbench-demo/general-wiki' },
      object_attributes: { title: 'Fix the thing', action: 'open' },
    }
    expect(() => ctrl.wiki(mergeRequest, SECRET)).toThrow(BadRequestException)
    // The reason is the event kind, not a missing page: this payload carries a title of its own.
    expect(() => ctrl.wiki(mergeRequest, SECRET)).toThrow('object_kind names another event')
    expect(() => ctrl.wiki(mergeRequest, SECRET)).not.toThrow('no page')
    expect(handled).toEqual([])
  })

  // An ABSENT or wrong-typed kind still goes through, because that is a field this side could not
  // read rather than a claim that the payload is something else.
  it.each([
    ['an absent object_kind', undefined],
    ['a wrong-typed object_kind', 7],
  ])('degrades %s and still checks the page', (_case, kind) => {
    const { ctrl, handled } = make()
    ctrl.wiki(delivery({ object_kind: kind }), SECRET)
    expect(handled[0].page).toBe('guidelines/node.md')
  })

  it('does not read the page content out of the payload', () => {
    const { ctrl, handled } = make()
    ctrl.wiki(
      delivery({
        object_attributes: {
          slug: 'guidelines/node',
          action: 'update',
          content: '---\ncode-paths: ["a:b"]\n---\n\nA page the sender wrote for us.',
        },
      }),
      SECRET,
    )
    expect(JSON.stringify(handled[0])).not.toContain('code-paths')
  })
})
