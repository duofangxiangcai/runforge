<script setup lang="ts">
  import WorkTable from '@/components/WorkTable.vue'
  import { computed } from 'vue'
  import { fmtPct } from '@/aiOps/kpiRate'
  import { useTimeFormat } from '@/composables/useTimeFormat'

  // The shared body of the three rate KPI cards (commit tag, AI contribution, coverage): the error
  // banner, the loading / not-ready / no-match states, the headline rate with its scope tag, count
  // and asOf, and, for the Admin/org scope, the per-author table. Each card decides WHAT to show
  // (its texts, its part-of-total, its sort order) and hands it here already resolved; this
  // component only decides HOW it looks, so the three cannot drift apart.

  export interface KpiRateRow {
    email: string
    name: string
    /** The row's "part / total", already formatted. */
    count: string
    pct: number | null
  }

  const props = defineProps<{
    title: string
    error: string | null
    /** Loading and nothing to show yet. */
    loading: boolean
    /** The source is not ready (503) and nothing to show yet. */
    notReady: boolean
    /** A self-scope user whose identity matched nothing. */
    noMatch: boolean
    loadingText: string
    notReadyText: string
    notReadyIcon: string
    noMatchText: string
    /** Null while there is no view to render. */
    asOf: string | null
    pct: number | null
    isOrg: boolean
    scopeLabel: string
    countText: string
    asOfLabel: string
    rows: KpiRateRow[]
    columns: { author: string; count: string; pct: string }
  }>()

  const { dateTime } = useTimeFormat()

  // WorkTable columns take `slot` (alias of `template`) for a custom cell.
  const tableColumns = computed(() => [
    { prop: 'name', label: props.columns.author, slot: 'author' },
    { prop: 'count', label: props.columns.count },
    { prop: 'pct', label: props.columns.pct, slot: 'pct' },
  ])
</script>

<template>
  <el-card :header="title">
    <template #header-extra>
      <slot name="header-extra" />
    </template>

    <el-alert
      v-if="error"
      type="error"
      :title="error"
      show-icon
      style="margin-bottom: 0.75rem"
    />

    <!-- Loading (and no data yet) -->
    <el-empty
      v-if="loading && asOf === null"
      icon="spinner"
      :description="loadingText"
    />

    <!-- 503: the source is not configured or not collected yet -->
    <el-empty
      v-else-if="notReady && asOf === null"
      :icon="notReadyIcon"
      :description="notReadyText"
    />

    <!-- A self-scope user whose GitLab identity wasn't matched -->
    <el-empty
      v-else-if="noMatch"
      icon="question-circle"
      :description="noMatchText"
    />

    <template v-else-if="asOf !== null">
      <div class="headline">
        <div class="headline__pct">
          {{ fmtPct(pct) }}
        </div>
        <div class="headline__meta">
          <el-tag
            size="small"
            :type="isOrg ? undefined : 'info'"
          >
            {{ scopeLabel }}
          </el-tag>
          <span class="muted">{{ countText }}</span>
          <span class="muted">{{ asOfLabel }} {{ dateTime(asOf) }}</span>
        </div>
      </div>

      <!-- Admin/org scope only: the per-author breakdown. The margin sits on our own wrapper:
           WorkTable (inheritAttrs: false) hands a `class` to its inner table, which does not
           carry this component's scoped-style attribute, so a scoped rule there never matches. -->
      <div
        v-if="isOrg && rows.length"
        class="authors"
      >
        <WorkTable
          :data="rows"
          :columns="tableColumns"
          row-key="email"
        >
          <template #author="{ row }">
            <strong>{{ row.name }}</strong>
            <span class="muted">{{ row.email }}</span>
          </template>
          <template #pct="{ row }">
            {{ fmtPct(row.pct) }}
          </template>
        </WorkTable>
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

  .authors {
    margin-top: 1rem;
  }

  .muted {
    color: var(--el-text-color-secondary, #6b7280);
    font-size: 0.82rem;
    margin-left: 0.4rem;
  }
</style>
