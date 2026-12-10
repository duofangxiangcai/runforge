import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  UnauthorizedException,
} from '@nestjs/common'
import { Public } from '../core/governance/public.decorator'
import { errorMessage } from '../core/util/error-message'
import { IntegrationSettings } from '../core/settings/integration-settings'
import { verifyGitlabWebhookToken } from '../core/gitlab/webhook-auth'
import { wikiPagePath } from '../core/kb/wiki-page-path'
import { WikiEventService } from '../core/kb/write/wiki-event.service'
import type { WikiPageEvent, WikiPageEventKind } from '../core/kb/write/write-shapes'

// The HTTP surface of D7 (WP-39.6): the wiki platform's page event, arriving as a GitLab wiki hook.
// `UC-KNOW-22` starts here, "Given a create, an update or a delete of a wiki page / When the platform
// fires the event" (know-knowledge-and-context-architecture.md:651-656), and the reason it has to
// exist at all is the sentence above it: "No continuous integration runs on a wiki" (`:643`). There is
// no pipeline to hang these checks on, so the event is the only trigger there is.
//
// The posture is copied from `workflow/triggers/workflow-webhook.controller.ts` and not invented:
// a shared secret because GitLab cannot send a bearer token, deny-by-default verification, and a
// response BEFORE the work. It also copies that file's restraint about the payload: this endpoint is
// a trigger, the authoritative derivation happens behind it, so a field this code cannot parse costs
// accuracy in one report and never correctness.
//
// **What it deliberately does not read: the page content the payload carries.** A GitLab wiki page
// event ships `object_attributes.content`, and using it would let the SENDER decide what the
// backstop checks. The landed page is read from the store instead (`wiki-event.service.ts`), which
// is the whole point of a run that checks "whatever landed"
// (`know-knowledge-and-context-architecture.md:644`).

// The event kind this endpoint answers for. Held as a constant because it is compared against a
// payload field, and a typo would turn the gate below into a permanent 400.
const WIKI_PAGE_KIND = 'wiki_page'

// The three actions of `UC-KNOW-22`, and the one an unreadable action degrades to.
const ACTIONS: readonly WikiPageEventKind[] = ['create', 'update', 'delete']

// An action this side cannot read becomes an update, which is the reading that makes the backstop
// READ the page it names. Degrading to `delete` would skip every mechanical check, and that is the
// fail-quiet direction: a renamed action in a future platform version would silently reduce the
// backstop to the bypass check alone.
const DEFAULT_ACTION: WikiPageEventKind = 'update'

// The path, as constants rather than as two literals inside the decorators, because `bootstrap.ts`
// has to claim this exact route for its own body parser BEFORE Nest sees the request, and a path
// spelled out in two files is a path that drifts on the next rename: the artifact reader duplicates
// its own route AND the global prefix in a regex (`harness/artifact/artifact-body.ts:17-18`), which is
// exactly the drift this avoids. The prefix stays in `bootstrap.ts`, which is where it is set.
export const KB_EVENTS_ROUTE = 'kb/events'
export const WIKI_EVENT_ROUTE = 'wiki'

@Controller(KB_EVENTS_ROUTE)
export class KbEventsController {
  private readonly logger = new Logger(KbEventsController.name)

  constructor(
    private readonly events: WikiEventService,
    private readonly settings: IntegrationSettings,
  ) {}

  // 202 and not the 201 a bare `@Post` answers. THE HOLE THIS CLOSES: the plan
  // (`docs/plans/wp-39.6-write-gate.md:409`) and the design record
  // (`docs/superpowers/specs/2026-09-09-kb-write-gate-design.md:208`) both state 202 for this route,
  // and 201 was a claim neither the code nor the documents ever meant. 202 is the honest code for what
  // this handler does: it answers BEFORE the sweep runs and keeps the findings out of the response on
  // purpose, so nothing has been created by the time the platform reads the status, and the checks
  // behind it are "the backstop and not the gate"
  // (know-knowledge-and-context-architecture.md:645). A 201 would promise a finished, created thing to
  // the one caller that cannot ask again.
  @Public('webhook-secret')
  @Post(WIKI_EVENT_ROUTE)
  @HttpCode(HttpStatus.ACCEPTED)
  wiki(@Body() body: unknown, @Headers('x-gitlab-token') token?: string) {
    // Its own secret, and that separation is deliberate: a leak on one side must not implicate the
    // other, which is the same reason `workflow-webhook.controller.ts:41,69,109` keeps three
    // secrets for three senders. Deny-by-default, so an unset secret rejects every request: this
    // endpoint drives a store re-index and two cache invalidations, and a half-configured
    // deployment must be a closed door rather than a free lever on the knowledge base. Read per
    // request from the integration settings, so a secret set or unset on the page applies at once.
    if (!verifyGitlabWebhookToken(this.settings.get('KB_WIKI_WEBHOOK_SECRET'), token)) {
      throw new UnauthorizedException('Invalid or missing webhook token')
    }

    // Throws the 400 for the two payloads that are refused, each with its own reason (see the parser).
    const event = parseWikiPageEvent(body)

    // Respond first, sweep detached, exactly as `workflow-webhook.controller.ts:48-58` does and for
    // the same reason: GitLab's webhook timeout is ten seconds and repeated timeouts get the hook
    // AUTO-DISABLED, while the work behind this call re-indexes the store and reads every page of a
    // wiki. Awaiting it would eventually disable the only sight this side has of a raw edit.
    //
    // The findings are not in the response, and that is not an omission. The platform is not their
    // audience: it is a sender that discards the body. They go to the log and to the audit row inside
    // the service, which are read by a person.
    //
    // Error level with the stack: this line is the only sink this side has for a sweep that failed
    // before the service wrote its audit row (the cache invalidations run before it).
    void this.events
      .handle(event)
      .catch((err: unknown) =>
        this.logger.error(
          `Wiki event sweep rejected: ${errorMessage(err)}`,
          err instanceof Error ? err.stack : undefined,
        ),
      )

    return { accepted: true }
  }
}

