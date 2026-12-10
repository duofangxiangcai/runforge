// The one role string with elevated rights in the UI: the admin-only nav links, project and user
// administration, the whole activity audit, the AI-Ops per-developer section (DESIGN-0018) and the
// KB code-search switch. Mirrors the backend's `ADMIN_ROLE`; every such gate is enforced server-side
// too, so this is only the outer layer of defence in depth. Components ask `useAuthStore().isAdmin`
// rather than comparing against this string themselves.
export const ADMIN_ROLE = 'Admin'
