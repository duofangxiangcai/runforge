<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import WorkTable from '@/components/WorkTable.vue'
  import { computed } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import type {
    DiagnosticCategory,
    DiagnosticCheck,
    DiagnosticStatus,
  } from '@/diagnostics/contract'

  const props = defineProps<{ checks: DiagnosticCheck[]; askable?: boolean }>()
  defineEmits<{ ask: [check: DiagnosticCheck] }>()

  const { t } = useI18n()

  const CATEGORIES: DiagnosticCategory[] = [
    'access',
    'database',
    'identity',
    'source',
    'model',
    'runtime',
    'observability',
    'config',
    'version',
  ]
  // Worst first, so a failure is never below the fold of its group.
  const STATUSES: DiagnosticStatus[] = ['fail', 'warn', 'ok', 'not-configured']
  const TAG: Record<DiagnosticStatus, 'success' | 'warning' | 'danger' | 'info'> = {
    ok: 'success',
    warn: 'warning',
    fail: 'danger',
    'not-configured': 'info',
  }
  const ICON: Record<DiagnosticStatus, string> = {
    ok: 'check-circle',
    warn: 'exclamation-triangle',
    fail: 'times-circle',
    'not-configured': 'minus-circle',
  }

  const groups = computed(() =>
    CATEGORIES.map((category) => ({
      category,
      rows: props.checks
        .filter((c) => c.category === category)
        .sort((a, b) => STATUSES.indexOf(a.status) - STATUSES.indexOf(b.status)),
    })).filter((g) => g.rows.length > 0),
  )

  const counts = computed(() =>
    STATUSES.map((status) => ({
      status,
      n: props.checks.filter((c) => c.status === status).length,
    })),
  )

  const columns = computed(() => [
    { prop: 'status', label: t('diagnostics.columns.status'), slot: 'status', width: 170 },
    { prop: 'label', label: t('diagnostics.columns.component'), slot: 'component', minWidth: 200 },
    { prop: 'latencyMs', label: t('diagnostics.columns.latency'), slot: 'latency', width: 110 },
    { prop: 'reason', label: t('diagnostics.columns.reason'), minWidth: 260 },
    { prop: 'hint', label: t('diagnostics.columns.hint'), minWidth: 260 },
    ...(props.askable ? [{ prop: 'ask', label: '', slot: 'ask', width: 130 }] : []),
  ])
</script>

<template>
  <div>
    <p data-test="diagnostics-summary">
      <el-tag
        v-for="c in counts"
        :key="c.status"
        :type="TAG[c.status]"
        :data-test="`diagnostics-count-${c.status}`"
      >
        {{ t(`diagnostics.status.${c.status}`) }} {{ c.n }}
      </el-tag>
    </p>

    <section
      v-for="g in groups"
      :key="g.category"
      class="diagnostics__group"
    >
      <h3>{{ t(`diagnostics.category.${g.category}`) }}</h3>
      <WorkTable
        :data="g.rows"
        :columns="columns"
        row-key="id"
      >
        <template #status="{ row }">
          <el-tag
            :type="TAG[(row as DiagnosticCheck).status]"
            size="small"
          >
            <AppIcon :name="ICON[(row as DiagnosticCheck).status]" />
            {{ t(`diagnostics.status.${(row as DiagnosticCheck).status}`) }}
          </el-tag>
        </template>
        <template #component="{ row }">
          <span :data-test="`diag-row-${(row as DiagnosticCheck).id}`">
            {{ (row as DiagnosticCheck).label }}
          </span>
        </template>
        <template #latency="{ row }">
          <template v-if="(row as DiagnosticCheck).latencyMs !== undefined">
            {{ (row as DiagnosticCheck).latencyMs }} ms
          </template>
        </template>
        <template #ask="{ row }">
          <el-button
            v-if="
              (row as DiagnosticCheck).status === 'fail' ||
              (row as DiagnosticCheck).status === 'warn'
            "
            :data-test="`diag-ask-${(row as DiagnosticCheck).id}`"
            @click="$emit('ask', row as DiagnosticCheck)"
          >
            {{ t('diagnostics.ask') }}
          </el-button>
        </template>
      </WorkTable>
    </section>
  </div>
</template>

<style scoped>
  .diagnostics__group {
    margin-top: var(--spacing-md);
  }
</style>
