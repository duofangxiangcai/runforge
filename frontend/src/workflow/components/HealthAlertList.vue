<script setup lang="ts">
  import WorkTable from '@/components/WorkTable.vue'
  import { computed } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import type { HealthAlertRow } from '@/workflow/contract'

  // Open HealthAlerts (HLT `hlt_open_alerts`), on the pipeline page and on a Run's page.
  defineProps<{ alerts: HealthAlertRow[] }>()
  const { t } = useI18n()
  const { dateTime } = useTimeFormat()

  const columns = computed(() => [
    { prop: 'subject', label: t('runViews.col.subject'), minWidth: 180 },
    { prop: 'cause', label: t('runViews.col.cause'), minWidth: 200, showOverflowTooltip: true },
    { prop: 'since', label: t('runViews.col.since'), slot: 'since', width: 170 },
    { prop: 'lastSeen', label: t('runViews.col.lastSeen'), slot: 'lastSeen', width: 170 },
    { prop: 'runbookUrl', label: t('runViews.col.runbook'), slot: 'runbook', width: 120 },
  ])
</script>

<template>
  <el-empty
    v-if="alerts.length === 0"
    :description="t('runViews.alerts.none')"
  />
  <WorkTable
    v-else
    :data="alerts"
    :columns="columns"
    row-key="id"
    data-test="health-alerts"
  >
    <template #since="{ row }">
      {{ dateTime(row.since) }}
    </template>
    <template #lastSeen="{ row }">
      {{ dateTime(row.lastSeen) }}
    </template>
    <template #runbook="{ row }">
      <a
        v-if="row.runbookUrl"
        :href="row.runbookUrl"
        target="_blank"
        rel="noopener"
      >
        {{ t('runViews.common.open') }}
      </a>
    </template>
  </WorkTable>
</template>
