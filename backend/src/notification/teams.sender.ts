import { Inject, Injectable } from '@nestjs/common'

// The request shape is Novu's MS Teams provider, whose whole webhook implementation is a JSON POST
// to the URL:
//   packages/providers/src/lib/chat/msTeams/msTeams.provider.ts  (novuhq/novu, MIT)
// Copyright (c) 2019 Dima Grossman, MIT. Kept here rather than depended upon because the published
// package carries twenty-odd vendor SDKs this backend has no use for.
//
// The URL comes from the Teams **Workflows** (Power Automate) app: Office 365 Connectors, which most
// Teams integration guides still describe, were retired on 22 May 2026.
export interface TeamsConfig {
  webhookUrl: string | null
  externalBaseUrl: string
}

export const TEAMS_CONFIG = 'TEAMS_CONFIG'
export const TEAMS_TIMEOUT_MS = 15_000

type FetchLike = (
  url: string,
  init: Record<string, unknown>,
) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>

// One predicate for "is this deployment wired to Teams at all", used by both `isConfigured` and
// `send` so the two can never disagree. A type guard rather than a plain boolean, because `send`
// needs the narrowing as well as the answer.
function hasWebhook(url: string | null): url is string {
  return url !== null && url !== ''
}

export function buildAdaptiveCard(input: {
  title: string
  summary: string
  link: string | null
  base: string
}): unknown {
  // An Action.OpenUrl whose url is empty is dropped by Teams WITHOUT an error, so the action is
  // omitted rather than emitted empty: a card silently missing its button is worse than one that
  // never had a button at all.
  const actions =
    input.link === null
      ? []
      : [
          {
            type: 'Action.OpenUrl',
            title: 'Open in Workbench',
            url: new URL(input.link, input.base).toString(),
          },
        ]

  return {
    type: 'AdaptiveCard',
    $schema: 'http://adaptivecards.io/schemas/adaptive-card.json',
    version: '1.4',
    body: [
      { type: 'TextBlock', text: input.title, weight: 'Bolder', size: 'Medium', wrap: true },
      { type: 'TextBlock', text: input.summary, wrap: true },
    ],
    actions,
  }
}

@Injectable()
export class TeamsSender {
  constructor(
    @Inject(TEAMS_CONFIG) private readonly config: TeamsConfig,
    private readonly fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike,
  ) {}

  // Missing configuration is not an outage, and the two must not be recorded the same way. A
  // deployment that never set up the Power Automate flow would otherwise take a failed delivery plus
  // six retries over two and a half hours plus an audit row for EVERY approval timeout — the exact
  // `skipped` versus `failed` distinction the design record spends a section on. The drain asks this
  // first and records `skipped` when it answers false.
  isConfigured(): boolean {
    return hasWebhook(this.config.webhookUrl)
  }

  async send(subject: { title: string; summary: string }, link: string | null): Promise<void> {
    // Still thrown, for a caller that did not ask: sending to a channel that does not exist is a
    // programming error here, not a delivery outcome.
    const webhookUrl = this.config.webhookUrl
    if (!hasWebhook(webhookUrl)) {
      throw new Error('The Teams channel is not configured for this deployment')
    }
    const res = await this.fetchImpl(webhookUrl, {
      method: 'POST',
      signal: AbortSignal.timeout(TEAMS_TIMEOUT_MS),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        type: 'message',
        attachments: [
          {
            contentType: 'application/vnd.microsoft.card.adaptive',
            content: buildAdaptiveCard({ ...subject, link, base: this.config.externalBaseUrl }),
          },
        ],
      }),
    })
    if (!res.ok) {
      // Thrown, not swallowed: the caller is the drain, and it must record a failure for this
      // channel rather than a delivery that did not happen.
      throw new Error(`Teams webhook answered ${res.status}: ${(await res.text()).slice(0, 200)}`)
    }
  }
}
