<script setup lang="ts">
  import { computed } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import type { MrCycleTimeView } from '@/aiOps/contract'
  import { fmtDays } from '@/aiOps/mrCycle'
  import { useTimeFormat } from '@/composables/useTimeFormat'

  const props = defineProps<{
    view: MrCycleTimeView | null
    loading: boolean
    notReady: boolean
    error: string | null
  }>()
  const { t } = useI18n()
  const { dateTime } = useTimeFormat()

  const isOrg = computed(() => props.view?.scope === 'org')
  // The design's empty state is self scope with `count === 0`; `matched` is optional on the contract.
  const noMrs = computed(() => props.view?.scope === 'self' && props.view.count === 0)
  // `na` (no data or no target) is neutral, not a warning.
  const RAG_TAG = { green: 'success', amber: 'warning', red: 'danger', na: 'info' } as const
  const ragLabel = computed(() => {
    const map = { green: 'ragGreen', amber: 'ragAmber', red: 'ragRed', na: 'ragNa' } as const
    return props.view ? t(`mrCycleTime.${map[props.view.rag]}`) : ''
  })
</script>

<template>
  <el-card
    class="mr-cycle"
    :header="t('mrCycleTime.title')"
  >
    <el-alert
      v-if="error"
      type="error"
      :title="error"
      show-icon
      style="margin-bottom: 0.75rem"
    />
    <el-empty
      v-if="loading && !view"
      icon="spinner"
      :description="t('mrCycleTime.loading')"
    />
    <el-empty
      v-else-if="notReady && !view"
      icon="hourglass-half"
      :description="t('mrCycleTime.notConfigured')"
    />
    <el-empty
      v-else-if="noMrs"
      icon="question-circle"
      :description="t('mrCycleTime.noMrs')"
    >
      <RouterLink to="/settings">{{ t('mrCycleTime.openSettings') }}</RouterLink>
    </el-empty>
    <template v-else-if="view">
      <div class="headline">
        <div class="headline__pct">{{ fmtDays(view.avgDays) }}</div>
        <div class="headline__meta">
          <el-tag
            size="small"
            :type="isOrg ? undefined : 'info'"
          >
            {{ isOrg ? t('mrCycleTime.scopeOrg') : t('mrCycleTime.scopeSelf') }}
          </el-tag>
          <el-tag
            size="small"
            :type="RAG_TAG[view.rag]"
          >
            {{ ragLabel }}
          </el-tag>
          <span
            v-if="view.target !== null"
            class="muted"
          >
            {{ t('mrCycleTime.target', { target: fmtDays(view.target) }) }}
          </span>
          <span class="muted">{{ t('mrCycleTime.count', { count: view.count }) }}</span>
          <span class="muted">{{ t('mrCycleTime.asOf') }} {{ dateTime(view.asOf) }}</span>
        </div>
      </div>
    </template>
  </el-card>
</template>

<style scoped>
  .headline {
    display: flex;
    align-items: baseline;
    gap: 1rem;
    flex-wrap: wrap;
  }

  .headline__pct {
    font-size: 2.4rem;
    font-weight: 700;
    color: var(--el-color-primary, #2563eb);
    line-height: 1;
  }

  .headline__meta {
    display: flex;
    align-items: center;
    gap: 0.6rem;
    flex-wrap: wrap;
  }

  .muted {
    color: var(--el-text-color-secondary, #6b7280);
    font-size: 0.82rem;
    margin-left: 0.4rem;
  }
</style>
