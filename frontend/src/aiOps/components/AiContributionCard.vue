<script setup lang="ts">
  import { computed } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import type { CommitTagView } from '@/aiOps/contract'
  import { headlineAiPct, aiPct, sortedByAi } from '@/aiOps/aiContribution'
  import KpiRateCard from './KpiRateCard.vue'

  // The "AI-contribution rate" panel (KPI #1, per author). Renders the **same** role-redacted, live
  // CommitTagView the commit-tag card uses (one read powers both KPIs), here showing the `ai`
  // (ai-reviewed/ai-auto) subset as a rate: the headline AI rate + ai/total + asOf, and (for the
  // Admin/org scope) a per-author table sorted by AI rate desc. Identity is the same as commit-tag:
  // Admin reads the whole group with the `.env` token; a developer reads with the GitLab PAT they set in
  // /settings and sees only their own row. Loading, 503 "not configured", and the "no match / set a
  // token" hint are handled here. Thin renderer: the rate/sort logic lives in `aiContribution.ts`, the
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
    sortedByAi(props.view?.authors ?? []).map((a) => ({
      email: a.email,
      name: a.name,
      count: `${a.ai} / ${a.total}`,
      pct: aiPct(a.ai, a.total),
    })),
  )
</script>

<template>
  <KpiRateCard
    class="ai-contribution"
    :title="t('aiContribution.title')"
    :error="error"
    :loading="loading"
    :not-ready="notReady"
    :no-match="noMatch"
    :loading-text="t('aiContribution.loading')"
    :not-ready-text="t('aiContribution.notConfigured')"
    not-ready-icon="plug"
    :no-match-text="t('aiContribution.noMatch')"
    :as-of="view?.asOf ?? null"
    :pct="view ? headlineAiPct(view) : null"
    :is-org="isOrg"
    :scope-label="isOrg ? t('aiContribution.scopeOrg') : t('aiContribution.scopeSelf')"
    :count-text="view ? t('aiContribution.aiOfTotal', { ai: view.ai, total: view.total }) : ''"
    :as-of-label="t('aiContribution.asOf')"
    :rows="rows"
    :columns="{
      author: t('aiContribution.colAuthor'),
      count: t('aiContribution.colAi'),
      pct: t('aiContribution.colPct'),
    }"
  />
</template>
