// Switch and id rules of the internal ticket source (DESIGN 2026-10-21-internal-ticket-source).
// The source is decided by the id alone, so the prefix is fixed rather than configurable.

export const INTERNAL_PREFIX = 'AIWB'

export function internalTicketsEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.INTERNAL_TICKETS_ENABLED === 'true'
}

const ID = new RegExp(`^${INTERNAL_PREFIX}-[1-9]\\d*$`)

export function isInternalTicketId(id: string): boolean {
  return ID.test(id)
}

export const internalId = (seq: string | number): string => `${INTERNAL_PREFIX}-${seq}`

export const internalSeq = (id: string): string => id.slice(INTERNAL_PREFIX.length + 1)

// A Jira key equal to the internal prefix would make the two id spaces indistinguishable.
// Reserved whether or not the switch is on: id-based routing (links, approval scheme, floor) must
// never read a Jira ticket as an internal one. Refused on the settings page and by readJiraConfig.
export function assertNoPrefixClash(jiraKeys: readonly string[]): void {
  if (jiraKeys.includes(INTERNAL_PREFIX)) {
    throw new Error(
      `JIRA_PROJECT_KEYS contains ${INTERNAL_PREFIX}, which is the prefix of internal tickets; ` +
        `remove it from JIRA_PROJECT_KEYS`,
    )
  }
}
