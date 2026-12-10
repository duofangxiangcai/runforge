import { computed, ref } from 'vue'
import { useRelayStore } from '@/stores/relay'
import { createRequestSequence } from '@/utils/asyncGuard'

// The ticket page's repository picker: the GitLab search that feeds it, and which of its two
// shapes (the dropdown, or a text box for the path) it can offer.
export function useTicketRepoPicker() {
  const store = useRelayStore()

  // The repository picker's feed: a GitLab search that runs as the user types.
  const repoOptions = ref<Array<{ label: string; value: string }>>([])
  const repoSearching = ref(false)
  // False = this deployment has no GitLab credential (the backend's own answer, not something
  // inferred here). It starts true so the picker (not the fallback box) is what shows while the first
  // search is in flight. It says nothing about whether a search SUCCEEDED; that is the flag below,
  // and conflating the two is what used to leave a dead dropdown on screen during an outage.
  const repoPickerConfigured = ref(true)
  // True = the deployment HAS a GitLab and the search still did not come back. A separate flag from
  // `repoPickerConfigured` because the two are different facts with different copy: nothing is wrong
  // with a workbench that was never given a GitLab, whereas this one is a credential or a network to
  // go and fix. Both end at the same control (a text box), because either way the dropdown can only
  // ever be empty, and a ticket that names no repository is a ticket the sweep never picks up.
  const repoSearchFailed = ref(false)
  // Keystrokes race, and the last one typed must win rather than the last one answered.
  const repoSeq = createRequestSequence()

  async function loadRepos(q: string) {
    const seq = repoSeq.begin()
    repoSearching.value = true
    try {
      const result = await store.searchRepos(q)
      if (!repoSeq.isCurrent(seq)) return
      repoPickerConfigured.value = result.configured
      repoSearchFailed.value = false
      // The path is the value: it is what the ticket stores and what gets cloned downstream. The
      // name is display only, and falls back to the path when GitLab has none.
      repoOptions.value = result.projects.map((p) => ({ label: p.name || p.path, value: p.path }))
    } catch {
      // A project list that will not load must not block filing a ticket (same posture as the agent
      // roster, and the repo is optional anyway). What it must not do is leave the dropdown standing:
      // it can no longer fill, so it reads as "the group is empty" while quietly being an outage, and
      // the one field that routes the ticket becomes impossible to set. Hand over the manual box.
      if (repoSeq.isCurrent(seq)) {
        repoOptions.value = []
        repoSearchFailed.value = true
      }
    } finally {
      if (repoSeq.isCurrent(seq)) repoSearching.value = false
    }
  }

  // The dropdown is only offered when GitLab both exists and answered. Everything else (no
  // credential, or a search that threw) falls through to the fallback the unconfigured case already
  // had.
  const repoPickerUsable = computed(() => repoPickerConfigured.value && !repoSearchFailed.value)

  return { repoOptions, repoSearching, repoSearchFailed, loadRepos, repoPickerUsable }
}
