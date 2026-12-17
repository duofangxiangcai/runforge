<script setup lang="ts">
  import WorkTable from '@/components/WorkTable.vue'
  import { computed, ref } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import type { HumanActionName } from '@/workflow/contract'
  import type { LedgerEntryRow } from '@/workflow/genericViewsApi'
  import { useHumanAction } from '@/workflow/useHumanAction'

  // The generic Ledger: the entries of any Ledger (accepted-specs, quarantine, flake, release, docs,
  // ...). With `editable` each row offers the human edits (K-238): clear an open entry, reopen a
  // cleared one, promote an open one, each sent as `ledger.*` with the entry's version and a reason.
  // Which Ledgers declare which edits is the workflow's business; the admit pipeline refuses the rest.
  const props = defineProps<{ entries: LedgerEntryRow[]; editable?: boolean }>()
  const emit = defineEmits<{ acted: [] }>()
  const { t } = useI18n()
  const { dateTime } = useTimeFormat()
  const { busy, act } = useHumanAction(() => emit('acted'))
  const reason = ref('')

  const columns = computed(() => [
    { prop: 'ledger', label: t('genericViews.ledger.ledger'), width: 140 },
    { prop: 'key', label: t('genericViews.ledger.key'), minWidth: 200, showOverflowTooltip: true },
    { prop: 'state', label: t('genericViews.ledger.state'), width: 100 },
    { prop: 'payload', label: t('genericViews.ledger.payload'), slot: 'payload', minWidth: 260 },
    { prop: 'updatedAt', label: t('genericViews.ledger.updated'), slot: 'updated', width: 170 },
    ...(props.editable
      ? [{ prop: 'edit', label: t('genericViews.ledger.edit'), slot: 'edit', width: 230 }]
      : []),
  ])

  function editsOf(row: LedgerEntryRow): HumanActionName[] {
    return row.state === 'open' ? ['ledger.clear', 'ledger.promote'] : ['ledger.reopen']
  }

  function send(row: LedgerEntryRow, action: HumanActionName) {
    void act({
      action,
      target: {
        ledger: { station: row.ownerStation, name: row.ledger, key: row.key },
        version: row.version,
      },
      reason: reason.value.trim(),
    })
  }
</script>

<template>
  <div
    class="ledger"
    data-test="ledger-table"
  >
    <el-form-item
      v-if="editable"
      :label="t('genericViews.reason')"
    >
      <el-input
        v-model="reason"
        :placeholder="t('genericViews.ledger.reasonPlaceholder')"
        data-test="ledger-reason"
      />
    </el-form-item>
    <el-empty
      v-if="entries.length === 0"
      :description="t('runViews.common.empty')"
    />
    <WorkTable
      v-else
      :data="entries"
      :columns="columns"
    >
      <template #payload="{ row }">
        <code class="ledger__json">{{ JSON.stringify(row.payload) }}</code>
      </template>
      <template #updated="{ row }">
        {{ dateTime(row.updatedAt) }}
      </template>
      <template #edit="{ row }">
        <el-button
          v-for="a in editsOf(row as LedgerEntryRow)"
          :key="a"
          type="default"
          :loading="busy === a"
          :disabled="reason.trim() === '' || busy !== null"
          :data-test="`ledger-${a}`"
          @click="send(row as LedgerEntryRow, a)"
        >
          {{ t(`genericViews.action.${a}`) }}
        </el-button>
      </template>
    </WorkTable>
  </div>
</template>

<style scoped>
  .ledger__json {
    font-size: var(--font-size-sm);
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
</style>
