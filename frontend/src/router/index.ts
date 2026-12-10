import { createRouter, createWebHistory, type RouteRecordRaw } from 'vue-router'
import { useAuthStore } from '@/stores/auth'
import { guardDecision } from '@/auth/guard'
import { useAppLoading } from '@/composables/useAppLoading'
import { POPUP_START_PATH, endConnectPopup } from '@/connectors/popup'

// Exported separately from the router instance below so a test can build its own router (memory
// history, no auth guard) over the same table -- see router/index.spec.ts's `makeRouter`.
export const routes: RouteRecordRaw[] = [
  // No home page: the root and unknown paths land straight on the ticket desk.
  { path: '/', redirect: { name: 'pipeline-tickets' } },
  { path: '/knowledge', name: 'knowledge', component: () => import('@/views/KnowledgeView.vue') },
  {
    path: '/ai-providers',
    name: 'ai-providers',
    component: () => import('@/views/AiProvidersView.vue'),
  },
  { path: '/harness', name: 'harness', component: () => import('@/harness/HarnessPage.vue') },
  // The harness config page moved into the harness page as a tab. The old path stays a redirect: it
  // is in people's bookmarks and in the navigation of anyone who has not reloaded.
  { path: '/harness-config', redirect: { name: 'harness' } },
  // AI tools / diagram pages are hidden from the UI (converged on workflow + knowledge base).
  // Their code and stores are kept so shared infrastructure (agent/) still builds.
  // The collaboration ticket page was replaced by the pipeline's ticket page. Its URL stays a
  // redirect, and a link to one ticket (`?ticket=`) opens that ticket there.
  { path: '/tickets', redirect: (to) => ({ name: 'pipeline-tickets', query: to.query }) },
  {
    path: '/toolchain-images',
    name: 'toolchain-images',
    component: () => import('@/views/ToolchainImagesView.vue'),
  },
  { path: '/mr', name: 'mr', component: () => import('@/views/MergeRequestsView.vue') },
  { path: '/pipeline', name: 'pipeline', component: () => import('@/views/PipelineView.vue') },
  // A run's own page. Not in the menu: it is reached from the pipeline page's list, from the
  // manual-task pages and from links (notifications included); the menu counts it as Pipeline.
  {
    path: '/pipeline/runs/:id',
    name: 'pipeline-run',
    component: () => import('@/views/RunView.vue'),
  },
  // The pipeline's ticket page; `?ticket=<id>` opens one ticket, `?new=1` the form for a new one.
  {
    path: '/pipeline/tickets',
    name: 'pipeline-tickets',
    component: () => import('@/views/PipelineTicketsView.vue'),
  },
  // The generic PendingItem page (any station; `?station=` filters, `?item=` opens one) and the
  // Ledger page (`?name=` picks a Ledger). They replace the per-station pages (station 6 drafts,
  // station 3 quarantine/repair, the release ladder).
  {
    path: '/pipeline/pending-items',
    name: 'pipeline-pending-items',
    component: () => import('@/views/PendingItemsView.vue'),
  },
  {
    path: '/pipeline/ledgers',
    name: 'pipeline-ledgers',
    component: () => import('@/views/LedgersView.vue'),
  },
  // The old workflow page. Its run links named numeric runs of the old engine, which the new one
  // does not have, so every old link lands on the pipeline page.
  { path: '/workflow', redirect: { name: 'pipeline' } },
  // Not admin-gated: this page shows the signed-in person their own manual tasks (assigned
  // approvals, human gates, manual stations) alongside work open to anyone, plus the approvals they
  // were merely copied on -- never another user's.
  {
    path: '/manual-tasks',
    name: 'manual-tasks',
    component: () => import('@/views/ManualTasksView.vue'),
  },
  // Task 14: /my-approvals is superseded by /manual-tasks (its "assigned to me" group is the same
  // read, and its cc list is now that page's fourth group). Kept as a redirect, not removed
  // outright, since bookmarks and old links still point at the old path.
  {
    path: '/my-approvals',
    redirect: { name: 'manual-tasks' },
  },
  // Handoff removed; docs-agent / requirement pages hidden from the UI (see ai-tools note above).
  { path: '/activity', name: 'activity', component: () => import('@/views/ActivityView.vue') },
  { path: '/terminal', name: 'terminal', component: () => import('@/views/TerminalView.vue') },
  { path: '/users', name: 'users', component: () => import('@/views/UsersView.vue') },
  // Admin-only: the nav hides it from members, and the route now refuses them too (see beforeEach).
  // GET /api/projects stays open to members -- their own projects feed Activity and the reports.
  {
    path: '/projects',
    name: 'projects',
    meta: { adminOnly: true },
    component: () => import('@/views/ProjectsView.vue'),
  },
  {
    path: '/logs',
    name: 'logs',
    meta: { adminOnly: true },
    component: () => import('@/views/LogsView.vue'),
  },
  { path: '/login', name: 'login', component: () => import('@/views/LoginView.vue') },
  {
    path: '/auth/callback',
    name: 'auth-callback',
    component: () => import('@/views/AuthCallbackView.vue'),
  },
  { path: '/settings', name: 'settings', component: () => import('@/views/SettingsView.vue') },
  // A Connect popup's start page and its end (connectors/popup.ts); both public.
  {
    path: '/connectors/start',
    name: 'connector-start',
    component: () => import('@/views/ConnectorStartView.vue'),
  },
  {
    path: '/connectors/done',
    name: 'connector-done',
    component: () => import('@/views/ConnectorDoneView.vue'),
  },
  // Task 7: the bell in the top bar links here directly, so neither route has an entry in the top
  // bar's menu (shell/menu.ts): they are reached from the bell, not browsed to.
  {
    path: '/notifications',
    name: 'notifications',
    component: () => import('@/views/NotificationsView.vue'),
  },
  {
    path: '/notifications/preferences',
    name: 'notification-preferences',
    component: () => import('@/views/NotificationPreferencesView.vue'),
  },
  // Task 8: admin-only the way /workflow-descriptors is -- every /api/notifications/broadcast route
  // is admin-gated server-side (BroadcastController), so no client-side route guard sits in front of
  // it here either; the view itself shows a plain "Admin access required" state to anyone else.
  {
    path: '/notifications/broadcast',
    name: 'notification-broadcast',
    component: () => import('@/views/NotificationBroadcastView.vue'),
  },
  // An unknown path would otherwise resolve with nothing matched and paint an empty page; send it
  // to the ticket desk instead. Unnamed on purpose so a typo never resolves to a named page.
  {
    path: '/:pathMatch(.*)*',
    // Drop the catch-all's `pathMatch` param: passing it to the named page makes Vue Router warn.
    redirect: (to) => ({ path: '/pipeline/tickets', query: to.query }),
  },
]

const router = createRouter({
  history: createWebHistory(),
  routes,
})

const loading = useAppLoading()

// Route guard: unauthenticated users are sent to /login (carrying their intended path);
// authenticated users are bounced away from /login. Decision logic is the pure `guardDecision`.
// A navigation that is actually going through also arms the top progress bar — route components are
// lazy `import()`s, so a first visit waits on a chunk fetch with nothing on screen to say so.
router.beforeEach((to) => {
  // A Connect popup back on this origin, wherever it landed, ends there (connectors/popup.ts).
  if (to.path !== POPUP_START_PATH && endConnectPopup()) return false
  const auth = useAuthStore()
  const redirect = guardDecision(
    to.path,
    to.fullPath,
    auth.isAuthenticated,
    to.meta.adminOnly === true && !auth.isAdmin,
  )
  if (redirect) return redirect
  loading.beginNavigating(to)
  return true
})

router.afterEach((to) => {
  loading.endNavigating(to)
})

// Backstop: a rejected navigation (failed chunk fetch, a guard that throws) never reaches afterEach,
// so clear both layers here rather than leaving the user staring at a loading screen.
router.onError((_error, to) => {
  loading.endNavigating(to)
  loading.endEntering()
})

export default router
