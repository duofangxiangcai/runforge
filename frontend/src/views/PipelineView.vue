<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import WorkTable from '@/components/WorkTable.vue'
  import { computed, onMounted, watch } from 'vue'
  import { useRoute, useRouter } from 'vue-router'
  import { useI18n } from '@/i18n/composable'
  import PageHeader from '@/components/PageHeader.vue'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import { usePoller } from '@/composables/usePoller'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import { runPageLocation } from '@/pipeline/runPageLink'
  import { useWorkflowStore } from '@/stores/workflow'
  import HealthAlertList from '@/workflow/components/HealthAlertList.vue'
  import RunStatusTag from '@/workflow/components/RunStatusTag.vue'
  import WorkflowControls from '@/workflow/components/WorkflowControls.vue'
  import type { BoardRow, HoldReason, RunListRow, RunState } from '@/workflow/contract'
  import { intervalLabel } from '@/workflow/runStatus'

  // The pipeline page over the new engine's views: the board (GET /api/board), open HealthAlerts,
  // dispatch holds and quarantines (GET /api/workflows), and the Run list (GET /api/runs). The
  // filters live in the URL (`workflow`, `state`, `cause`), so a link reproduces the view.

  const REFRESH_MS = 30_000
  const STATES: RunState[] = ['active', 'held', 'done', 'cancelled']
  const CAUSES: HoldReason[] = [
    'decision',
    'question',
    'limit',
    'failure',
    'stopped',
    'outOfRepo',
    'awaiting',
    'interrupt',
  ]

  const store = useWorkflowStore()
  const route = useRoute()
  const router = useRouter()
  const { t } = useI18n()
  const { dateTime } = useTimeFormat()

  const one = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined)
  const filter = computed(() => ({
    workflow: one(route.query.workflow),
    state: one(route.query.state),
    cause: one(route.query.cause),
  }))

  function setFilter(key: 'workflow' | 'state' | 'cause', value: unknown) {
    const query = { ...route.query, [key]: one(value) }
    void router.push({ query })
  }

  const workflowOptions = computed(() => [
    { label: t('runViews.common.anyWorkflow'), value: '' },
    ...store.workflows.map((w) => ({ label: w.name, value: w.name })),
  ])
  const stateOptions = computed(() => [
    { label: t('runViews.common.anyState'), value: '' },
    ...STATES.map((s) => ({ label: t(`runViews.state.${s}`), value: s })),
  ])
  const causeOptions = computed(() => [
    { label: t('runViews.common.anyCause'), value: '' },
    ...CAUSES.map((c) => ({ label: t(`runViews.status.hold.${c}`), value: c })),
  ])

  const board = computed(() =>
    store.board.filter((b) => !filter.value.workflow || b.workflowName === filter.value.workflow),
  )
  const heldDispatch = computed(() => store.dispatchHolds.filter((h) => h.isOn))
  const quarantined = computed(() => store.workflows.filter((w) => w.quarantined > 0))

  const boardColumns = computed(() => [
    { prop: 'workflowName', label: t('runViews.col.workflow'), width: 160 },
    { prop: 'station', label: t('runViews.col.station'), minWidth: 160 },
    { prop: 'state', label: t('runViews.col.status'), slot: 'status', minWidth: 180 },
    { prop: 'runs', label: t('runViews.col.runs'), width: 90 },
    { prop: 'oldestHold', label: t('runViews.col.oldestHold'), slot: 'oldestHold', width: 170 },
  ])
  const runColumns = computed(() => [
    { prop: 'ticketRef', label: t('runViews.col.ticket'), slot: 'ticket', minWidth: 140 },
    { prop: 'repo', label: t('runViews.col.repo'), minWidth: 180, showOverflowTooltip: true },
    { prop: 'workflowRef', label: t('runViews.col.workflow'), width: 140 },
    { prop: 'station', label: t('runViews.col.station'), minWidth: 140 },
    { prop: 'state', label: t('runViews.col.status'), slot: 'status', minWidth: 180 },
    { prop: 'holdSince', label: t('runViews.col.since'), slot: 'since', width: 110 },
    { prop: 'openAlerts', label: t('runViews.col.alerts'), width: 90 },
    { prop: 'createdAt', label: t('runViews.col.created'), slot: 'created', width: 170 },
  ])

  async function refresh() {
    store.filter = { ...filter.value }
    await Promise.all([
      store.loadWorkflows(),
      store.loadBoard(),
      store.loadRuns(),
      store.loadAlerts(),
    ])
    if (store.boardError || store.runsError)
      throw new Error(store.boardError ?? store.runsError ?? '')
  }

  const poller = usePoller(refresh, { intervalMs: REFRESH_MS })

  watch(filter, () => {
    store.filter = { ...filter.value }
    void store.loadRuns()
  })

  onMounted(() => {
    poller.start()
    void refresh().catch(() => undefined)
  })
