<script setup lang="ts">
  import { onMounted } from 'vue'
  import AiContributionCard from './AiContributionCard.vue'
  import CommitTagCard from './CommitTagCard.vue'
  import CoverageCard from './CoverageCard.vue'
  import MrCycleTimeCard from './MrCycleTimeCard.vue'
  import { useAiOpsStore } from '@/stores/aiOps'
  import { useAuthStore } from '@/stores/auth'
  import { detach } from '@/utils/asyncGuard'

  // The KPI cards backed by the `/api/ai-ops` BFF (commit tag, AI contribution, coverage, MR cycle
  // time). Admin → org + per-author rows, a developer → self. Each card loads on its own seam so its
  // 503/empty states stay isolated.
  const store = useAiOpsStore()
  const auth = useAuthStore()

  onMounted(() => {
    detach(store.loadCommitTag())
    detach(store.loadCoverage())
    detach(store.loadMrCycleTime())
  })
</script>

<template>
  <div class="kpi-cards">
    <CommitTagCard
      :view="store.commitTag"
      :loading="store.commitTagLoading"
      :not-ready="store.commitTagNotReady"
      :error="store.commitTagError"
    />
    <AiContributionCard
      :view="store.commitTag"
      :loading="store.commitTagLoading"
      :not-ready="store.commitTagNotReady"
      :error="store.commitTagError"
    />
    <CoverageCard
      :view="store.coverage"
      :loading="store.coverageLoading"
      :refreshing="store.coverageRefreshing"
      :not-ready="store.coverageNotReady"
      :error="store.coverageError"
      :can-refresh="auth.isAiOpsRole"
      @refresh="detach(store.refreshCoverage())"
    />
    <MrCycleTimeCard
      :view="store.mrCycleTime"
      :loading="store.mrCycleTimeLoading"
      :not-ready="store.mrCycleTimeNotReady"
      :error="store.mrCycleTimeError"
    />
  </div>
</template>

<style scoped>
  .kpi-cards {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
    gap: var(--spacing-md, 1rem);
    margin-top: 1rem;
  }
</style>
