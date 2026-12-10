<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import WorkTable from '@/components/WorkTable.vue'
  import { computed, onMounted, ref } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import PageHeader from '@/components/PageHeader.vue'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import { runPageLocation } from '@/pipeline/runPageLink'
  import ActionDialog from '@/workflow/components/ActionDialog.vue'
  import RunStatusTag from '@/workflow/components/RunStatusTag.vue'
  import type { ActionRequest, HoldReason, PendingItemRow, RunListRow } from '@/workflow/contract'
  import { intervalLabel } from '@/workflow/runStatus'
  import { fetchPendingItems, fetchRuns } from '@/workflow/runViewsApi'

  // To do: the runs held for a person (a Hold whose reason a person releases) and the PendingItems,
  // which outlive their Run (HAC §3.3, GET /api/pending-items). Who may act is decided by the
  // admit pipeline when the action is sent, so this lists every open item rather than guessing.
  // A held run is acted on from its Run page; a PendingItem's declared actions are sent from here
  // (`pendingItem.act` with the item's version as the staleness token).

  const PERSON_REASONS: ReadonlySet<HoldReason> = new Set([
    'decision',
    'question',
    'failure',
    'limit',
    'stopped',
    'outOfRepo',
    'interrupt',
  ])

  const { t } = useI18n()
  const { dateTime } = useTimeFormat()

  const held = ref<RunListRow[]>([])
  const items = ref<PendingItemRow[]>([])
  const showDone = ref(false)
  const error = ref<string | null>(null)
  const loading = ref(false)

  async function load() {
    loading.value = true
    error.value = null
    try {
      const [runs, pending] = await Promise.all([fetchRuns({ state: 'held' }), fetchPendingItems()])
      held.value = runs.filter((r) => r.holdReason !== null && PERSON_REASONS.has(r.holdReason))
      items.value = pending
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
    } finally {
      loading.value = false
    }
  }

  const shownItems = computed(() =>
    showDone.value
      ? items.value
      : items.value.filter((i) => i.state === 'open' || i.state === 'acting'),
  )

  const heldColumns = computed(() => [
    { prop: 'ticketRef', label: t('runViews.col.ticket'), slot: 'ticket', minWidth: 140 },
    { prop: 'repo', label: t('runViews.col.repo'), minWidth: 180, showOverflowTooltip: true },
    { prop: 'station', label: t('runViews.col.station'), minWidth: 130 },
    { prop: 'holdReason', label: t('runViews.col.status'), slot: 'status', minWidth: 180 },
    { prop: 'heldFor', label: t('runViews.col.since'), slot: 'since', width: 110 },
  ])
  const itemColumns = computed(() => [
    { prop: 'station', label: t('runViews.col.station'), minWidth: 130 },
    { prop: 'ticketRef', label: t('runViews.col.ticket'), minWidth: 120 },
    { prop: 'fromKind', label: t('runViews.col.kind'), width: 120 },
    { prop: 'state', label: t('runViews.col.state'), width: 100 },
    { prop: 'findings', label: t('runViews.col.findings'), slot: 'findings', minWidth: 220 },
    { prop: 'runId', label: t('runViews.col.run'), slot: 'run', width: 120 },
    { prop: 'createdAt', label: t('runViews.col.created'), slot: 'created', width: 170 },
    { prop: 'actions', label: t('runViews.col.actions'), slot: 'ops', minWidth: 180 },
  ])

  const itemActions = (row: PendingItemRow): string[] =>
    row.state === 'open' && Array.isArray(row.actions)
      ? row.actions.filter((a): a is string => typeof a === 'string')
      : []
  const acting = ref<{ item: PendingItemRow; name: string } | null>(null)
  const dialogOpen = ref(false)
  function act(item: PendingItemRow, name: string) {
    acting.value = { item, name }
    dialogOpen.value = true
  }
  function itemRequest(): Omit<ActionRequest, 'reason'> {
    const { item, name } = acting.value!
    return {
      action: 'pendingItem.act',
      target: { pendingItem: item.id, version: item.version },
      args: { action: name },
    }
  }

  onMounted(load)
</script>

<template>
  <AppPage>
    <template #header>
      <PageHeader
        :title="t('runViews.pending.title')"
        :subtitle="t('runViews.pending.description')"
      >
        <template #actions>
          <el-button
            icon="sync-alt"
            :loading="loading"
            :aria-label="t('runViews.common.refresh')"
            :title="t('runViews.common.refresh')"
            data-test="refresh"
            @click="load"
          />
        </template>
      </PageHeader>
    </template>

    <LoadErrorAlert
      v-if="error"
      :title="t('runViews.common.loadFailed')"
      :detail="error"
      @retry="load"
    />

    <div class="todo-page">
      <el-card :header="t('runViews.pending.heldRuns')">
        <el-empty
          v-if="held.length === 0"
          :description="t('runViews.common.empty')"
        />
        <WorkTable
          v-else
          :data="held"
          :columns="heldColumns"
          row-key="runId"
          data-test="held-runs"
        >
          <template #ticket="{ row }">
            <RouterLink
              v-if="row.runId"
              :to="runPageLocation(row.runId)"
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
        </WorkTable>
      </el-card>

      <el-card :header="t('runViews.pending.items')">
        <el-checkbox
          v-model="showDone"
          :label="t('runViews.pending.showDone')"
          data-test="show-done"
        />
        <el-empty
          v-if="shownItems.length === 0"
          :description="t('runViews.common.empty')"
        />
        <WorkTable
          v-else
          :data="shownItems"
          :columns="itemColumns"
          row-key="id"
          data-test="pending-items"
        >
          <template #findings="{ row }">
            <code class="todo-json">{{ JSON.stringify(row.findings) }}</code>
          </template>
          <template #run="{ row }">
            <RouterLink
              v-if="row.runId"
              :to="runPageLocation(row.runId)"
            >
              {{ row.runId.slice(0, 8) }}
            </RouterLink>
          </template>
          <template #created="{ row }">
            {{ dateTime(row.createdAt) }}
          </template>
          <template #ops="{ row }">
            <el-button
              v-for="name in itemActions(row as PendingItemRow)"
              :key="name"
              link
              :data-test="`item-${row.id}-${name}`"
              @click="act(row as PendingItemRow, name)"
            >
              {{ name }}
            </el-button>
          </template>
        </WorkTable>
      </el-card>
    </div>

    <ActionDialog
      v-if="acting"
      v-model="dialogOpen"
      :request="itemRequest"
      :title="
        t('manualTasks.actionTitle', {
          action: t('runActions.action.pendingItem.act'),
          name: acting.name,
        })
      "
      @done="load"
    />
  </AppPage>
</template>

<style scoped>
  .todo-page {
    display: grid;
    min-width: 0;
    gap: var(--spacing-xl);
  }

  .todo-json {
    font-size: var(--font-size-sm, 12px);
    overflow-wrap: anywhere;
  }
</style>