// Reads the five fields this endpoint needs out of a payload it does not control, and nothing else.
// Throws a 400 for the two payloads that are refused, and says which one it is: a payload naming
// another event kind, and one that names no page. An operator debugging a misconfigured hook (one
// that sends merge request events, which do carry a title) must not be told the page is missing.
//
// The no-page refusal: a delivery that names no page identifies nothing to check, so accepting it
// would answer success for work that cannot be done and would put a finding about the empty page
// into the report. A 400 rather than a quiet accept: a sender that has this wrong should hear about
// it instead of believing its events are being checked.
//
// Every read is a checked read, which is why the parameter is `unknown` rather than a declared body
// interface: a truthy-but-wrong-typed field has to degrade exactly like an absent one, the trap
// `workflow-webhook.controller.ts:47-50` names, and a typed body would hide that a webhook payload
// carries no guarantees at all.
function parseWikiPageEvent(body: unknown): WikiPageEvent {
  const root = objectOf(body)

  // The one field this endpoint gates on, and only when it is READABLE and says something else. That
  // is not an unparseable field, it is a different event: a merge request payload carries a title of
  // its own, so degrading it would invent a wiki page out of a merge request title and report a bypass
  // on a page that never existed, which is the permanently non-empty report plan decision 6 refuses,
  // arriving through a misconfigured hook. An absent or wrong-typed kind still goes through.
  const kind = textOf(root['object_kind'])
  if (kind !== undefined && kind !== WIKI_PAGE_KIND) {
    throw new BadRequestException(
      `Not a wiki page event: object_kind names another event (expected "${WIKI_PAGE_KIND}")`,
    )
  }

  const attributes = objectOf(root['object_attributes'])
  // The slug NAMES the page; it is not yet the path the store keys one by. That path is the page's
  // file in the wiki's git repository — `memory.md` and not `memory` — which is what the source
  // reader writes, what the write chain classifies a drafted page by, and what the accepted layer
  // table matches. `wiki-page-path.ts` holds the one spelling and the whole argument; the short
  // version is that a page looked up under its bare slug matches no stored id, so the backstop
  // reads nothing and reports nothing, which is indistinguishable from a clean page.
  //
  // The title is the fallback because a payload that carries one and not the other still names a
  // page, and naming the wrong path costs one report entry while dropping the event costs the whole
  // sighting.
  const slug = textOf(attributes['slug']) ?? textOf(attributes['title'])
  if (slug === undefined) {
    throw new BadRequestException(
      'Wiki page event names no page: object_attributes carries no slug or title',
    )
  }

  return {
    // A degradable field: with no readable project path the checks cannot verify a receipt (the
    // signature covers the wiki) and will report the page, which is the fail-loud direction and
    // visibly wrong in the report rather than quietly absent from it.
    wiki: textOf(objectOf(root['project'])['path_with_namespace']) ?? '',
    // The format decides the file's extension, and an unreadable one degrades to markdown rather
    // than to no page: every page this index holds is markdown, so the default names the right file
    // for every page the store can answer for.
    page: wikiPagePath(slug, textOf(attributes['format'])),
    kind: actionOf(textOf(attributes['action'])),
    // `version_id` is GitLab's name for the page version's commit sha on a wiki page event, and it
    // is the only place on this payload the sha appears. THE HOLE THIS CLOSES: the field was
    // declared on `WikiPageEvent` and never filled, so `commit` was undefined for every real
    // delivery, the branch that prints it was dead in production, and the bypass report withheld
    // what `event-checks.ts` above `bypassFinding` calls the one thing an operator reading it can
    // act on: the page says what to look at, the commit says what to look at it in. Degradable
    // exactly like `message`: an unreadable version costs one datum in one report and never the
    // sighting itself.
    commit: textOf(attributes['version_id']),
    // The commit message carries the receipt (plan decision 3), so this is the single most important
    // field on the payload. It stays OPTIONAL: an absent message is not an error, it is a commit with
    // no grant in it, and the bypass check answers for that (`event-checks.ts`'s `checkBypass`).
    message: textOf(attributes['message']),
  }
}

function actionOf(action: string | undefined): WikiPageEventKind {
  return ACTIONS.find((known) => known === action) ?? DEFAULT_ACTION
}

// A nested object, or an empty one. Reading a field off `{}` yields undefined, so every caller below
// degrades on a missing branch without a second guard per field.
function objectOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
}

// A non-empty string, or undefined. Empty counts as absent: a payload whose slug is '' names no page
// any more than one that omits it, and the two must not answer differently.
function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}
