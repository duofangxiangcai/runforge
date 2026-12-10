<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { computed } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import type { CoverageView } from '@/aiOps/contract'
  import { covPct, headlinePct, sortedAuthors } from '@/aiOps/coverage'
  import KpiRateCard from './KpiRateCard.vue'

  // The per-author test-coverage panel (DESIGN-0018 §CoverageCard, REQ-0026). Renders a role-redacted
  // CoverageView from the BFF: the headline coverage % + covered/total + asOf, and (for the Admin/org
  // scope) a small per-author table sorted by pct desc. The Admin-only "Update" button triggers a
  // recompute (the BFF 403s non-admins, so the parent only mounts it when `canRefresh`). Loading, the
  // 503 "not collected yet" state, and the "no GitLab match" hint are all handled here. Read-only apart
  // from the explicit Admin recompute. Thin renderer: the pct/sort logic lives in `coverage.ts`, the
  // layout it shares with the other rate cards in `KpiRateCard.vue`.
  const props = defineProps<{
    view: CoverageView | null
    loading: boolean
    refreshing: boolean
    notReady: boolean
    error: string | null
    canRefresh: boolean
  }>()

  const emit = defineEmits<{ (e: 'refresh'): void }>()

  const { t } = useI18n()

  const isOrg = computed(() => props.view?.scope === 'org')
  // A normal user whose GitLab email wasn't found: `scope: 'self'` and `matched === false`.
  const noMatch = computed(() => props.view?.scope === 'self' && props.view.matched === false)
  const rows = computed(() =>
    sortedAuthors(props.view?.authors ?? []).map((a) => ({
      email: a.email,
      name: a.name,
      count: `${a.covered} / ${a.total}`,
      pct: covPct(a.covered, a.total),
    })),
  )
</script>

<template>
  <KpiRateCard
    class="coverage"
    :title="t('coverage.title')"
    :error="error"
    :loading="loading"
    :not-ready="notReady"
    :no-match="noMatch"
    :loading-text="t('coverage.loading')"
    :not-ready-text="t('coverage.notCollected')"
    not-ready-icon="hourglass-half"
    :no-match-text="t('coverage.noMatch')"
    :as-of="view?.asOf ?? null"
    :pct="view ? headlinePct(view) : null"
    :is-org="isOrg"
    :scope-label="isOrg ? t('coverage.scopeOrg') : t('coverage.scopeSelf')"
    :count-text="
      view ? t('coverage.coveredOfTotal', { covered: view.covered, total: view.total }) : ''
    "
    :as-of-label="t('coverage.asOf')"
    :rows="rows"
    :columns="{
      author: t('coverage.colAuthor'),
      count: t('coverage.colCovered'),
      pct: t('coverage.colPct'),
    }"
  >
    <template #header-extra>
      <el-button
        v-if="canRefresh"
        type="primary"
        :loading="refreshing"
        :disabled="loading"
        @click="emit('refresh')"
      >
        <AppIcon name="sync" />
        {{ refreshing ? t('coverage.updating') : t('coverage.update') }}
      </el-button>
    </template>
  </KpiRateCard>
</template>
