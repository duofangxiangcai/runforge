import { computed, ref, shallowRef, type ShallowRef } from 'vue'
import { useI18n } from '@/i18n/composable'
import { createRequestSequence } from '@/utils/asyncGuard'
import {
  MAX_BULK_REPOSITORIES,
  refusalReason,
  useProjectsStore,
  type ProjectRepoRole,
  type RepositoryAddOutcome,
} from '@/stores/projects'

// A bulk add on the project page (addendum 2026-11-05, E6): a listing read on demand, then the
// confirm step, where the listed repositories go to the bulk route with one role and each one's
// outcome comes back. Shared by the namespace action and the dependants action, so both list,
// add, refuse and report the same way.

/** The i18n key of a role's label. */
export const roleLabelKey = (role: ProjectRepoRole): string =>
  role === 'write' ? 'projects.set.roleWrite' : 'projects.set.roleRead'

/**
 * A listing read on demand. Only the newest read lands: one that answers after a newer read or a
 * `cancel()` (the dialog opened anew) changes nothing.
 */
export function useBulkListing<T>(read: () => Promise<T>) {
  const reads = createRequestSequence()
  const data: ShallowRef<T | null> = shallowRef(null)
  const busy = ref(false)
  const error = ref('')

  async function list(): Promise<void> {
    const token = reads.begin()
    data.value = null
    error.value = ''
    busy.value = true
    try {
      const out = await read()
      if (reads.isCurrent(token)) data.value = out
    } catch (e) {
      if (reads.isCurrent(token)) error.value = refusalReason(e)
    } finally {
      if (reads.isCurrent(token)) busy.value = false
    }
  }

  function cancel(): void {
    reads.cancel()
    data.value = null
    error.value = ''
    busy.value = false
  }

  return { data, busy, error, list, cancel }
}

/** The confirm step: `candidates` are what the dialog lists for adding. */
export function useBulkAdd(
  projectId: () => number,
  role: () => ProjectRepoRole,
  candidates: () => string[],
) {
  const { t } = useI18n()
  const store = useProjectsStore()
  const adds = createRequestSequence()
  const adding = ref(false)
  const addError = ref('')
  const results = ref<RepositoryAddOutcome[] | null>(null)

  // More than one bulk add takes is refused here, whole: the list is not split.
  const tooMany = computed(() => candidates().length > MAX_BULK_REPOSITORIES)
  const roleLabel = computed(() => t(roleLabelKey(role())))

  async function confirm(): Promise<void> {
    const repos = candidates()
    if (repos.length === 0 || tooMany.value || adding.value) return
    // An answer that arrives after the dialog was opened anew must not fill the new one.
    const token = adds.begin()
    adding.value = true
    addError.value = ''
    try {
      const out = await store.bulkAddRepositories(projectId(), { repos, role: role() })
      if (adds.isCurrent(token)) results.value = out
    } catch (e) {
      if (adds.isCurrent(token)) addError.value = refusalReason(e)
    } finally {
      if (adds.isCurrent(token)) adding.value = false
    }
  }

  function reset(): void {
    adds.cancel()
    adding.value = false
    addError.value = ''
    results.value = null
  }

  return { adding, addError, results, tooMany, roleLabel, confirm, reset }
}
