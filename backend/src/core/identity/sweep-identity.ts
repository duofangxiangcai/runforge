import type { Identity } from '../governance/identity'

// The principal the unattended sweep acts as. GitLab/Frappe are the callers, there is no human, so
// the sweep carries its own system identity, exactly like mr-review's WEBHOOK_IDENTITY. It must
// have an ERPNext credential in the connector credential store or every RelayService call fails.
//
// A module of its own so that readers outside `triggers/` (the station-0 ticket source in
// `adapter/`) can name the identity without importing the sweep service, which would point the
// dependency from an adapter back at a trigger.
export const SWEEP_IDENTITY: Identity = { username: 'workflow-sweep-bot', role: 'system' }
