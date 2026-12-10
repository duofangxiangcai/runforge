<script setup lang="ts">
  import { computed } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import type { RunListRow } from '@/workflow/contract'
  import { runStatus } from '@/workflow/runStatus'

  const props = defineProps<{
    row: Pick<RunListRow, 'state' | 'holdReason'> &
      Partial<Pick<RunListRow, 'visitStage' | 'terminalKind' | 'deferralCause'>>
  }>()
  const { t } = useI18n()
  const status = computed(() => runStatus(props.row))
</script>

<template>
  <el-tag
    :type="status.tag || undefined"
    size="small"
    data-test="run-status"
  >
    {{ t(status.key) }}
  </el-tag>
</template>