</script>

<template>
  <AppPage>
    <template #header>
      <PageHeader
        :title="t('runViews.board.title')"
        :subtitle="t('runViews.board.description')"
      >
        <template #actions>
          <el-button
            icon="sync-alt"
            :aria-label="t('runViews.common.refresh')"
            :title="t('runViews.common.refresh')"
            data-test="refresh"
            @click="refresh().catch(() => undefined)"
          />
        </template>
      </PageHeader>
    </template>

    <div class="pipeline-page">
      <el-alert
        v-for="h in heldDispatch"
        :key="`dh-${h.workflowName}`"
        type="warning"
        :title="
          t('runViews.board.dispatchHeld', { workflow: h.workflowName, reason: h.reason ?? '' })
        "
        data-test="dispatch-held"
      />
      <el-alert
        v-for="w in quarantined"
        :key="`q-${w.name}`"
        type="warning"
        :title="t('runViews.board.quarantined', { workflow: w.name, n: w.quarantined })"
      />

      <WorkflowControls
        v-if="store.workflows.length > 0"
        :view="{
          workflows: store.workflows,
          quarantines: store.quarantines,
          dispatchHolds: store.dispatchHolds,
        }"
        @changed="refresh().catch(() => undefined)"
      />

      <el-card
        v-if="store.alerts.length > 0"
        :title="t('runViews.alerts.title')"
      >
        <HealthAlertList :alerts="store.alerts" />
      </el-card>

      <el-card :header="t('runViews.board.stations')">
        <LoadErrorAlert
          v-if="store.boardError"
          :title="t('runViews.common.loadFailed')"
          :detail="store.boardError"
          @retry="store.loadBoard()"
        />
        <el-empty
          v-else-if="board.length === 0"
          :description="t('runViews.common.empty')"
        />
        <WorkTable
          v-else
          :data="board"
          :columns="boardColumns"
          data-test="board"
        >
          <template #status="{ row }">
            <RunStatusTag :row="row as BoardRow" />
          </template>
          <template #oldestHold="{ row }">
            {{ row.oldestHold ? dateTime(row.oldestHold) : '' }}
          </template>
        </WorkTable>
      </el-card>

      <el-card :header="t('runViews.board.runs')">
        <div class="pipeline-filters">
          <el-select
            :model-value="filter.workflow ?? ''"
            :clearable="false"
            :filterable="false"
            data-test="filter-workflow"
            @update:model-value="(v: unknown) => setFilter('workflow', v)"
          >
            <el-option
              v-for="opt in workflowOptions"
              :key="opt.value"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
          <el-select
            :model-value="filter.state ?? ''"
            :clearable="false"
            :filterable="false"
            data-test="filter-state"
            @update:model-value="(v: unknown) => setFilter('state', v)"
          >
            <el-option
              v-for="opt in stateOptions"
              :key="opt.value"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
          <el-select
            :model-value="filter.cause ?? ''"
            :clearable="false"
            :filterable="false"
            data-test="filter-cause"
            @update:model-value="(v: unknown) => setFilter('cause', v)"
          >
            <el-option
              v-for="opt in causeOptions"
              :key="opt.value"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
        </div>
        <LoadErrorAlert
          v-if="store.runsError"
          :title="t('runViews.common.loadFailed')"
          :detail="store.runsError"
          @retry="store.loadRuns()"
        />
        <el-empty
          v-else-if="store.runs.length === 0 && !store.loading"
          :description="t('runViews.common.empty')"
        />
        <WorkTable
          v-else
          :data="store.runs"
          :columns="runColumns"
          row-key="runId"
          data-test="runs"
        >
          <template #ticket="{ row }">
            <RouterLink
              v-if="row.runId"
              :to="runPageLocation(row.runId)"
              :data-test="`run-${row.runId}`"
            >
              {{ row.ticketRef }}
            </RouterLink>
          </template>
          <template #status="{ row }">
            <RunStatusTag :row="row as RunListRow" />
          </template>
          <template #since="{ row }">
            {{ intervalLabel(row.heldFor, t) }}
          </template>
          <template #created="{ row }">
            {{ dateTime(row.createdAt) }}
          </template>
        </WorkTable>
      </el-card>
    </div>
  </AppPage>
</template>

<style scoped>
  .pipeline-page {
    display: grid;
    gap: var(--spacing-xl);
    min-width: 0;
  }

  .pipeline-filters {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-sm);
    margin-bottom: var(--spacing-sm);
  }

  /* Element Plus el-select defaults to 100% of its parent; inside the flex row that makes every
     filter take a full line. Give each a compact fixed width so the three filters stay on one row. */
  .pipeline-filters :deep(.el-select) {
    width: 160px;
  }
</style>
