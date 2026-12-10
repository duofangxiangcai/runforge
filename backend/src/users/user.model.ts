// Roles are the real workbench role strings (e.g. 'Admin', 'DE Developer', 'CN Developer'); kept as a
// free string rather than a closed union so the user list mirrors the real accounts.
export type Role = string

export interface User {
  id: number
  name: string
  email: string
  role: Role
}

// `role` stays in the input type on purpose: assigning one is the Users admin page's entire point,
// and omitting it (`Omit<User, 'id' | 'role'>`) would break the feature rather than protect it.
//
// But the type carries NO protection of its own — it is `User` minus the generated id, nothing
// more. Who may submit a `role` is decided entirely by the call site, and today these are all:
//
//   - `UsersController.create` and `.update`, both gated by `adminForWrite`, which refuses any
//     identity whose role is not `ADMIN_ROLE` and records the refusal. An Admin choosing a role is
//     the feature.
//   - `UsersService.ensureFromSso`, reached from the OIDC callback, where the role is
//     `roleForGroups(...)` over the verified IdP claims and the server-held group mapping. Server-
//     derived, never client-supplied — and note it is NOT behind the Admin gate, so the gate is not
//     something a new call site inherits.
//   - `UsersService.ensureMember`, reached only at boot, from two places: `MemberProvisioning`, where
//     the role is the local `auth_user` row's own role (the demo seed, or what an operator wrote into
//     that table), and `UsersService.reconcileRealUsers`, where it is the role `demoAccounts` names.
//     Server-held, never client-supplied, and it only ever creates a missing row: an existing
//     member's role is never changed by it.
//
// A new call site inherits none of these. Before adding one, settle where its `role` comes from: if
// a client can choose it, that call site is a privilege escalation unless it gates or strips it.
export type UserInput = Omit<User, 'id'>
