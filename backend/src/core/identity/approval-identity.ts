import type { Identity } from '../../core/governance/identity'

// The identity used for reconciles the approval service initiates on its own, following the same
// convention as SWEEP_IDENTITY / WATCHER_IDENTITY: no human triggered this step, so whatever name
// ended up on the audit row would be fake.
//
// Its own file, not `approval.service.ts`: `sweep.service.ts`'s `KNOWN_BOT_USERNAMES` needs this
// value, and `approval.service.ts` (station 4's real merge action) needs `KNOWN_BOT_USERNAMES` —
// importing the identity straight out of `approval.service.ts` would make that a cycle.
// `approval.service.ts` re-exports it, so every other importer is unaffected.
export const APPROVAL_IDENTITY: Identity = { username: 'workflow-approval-bot', role: 'system' }
