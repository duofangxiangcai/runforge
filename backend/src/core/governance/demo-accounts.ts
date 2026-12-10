import type { Side } from './identity'

// The demo login accounts and their roles, the single source AuthAccountStore seeds the persisted
// `auth_user` table from (only when SEED_DEMO_ACCOUNTS is "true"). Signing in as one of them opens an
// ordinary server-side session; there is no bearer derived from the user name. DEMO ONLY: the
// passwords are plaintext here on purpose (they are published in the README); the seed stores them
// hashed like every other local password.
//
// Five roles. The four demo accounts below hold four of them: a Chinese developer (CN side), a
// German developer (DE side), an admin and a workflow operator. `Admin` is the privileged role — it unlocks the AI-Ops
// per-developer matrix and the view-all-activity scope (what `AI-Ops Lead` used to gate). The fourth,
// `Viewer`, has no demo account: it is what an auto-provisioned SSO user starts with.
export interface DemoAccount {
  username: string
  password: string
  name: string
  role: string
  side: Side
}

export const ADMIN_ROLE = 'Admin'

// The two developer roles, named once so a role comparison or a validation list cannot drift from
// the seeded value by a typo.
export const CN_DEVELOPER_ROLE = 'CN Developer'
export const DE_DEVELOPER_ROLE = 'DE Developer'

// The lowest-privilege role. Auto-provisioned SSO users get this; it unlocks neither the AI-Ops
// per-developer matrix nor the view-all-activity scope (both gate on ADMIN_ROLE). Admin is never
// auto-granted — an admin must promote a Viewer explicitly.
export const VIEWER_ROLE = 'Viewer'

// The workflow operator (WFR AccountRole `Operator`): resumes awaiting Holds, toggles dispatch, signs
// the operator gates of the built-in flows. Without an account carrying it those signers resolve to
// nobody (P7-E2E-2); listing it here also makes it a KNOWN_ROLES target for an SSO group mapping.
export const OPERATOR_ROLE = 'Operator'

export const demoAccounts: DemoAccount[] = [
  { username: 'wang', password: 'demo', name: 'L. Wang', role: CN_DEVELOPER_ROLE, side: 'CN' },
  { username: 'becker', password: 'demo', name: 'M. Becker', role: DE_DEVELOPER_ROLE, side: 'DE' },
  { username: 'admin', password: 'demo', name: 'A. Ostmann', role: ADMIN_ROLE, side: 'DE' },
  { username: 'ops', password: 'demo', name: 'O. Ops', role: OPERATOR_ROLE, side: 'DE' },
]
