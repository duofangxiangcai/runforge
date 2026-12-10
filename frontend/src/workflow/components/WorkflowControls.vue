<script setup lang="ts">
  import WorkTable from '@/components/WorkTable.vue'
  import { computed, ref } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import ActionDialog from '@/workflow/components/ActionDialog.vue'
  import type {
    ActionRequest,
    ActionTarget,
    HumanActionName,
    WorkflowsView,
  } from '@/workflow/contract'

  // The per-workflow switches (GET /api/workflows): dispatchHold on/off, and an open quarantine's
  // revalidate / dismiss (D-13.11). Each goes through POST /api/actions with a reason.
  const props = defineProps<{ view: WorkflowsView }>()
  const emit = defineEmits<{ changed: [] }>()
  const { t } = useI18n()

  const rows = computed(() =>
    props.view.workflows.map((w) => ({
      ...w,
      held: props.view.dispatchHolds.find((h) => h.workflowName === w.name && h.isOn) ?? null,
    })),
  )
  const columns = computed(() => [
    { prop: 'name', label: t('runViews.col.workflow'), minWidth: 160 },
    { prop: 'active', label: t('runActions.workflows.active'), width: 130 },
    { prop: 'held', label: t('runActions.workflows.dispatch'), slot: 'dispatch', minWidth: 200 },
    { prop: 'ops', label: t('runViews.col.actions'), slot: 'ops', width: 180 },
  ])
  const quarantineColumns = computed(() => [
    { prop: 'name', label: t('runViews.col.workflow'), width: 160 },
    { prop: 'errors', label: t('runActions.workflows.errors'), slot: 'errors', minWidth: 300 },
    { prop: 'ops', label: t('runViews.col.actions'), slot: 'ops', width: 220 },
  ])
  const errorText = (errors: unknown) =>
    Array.isArray(errors)
      ? errors.map((e) => (e as { message?: string }).message ?? JSON.stringify(e)).join('; ')
      : JSON.stringify(errors)

  const open = ref(false)
  const pending = ref<{ action: HumanActionName; target: ActionTarget }>({
    action: 'dispatchHold.on',
    target: { workflow: '' },
  })
  function act(action: HumanActionName, target: ActionTarget) {
    pending.value = { action, target }
    open.value = true
  }
  const request = (): Omit<ActionRequest, 'reason'> => ({ ...pending.value })
</script>

<template>
  <el-card
    :header="t('runActions.workflows.title')"
    data-test="workflow-controls"
  >
    <WorkTable
      :data="rows"
      :columns="columns"
      row-key="name"
    >
      <template #dispatch="{ row }">
        {{
          row.held
            ? t('runActions.workflows.heldWithReason', {
                state: t('runActions.workflows.held'),
                reason: row.held.reason ?? '',
              })
            : t('runActions.workflows.running')
        }}
      </template>
      <template #ops="{ row }">
        <el-button
          link
          :data-test="`dispatch-${row.name}`"
          @click="act(row.held ? 'dispatchHold.off' : 'dispatchHold.on', { workflow: row.name })"
        >
          {{
            t(row.held ? 'runActions.action.dispatchHold.off' : 'runActions.action.dispatchHold.on')
          }}
        </el-button>
      </template>
    </WorkTable>

    <template v-if="view.quarantines.length > 0">
      <h4 class="controls-sub">{{ t('runActions.workflows.quarantines') }}</h4>
      <WorkTable
        :data="view.quarantines"
        :columns="quarantineColumns"
        row-key="sourceId"
      >
        <template #errors="{ row }">
          <span class="controls-errors">{{ errorText(row.errors) }}</span>
        </template>
        <template #ops="{ row }">
          <el-button
            link
            @click="act('operator.revalidateQuarantine', { quarantine: row.sourceId })"
          >
            {{ t('runActions.action.operator.revalidateQuarantine') }}
          </el-button>
          <el-button
            link
            @click="act('operator.dismissQuarantine', { quarantine: row.sourceId })"
          >
            {{ t('runActions.action.operator.dismissQuarantine') }}
          </el-button>
        </template>
      </WorkTable>
    </template>
  </el-card>

  <ActionDialog
    v-model="open"
    :request="request"
    @done="emit('changed')"
  />
</template>

<style scoped>
  .controls-sub {
    margin: var(--spacing-md) 0 var(--spacing-xs);
  }

  .controls-errors {
    font-size: var(--font-size-sm, 12px);
    overflow-wrap: anywhere;
  }
</style>
