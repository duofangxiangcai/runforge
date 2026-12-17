<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import AppPage from '@/components/AppPage.vue'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import PageHeader from '@/components/PageHeader.vue'
  import { usePoller } from '@/composables/usePoller'
  import { useI18n } from '@/i18n/composable'
  import { useWorkflowStore } from '@/stores/workflow'
  import { computed, onMounted, ref, watch } from 'vue'
  import { useRoute, useRouter } from 'vue-router'
  import HealthAlertList from '@/workflow/components/HealthAlertList.vue'
  import RunCard from '@/workflow/components/RunCard.vue'
  import StationFlow from '@/workflow/components/StationFlow.vue'
  import WorkflowControls from '@/workflow/components/WorkflowControls.vue'
  import type { HoldReason, RunListRow, RunState } from '@/workflow/contract'
  import {
    isDefinedStation,
    isOffLineStation,
    orderStations,
    stationIcon,
    stationLabel,
    type FlowRow,
  } from '@/workflow/stationDisplay'

  // The pipeline page over the new engine's views: the board (GET /api/board), open HealthAlerts,
  // dispatch holds and quarantines (GET /api/workflows), and the Run list (GET /api/runs). The
  // filters live in the URL (`workflow`, `state`, `cause`, `station`), so a link reproduces the view.
  //
  // The page leads with the line itself: one card per station, with the runs working there and the
  // runs held there, then the runs as cards that say where each one stands. The board counts the
  // stations; picking one filters the run list. `station` is applied here, not by the server: the
  // Run list's filter takes workflow, state and cause only.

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

  const one = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined)
  const filter = computed(() => ({
    workflow: one(route.query.workflow),
    state: one(route.query.state),
    cause: one(route.query.cause),
    station: one(route.query.station),
  }))
  // What the Run list's own filter takes; `station` stays out of it.
  const serverFilter = computed(() => ({
    workflow: filter.value.workflow,
    state: filter.value.state,
    cause: filter.value.cause,
  }))

  function setFilter(key: 'workflow' | 'state' | 'cause' | 'station', value: unknown) {
    const query = { ...route.query, [key]: one(value) }
    void router.push({ query })
  }

  function toggleState(state: RunState) {
    setFilter('state', filter.value.state === state ? undefined : state)
  }

  const stateOptions = computed(() => [
    { label: t('runViews.common.anyState'), value: '' },
    ...STATES.map((s) => ({ label: t(`runViews.state.${s}`), value: s })),
  ])
  const causeOptions = computed(() =>
    CAUSES.map((c) => ({ label: t(`runViews.status.hold.${c}`), value: c })),
  )

  const board = computed(() =>
    store.board.filter((b) => !filter.value.workflow || b.workflowName === filter.value.workflow),
  )
  const workflowNames = computed(() =>
    store.workflows
      .map((w) => w.name)
      .filter((name) => !filter.value.workflow || name === filter.value.workflow),
  )
  const heldDispatch = computed(() => store.dispatchHolds.filter((h) => h.isOn))
  const quarantined = computed(() => store.workflows.filter((w) => w.quarantined > 0))

  // The whole-line switch draws every station the line's definition names, not only the ones a run
  // stands on right now, so a line can be read end to end. On by default: the definition is the line,
  // and an idle station is part of it. A workflow with no definition has nothing to add.
  const wholeLine = ref(true)

  const olderOf = (a: string | null, b: string | null) => (!a ? b : !b ? a : a < b ? a : b)

  const flowRows = computed<FlowRow[]>(() => {
    // workflow -> station -> counts: one row of the flow per workflow, so two lines never share a
    // station card (the lines' own stations differ, and merging them would invent a line).
    type Counts = { active: number; held: number; oldestHold: string | null }
    const lines = new Map<string, Map<string, Counts>>()
    const ensure = (workflow: string, station: string) => {
      const stations = lines.get(workflow) ?? new Map<string, Counts>()
      lines.set(workflow, stations)
      const node = stations.get(station) ?? { active: 0, held: 0, oldestHold: null }
      stations.set(station, node)
      return node
    }

    if (!store.boardError) {
      for (const row of board.value) {
        const node = ensure(row.workflowName, row.station)
        if (row.state === 'active') node.active += row.runs
        else if (row.state === 'held') {
          node.held += row.runs
          node.oldestHold = olderOf(node.oldestHold, row.oldestHold)
        }
      }
    } else {
      // The board read failed: count what the Run list carries instead, so the page still shows
      // where the runs stand. That list is filtered by state and cause, so these are a lower bound.
      for (const run of store.runs) {
        if (run.state !== 'active' && run.state !== 'held') continue
        const node = ensure(run.workflowName, run.station)
        if (run.state === 'active') node.active += 1
        else {
          node.held += 1
          node.oldestHold = olderOf(node.oldestHold, run.holdSince)
        }
      }
    }

    // A workflow whose definition is known but that has no run right now still gets its row, so a
    // quiet line is not mistaken for a missing one.
    if (wholeLine.value)
      for (const name of workflowNames.value)
        if (store.definitions[name] && !lines.has(name)) lines.set(name, new Map())

    return [...lines].map(([name, stations]) => {
      const definition = store.definitions[name] ?? null
      const seen = [...stations.keys()]
      const declared = definition?.stations.map((s) => s.id) ?? []
      const ids = wholeLine.value && definition ? [...seen, ...declared] : seen
      return {
        key: name,
        title: name,
        defined: definition !== null,
        custom: definition !== null && seen.some((id) => !isDefinedStation(definition, id)),
        nodes: orderStations(definition, ids).map((id) => {
          const node = stations.get(id)
          return {
            id,
            icon: stationIcon(definition, id),
            offLine: isOffLineStation(definition, id),
            active: node?.active ?? 0,
            held: node?.held ?? 0,
            oldestHold: node?.oldestHold ?? null,
            unseen: !node,
          }
        }),
      }
    })
  })

  // Each run's card draws the line it belongs to: the stations of its workflow's definition, plus
  // every station a run of that workflow stands on that the definition does not name.
  const rails = computed(() => {
    const map = new Map<string, string[]>()
    for (const row of flowRows.value) {
      const ids = row.nodes.map((n) => n.id)
      for (const run of store.runs)
        if (run.workflowName === row.key && !ids.includes(run.station)) ids.push(run.station)
      map.set(row.key, orderStations(store.definitions[row.key] ?? null, ids))
    }
    return map
  })

  const selectedStationLabel = computed(() =>
    filter.value.station ? stationLabel(filter.value.station, t) : '',
  )

  const kpis = computed(() => {
    let active = 0
    let held = 0
    let busy = 0
    for (const row of flowRows.value)
      for (const node of row.nodes) {
        active += node.active
        held += node.held
        if (node.active + node.held > 0) busy += 1
      }
    return { active, held, busy, alerts: store.alerts.length }
  })

  const runs = computed(() =>
    store.runs.filter((r) => !filter.value.station || r.station === filter.value.station),
  )

  const byTime = (key: 'holdSince' | 'createdAt' | 'endedAt', descending: boolean) => {
    return (a: RunListRow, b: RunListRow) => {
      const left = a[key] ?? ''
      const right = b[key] ?? ''
      return descending ? right.localeCompare(left) : left.localeCompare(right)
    }
  }

  // Held runs first (the longest wait at the top), then the ones at work, then the ended ones.
  const groups = computed(() => {
    const of = (states: RunState[]) => runs.value.filter((r) => states.includes(r.state))
    return [
      {
        key: 'attention',
        icon: 'WarningFilled',
        rows: of(['held']).sort(byTime('holdSince', false)),
      },
      { key: 'running', icon: 'VideoPlay', rows: of(['active']).sort(byTime('createdAt', true)) },
      {
        key: 'ended',
        icon: 'CircleCheck',
        rows: of(['done', 'cancelled']).sort(byTime('endedAt', true)),
      },
    ].filter((group) => group.rows.length > 0)
  })

  async function refresh() {
    store.filter = { ...serverFilter.value }
    // The definitions follow the workflow list: a name is read once, so this costs nothing on a poll.
    await store.loadWorkflows()
    await store.loadDefinitions()
    await Promise.all([store.loadBoard(), store.loadRuns(), store.loadAlerts()])
    if (store.boardError || store.runsError)
      throw new Error(store.boardError ?? store.runsError ?? '')
  }

  const poller = usePoller(refresh, { intervalMs: REFRESH_MS })

  watch(serverFilter, () => {
    store.filter = { ...serverFilter.value }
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

      <div
        v-if="store.workflows.length > 1"
        class="pipeline-page__workflows"
      >
        <el-radio-group
          :model-value="filter.workflow ?? ''"
          :aria-label="t('runViews.col.workflow')"
          data-test="filter-workflow"
          @update:model-value="(v: unknown) => setFilter('workflow', v)"
        >
          <el-radio-button value="">{{ t('runViews.common.anyWorkflow') }}</el-radio-button>
          <el-radio-button
            v-for="w in store.workflows"
            :key="w.name"
            :value="w.name"
          >
            {{ w.name }}
          </el-radio-button>
        </el-radio-group>
      </div>

      <div class="pipeline-kpis">
        <button
          type="button"
          class="pipeline-kpi"
          :class="{ 'is-on': filter.state === 'active' }"
          :aria-pressed="filter.state === 'active'"
          data-test="kpi-active"
          @click="toggleState('active')"
        >
          <span class="pipeline-kpi__icon is-active">
            <AppIcon name="VideoPlay" />
          </span>
          <span class="pipeline-kpi__text">
            <strong>{{ kpis.active }}</strong>
            <small>{{ t('runViews.state.active') }}</small>
          </span>
        </button>
        <button
          type="button"
          class="pipeline-kpi"
          :class="{ 'is-on': filter.state === 'held' }"
          :aria-pressed="filter.state === 'held'"
          data-test="kpi-held"
          @click="toggleState('held')"
        >
          <span class="pipeline-kpi__icon is-held">
            <AppIcon name="WarningFilled" />
          </span>
          <span class="pipeline-kpi__text">
            <strong>{{ kpis.held }}</strong>
            <small>{{ t('runViews.state.held') }}</small>
          </span>
        </button>
        <div class="pipeline-kpi">
          <span class="pipeline-kpi__icon">
            <AppIcon name="Grid" />
          </span>
          <span class="pipeline-kpi__text">
            <strong>{{ kpis.busy }}</strong>
            <small>{{ t('runViews.kpi.stations') }}</small>
          </span>
        </div>
        <div class="pipeline-kpi">
          <span class="pipeline-kpi__icon is-danger">
            <AppIcon name="Bell" />
          </span>
          <span class="pipeline-kpi__text">
            <strong>{{ kpis.alerts }}</strong>
            <small>{{ t('runViews.kpi.alerts') }}</small>
          </span>
        </div>
      </div>

      <section class="panel">
        <div class="panel__head">
          <div>
            <h3 class="panel__title">{{ t('runViews.flow.title') }}</h3>
            <p class="panel__hint">{{ t('runViews.flow.hint') }}</p>
          </div>
          <div class="panel__tools">
            <span class="pipeline-legend">
              <i class="is-active" />
              {{ t('runViews.flow.active') }}
            </span>
            <span class="pipeline-legend">
              <i class="is-held" />
              {{ t('runViews.flow.held') }}
            </span>
            <el-switch
              v-model="wholeLine"
              size="small"
              :aria-label="t('runViews.flow.wholeLine')"
              data-test="whole-line"
            />
            <span class="panel__switch-label">{{ t('runViews.flow.wholeLine') }}</span>
          </div>
        </div>

        <LoadErrorAlert
          v-if="store.boardError"
          :title="t('runViews.common.loadFailed')"
          :detail="store.boardError"
          @retry="store.loadBoard()"
        />
        <StationFlow
          v-if="flowRows.length > 0"
          :rows="flowRows"
          :selected="filter.station ?? null"
          @select="(id) => setFilter('station', id)"
        />
        <el-empty
          v-else
          :description="t('runViews.flow.empty')"
        />
        <p
          v-if="wholeLine"
          class="panel__note"
        >
          {{ t('runViews.flow.wholeLineNote') }}
        </p>
        <p
          v-if="store.boardError"
          class="panel__note"
        >
          {{ t('runViews.flow.boardFailed') }}
        </p>
      </section>

      <section class="panel">
        <div class="panel__head">
          <div>
            <h3 class="panel__title">{{ t('runViews.board.runs') }}</h3>
            <p class="panel__hint">{{ t('runViews.runs.hint') }}</p>
          </div>
          <div class="pipeline-filters">
            <el-radio-group
              :model-value="filter.state ?? ''"
              size="small"
              :aria-label="t('runViews.col.status')"
              data-test="filter-state"
              @update:model-value="(v: unknown) => setFilter('state', v)"
            >
              <el-radio-button
                v-for="opt in stateOptions"
                :key="opt.value"
                :value="opt.value"
              >
                {{ opt.label }}
              </el-radio-button>
            </el-radio-group>
            <el-select
              :model-value="filter.cause"
              size="small"
              clearable
              :filterable="false"
              :placeholder="t('runViews.common.anyCause')"
              :aria-label="t('runViews.col.cause')"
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
            <el-button
              v-if="filter.station"
              size="small"
              icon="close"
              data-test="clear-station"
              @click="setFilter('station', undefined)"
            >
              {{ selectedStationLabel }}
            </el-button>
          </div>
        </div>

        <LoadErrorAlert
          v-if="store.runsError"
          :title="t('runViews.common.loadFailed')"
          :detail="store.runsError"
          @retry="store.loadRuns()"
        />
        <el-empty
          v-else-if="runs.length === 0 && !store.loading"
          :description="t('runViews.common.empty')"
        />
        <div
          v-else
          v-loading="store.loading"
          class="run-groups"
        >
          <div
            v-for="group in groups"
            :key="group.key"
            class="run-group"
          >
            <div class="run-group__head">
              <AppIcon :name="group.icon" />
              <span>{{ t(`runViews.group.${group.key}`) }}</span>
              <span class="run-group__count">{{ group.rows.length }}</span>
            </div>
            <div class="run-group__rows">
              <RunCard
                v-for="run in group.rows"
                :key="run.runId"
                :run="run"
                :rail="rails.get(run.workflowName) ?? []"
              />
            </div>
          </div>
        </div>
      </section>

      <section
        v-if="store.alerts.length > 0"
        class="panel"
      >
        <div class="panel__head">
          <div>
            <h3 class="panel__title">{{ t('runViews.alerts.title') }}</h3>
          </div>
        </div>
        <HealthAlertList :alerts="store.alerts" />
      </section>

      <WorkflowControls
        v-if="store.workflows.length > 0"
        :view="{
          workflows: store.workflows,
          quarantines: store.quarantines,
          dispatchHolds: store.dispatchHolds,
        }"
        @changed="refresh().catch(() => undefined)"
      />
    </div>
  </AppPage>
</template>

<style scoped>
  .pipeline-page {
    display: grid;
    gap: var(--spacing-xl, 24px);
    min-width: 0;
  }

  .pipeline-page__workflows {
    display: flex;
    overflow-x: auto;
  }

  /* The four numbers that answer "is anything wrong?" before anything is read. */
  .pipeline-kpis {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 12px;
  }

  .pipeline-kpi {
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 14px 16px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--radius-lg, 22px);
    background: var(--el-bg-color-overlay);
    box-shadow: var(--wb-shadow-card);
    color: inherit;
    font: inherit;
    text-align: left;
    transition:
      transform 0.18s ease,
      box-shadow 0.18s ease,
      border-color 0.18s ease;
  }

  button.pipeline-kpi {
    cursor: pointer;
  }

  button.pipeline-kpi:hover {
    transform: translateY(-2px);
    box-shadow: var(--wb-shadow-raised);
  }

  button.pipeline-kpi:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: 2px;
  }

  .pipeline-kpi.is-on {
    border-color: var(--el-color-primary);
    box-shadow:
      0 0 0 3px color-mix(in srgb, var(--el-color-primary) 22%, transparent),
      var(--wb-shadow-card);
  }

  .pipeline-kpi__icon {
    display: grid;
    flex: 0 0 auto;
    place-items: center;
    width: 38px;
    height: 38px;
    border-radius: var(--radius-sm, 10px);
    background: var(--el-fill-color);
    color: var(--el-text-color-secondary);
    font-size: 19px;
  }

  .pipeline-kpi__icon.is-active {
    background: color-mix(in srgb, var(--el-color-primary) 12%, transparent);
    color: var(--el-color-primary);
  }

  .pipeline-kpi__icon.is-held {
    background: color-mix(in srgb, var(--el-color-warning) 16%, transparent);
    color: var(--el-color-warning);
  }

  .pipeline-kpi__icon.is-danger {
    background: color-mix(in srgb, var(--el-color-danger) 12%, transparent);
    color: var(--el-color-danger);
  }

  .pipeline-kpi__text {
    display: grid;
    gap: 1px;
    min-width: 0;
  }

  .pipeline-kpi__text strong {
    font-size: 24px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    letter-spacing: -0.02em;
    line-height: 1.1;
  }

  .pipeline-kpi__text small {
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  .panel {
    padding: 20px 22px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--radius-xl, 28px);
    background: var(--el-bg-color-overlay);
    box-shadow: var(--wb-shadow-card);
  }

  .panel__head {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: 12px 20px;
    margin-bottom: 16px;
  }

  .panel__title {
    margin: 0;
    font-size: 15px;
    font-weight: 650;
    letter-spacing: -0.01em;
  }

  .panel__hint {
    margin: 3px 0 0;
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  .panel__tools {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 14px;
  }

  .panel__switch-label {
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  .panel__note {
    margin: 12px 0 0;
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  .pipeline-legend {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  .pipeline-legend i {
    width: 8px;
    height: 8px;
    border-radius: 50%;
  }

  .pipeline-legend i.is-active {
    background: var(--el-color-primary);
  }

  .pipeline-legend i.is-held {
    background: var(--el-color-warning);
  }

  .pipeline-filters {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 10px;
  }

  /* Element Plus el-select defaults to 100% of its parent; inside the flex row that makes every
     filter take a full line. Give it a compact fixed width so the filters stay on one row. */
  .pipeline-filters :deep(.el-select) {
    width: 190px;
  }

  .run-groups {
    display: grid;
    gap: 20px;
  }

  .run-group {
    display: grid;
    gap: 10px;
  }

  .run-group__head {
    display: flex;
    align-items: center;
    gap: 8px;
    color: var(--el-text-color-secondary);
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.02em;
    text-transform: uppercase;
  }

  .run-group__count {
    padding: 1px 8px;
    border-radius: var(--radius-pill, 999px);
    background: var(--el-fill-color);
    color: var(--el-text-color-regular);
    font-variant-numeric: tabular-nums;
    letter-spacing: 0;
  }

  .run-group__rows {
    display: grid;
    gap: 8px;
  }

  @media (max-width: 900px) {
    .pipeline-kpis {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
</style>
