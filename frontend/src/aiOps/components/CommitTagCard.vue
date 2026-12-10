<script setup lang="ts">
  import { computed } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import type { CommitTagView } from '@/aiOps/contract'
  import { headlinePct, sortedAuthors, tagPct } from '@/aiOps/commitTag'
  import KpiRateCard from './KpiRateCard.vue'

  // The "Commits with mandatory tag" panel (KPI #2). Renders a role-redacted, live CommitTagView from
  // the BFF: the headline tag-rate % + tagged/total + asOf, and (for the Admin/org scope) a small
  // per-author table sorted by pct desc. The read is live (no Update button): Admin reads the whole
  // group with the `.env` token; a developer reads with the GitLab PAT they set in /settings and sees
  // only their own row. Loading, the 503 "not configured" state, and the "no GitLab match / set a
  // token" hint are handled here. Thin renderer: the pct/sort logic lives in `commitTag.ts`, the
  // layout it shares with the other rate cards in `KpiRateCard.vue`.
  const props = defineProps<{
    view: CommitTagView | null
    loading: boolean
    notReady: boolean
    error: string | null
  }>()

  const { t } = useI18n()

  const isOrg = computed(() => props.view?.scope === 'org')
  // A normal user whose GitLab email had no commits (or no /settings token): self + matched === false.
  const noMatch = computed(() => props.view?.scope === 'self' && props.view.matched === false)
  const rows = computed(() =>
    sortedAuthors(props.view?.authors ?? []).map((a) => ({
      email: a.email,
      name: a.name,
      count: `${a.tagged} / ${a.total}`,
      pct: tagPct(a.tagged, a.total),
    })),
  )
</script>

<template>
  <KpiRateCard
    class="commit-tag"
    :title="t('commitTag.title')"
    :error="error"
    :loading="loading"
    :not-ready="notReady"
    :no-match="noMatch"
    :loading-text="t('commitTag.loading')"
    :not-ready-text="t('commitTag.notConfigured')"
    not-ready-icon="plug"
    :no-match-text="t('commitTag.noMatch')"
    :as-of="view?.asOf ?? null"
    :pct="view ? headlinePct(view) : null"
    :is-org="isOrg"
    :scope-label="isOrg ? t('commitTag.scopeOrg') : t('commitTag.scopeSelf')"
    :count-text="
      view ? t('commitTag.taggedOfTotal', { tagged: view.tagged, total: view.total }) : ''
    "
    :as-of-label="t('commitTag.asOf')"
    :rows="rows"
    :columns="{
      author: t('commitTag.colAuthor'),
      count: t('commitTag.colTagged'),
      pct: t('commitTag.colPct'),
    }"
  />
</template>
