<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import WorkTable from '@/components/WorkTable.vue'
  import { computed, ref, watch } from 'vue'
  import { useRoute } from 'vue-router'
  import { useI18n } from '@/i18n/composable'
  import PageHeader from '@/components/PageHeader.vue'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import { usePoller } from '@/composables/usePoller'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import { runPageLocation } from '@/pipeline/runPageLink'
  import { useWorkflowStore } from '@/stores/workflow'
  import HealthAlertList from '@/workflow/components/HealthAlertList.vue'
  import RunActions from '@/workflow/components/RunActions.vue'
  import RunAuditPanel from '@/workflow/components/RunAuditPanel.vue'
  import RunStatusTag from '@/workflow/components/RunStatusTag.vue'
  import type { EffectRow, PlanView } from '@/workflow/contract'
  import { intervalLabel } from '@/workflow/runStatus'
  import { fetchPlan } from '@/workflow/runViewsApi'

  // One Run's page (GET /api/runs/:id, HAC `hac_run_page_v` plus counters, alerts, refusals,
  // decision records, outbox effects and history; VEX attempts, MGW cost and the EXT ticket mark
  // when those views exist). Every field that explains why the Run stands where it stands is a
  // column of the view (Q-018). The human actions go through POST /api/actions (RunActions).

  const REFRESH_MS = 15_000

  const store = useWorkflowStore()
  const route = useRoute()
  const { t } = useI18n()
  const { dateTime } = useTimeFormat()

  const runId = computed(() => String(route.params.id ?? ''))
  const run = computed(() => (store.detail?.runId === runId.value ? store.detail : null))
  const plan = ref<PlanView | null>(null)
  const actions = ref<InstanceType<typeof RunActions> | null>(null)

  const json = (v: unknown) => (v === null || v === undefined ? '' : JSON.stringify(v, null, 2))
  const when = (v: unknown) => (typeof v === 'string' && v ? dateTime(v) : '')
  const ticketDeleted = computed(() => (run.value?.ticketMark ?? []).length > 0)

  // The overview is the Run page proper; the other tabs are read-only audit reads (RunAuditPanel).
  type RunTab = 'overview' | 'verdicts' | 'journal' | 'transcript'
  const tab = ref<RunTab>('overview')
  const tabs = computed(() => [
    { id: 'overview', label: t('runViews.run.tab.overview') },
    { id: 'verdicts', label: t('runViews.run.tab.verdicts') },
    { id: 'journal', label: t('runViews.run.tab.journal') },
    { id: 'transcript', label: t('runViews.run.tab.transcript') },
  ])
  // Newest Attempt first (VEX `vex_attempt_view.attempt_id` / `created_at`).
  const attemptIds = computed(() =>
    [...(run.value?.attempts ?? [])]
      .sort((a, b) => String(b.createdAt ?? '').localeCompare(String(a.createdAt ?? '')))
      .map((a) => String(a.attemptId ?? ''))
      .filter((id) => id !== ''),
  )

  async function load() {
    await store.openDetail(runId.value)
    if (store.error) throw new Error(store.error)
    const planId = run.value?.planId
    if (planId && plan.value?.id !== planId) {
      plan.value = await fetchPlan(planId).catch(() => null)
    }
  }

  const poller = usePoller(load, { intervalMs: REFRESH_MS })
  watch(
    runId,
    () => {
      plan.value = null
      poller.start()
      void load().catch(() => undefined)
    },
    { immediate: true },
  )

  // Columns of another owner's view (attempts, cost) are whatever that view publishes.
  function columnsOf(rows: Record<string, unknown>[] | null) {
    const keys = rows && rows.length > 0 ? Object.keys(rows[0]).filter((k) => k !== 'runId') : []
    return keys.map((k) => ({ prop: k, label: k, minWidth: 120, showOverflowTooltip: true }))
  }
  const cell = (rows: Record<string, unknown>[] | null) =>
    (rows ?? []).map((r) =>
      Object.fromEntries(
        Object.entries(r).map(([k, v]) => [
          k,
          v !== null && typeof v === 'object' ? JSON.stringify(v) : v,
        ]),
      ),
    )

  const counterColumns = computed(() => [
    { prop: 'event', label: t('runViews.col.event'), minWidth: 140 },
    { prop: 'per', label: t('runViews.col.per'), width: 100 },
    { prop: 'perKey', label: '', minWidth: 140 },
    { prop: 'raw', label: t('runViews.col.value'), width: 80 },
    { prop: 'limitValue', label: t('runViews.col.limit'), width: 80 },
    { prop: 'reachedAt', label: t('runViews.col.at'), slot: 'at', width: 170 },
  ])
  const decisionColumns = computed(() => [
    { prop: 'at', label: t('runViews.col.at'), slot: 'at', width: 170 },
    { prop: 'personUserId', label: t('runViews.col.who'), width: 120 },
    { prop: 'action', label: t('runViews.col.action'), width: 140 },
    { prop: 'kind', label: t('runViews.col.kind'), width: 110 },
    { prop: 'station', label: t('runViews.col.station'), width: 120 },
    { prop: 'applied', label: t('runViews.col.applied'), slot: 'applied', width: 90 },
    { prop: 'reason', label: t('runViews.col.reason'), minWidth: 220, showOverflowTooltip: true },
  ])
  const refusalColumns = computed(() => [
    { prop: 'at', label: t('runViews.col.at'), slot: 'at', width: 170 },
    { prop: 'personUserId', label: t('runViews.col.who'), width: 120 },
    { prop: 'action', label: t('runViews.col.action'), width: 140 },
    { prop: 'kind', label: t('runViews.col.kind'), width: 170 },
    { prop: 'text', label: t('runViews.col.text'), minWidth: 220, showOverflowTooltip: true },
  ])
  const effectColumns = computed(() => [
    { prop: 'createdAt', label: t('runViews.col.at'), slot: 'at', width: 170 },
    { prop: 'effectName', label: t('runViews.col.effect'), minWidth: 160 },
    { prop: 'kind', label: t('runViews.col.kind'), width: 110 },
    { prop: 'state', label: t('runViews.col.state'), width: 110 },
    { prop: 'tries', label: t('runViews.col.tries'), width: 80 },
    {
      prop: 'lastError',
      label: t('runViews.col.lastError'),
      minWidth: 200,
      showOverflowTooltip: true,
    },
    { prop: 'id', label: t('runViews.col.actions'), slot: 'ops', width: 200 },
  ])
  // Outbox operator buttons (D-13.11) for an entry that is stuck or still out; the drain decides.
  const SETTLED = new Set(['done', 'cancelled', 'dropped', 'delivered'])
  const effectOpen = (row: EffectRow) => !row.cancelled && !SETTLED.has(row.state ?? 'pending')
  const historyColumns = computed(() => [
    { prop: 'at', label: t('runViews.col.at'), slot: 'at', width: 170 },
    { prop: 'kind', label: t('runViews.col.kind'), width: 130 },
    { prop: 'fromStation', label: t('runViews.col.from'), width: 130 },
    { prop: 'toStation', label: t('runViews.col.to'), width: 130 },
    { prop: 'enteredBy', label: t('runViews.col.by'), width: 130 },
    { prop: 'payload', label: '', slot: 'payload', minWidth: 200 },
  ])
  const planColumns = computed(() => [
    { prop: 'groupId', label: t('runViews.col.group'), width: 100 },
    { prop: 'repo', label: t('runViews.col.repo'), minWidth: 180 },
    { prop: 'role', label: t('runViews.col.role'), width: 110 },
    { prop: 'runId', label: t('runViews.col.run'), slot: 'run', minWidth: 140 },
    { prop: 'station', label: t('runViews.col.station'), width: 130 },
    { prop: 'noRunReason', label: t('runViews.col.noRunReason'), minWidth: 160 },
  ])
</script>

<template>
  <AppPage>
    <template #header>
      <PageHeader
        :title="t('runViews.run.title', { ticket: run?.ticketRef ?? runId })"
        :subtitle="run ? `${run.repo} · ${run.workflowRef}` : undefined"
      >
        <template #actions>
          <RouterLink :to="{ name: 'pipeline' }">{{ t('runViews.run.back') }}</RouterLink>
        </template>
      </PageHeader>
    </template>

    <LoadErrorAlert
      v-if="!run && store.error"
      :title="t('runViews.run.notFound')"
      :detail="store.error"
      @retry="load().catch(() => undefined)"
    />

    <el-tabs
      v-if="run"
      v-model="tab"
      :tabs="tabs"
      tab-type="section"
      :show-content="false"
      data-test="run-tabs"
    />

    <RunAuditPanel
      v-if="run && tab !== 'overview'"
      :view="tab"
      :run-id="runId"
      :attempt-ids="attemptIds"
    />

    <div
      v-else-if="run"
      class="run-page"
    >
      <el-alert
        v-if="ticketDeleted"
        type="warning"
        :title="t('runViews.run.ticketDeleted')"
      />

      <el-card :header="t('runViews.run.summary')">
        <dl class="run-facts">
          <dt>{{ t('runViews.col.status') }}</dt>
          <dd><RunStatusTag :row="run" /></dd>
          <dt>{{ t('runViews.run.station') }}</dt>
          <dd>{{ run.station }}</dd>
          <dt>{{ t('runViews.run.workflow') }}</dt>
          <dd>{{ run.workflowRef }}</dd>
          <dt>{{ t('runViews.run.entryKey') }}</dt>
          <dd>
            <code>{{ run.entryKey }}</code>
          </dd>
          <dt>{{ t('runViews.run.createdBy') }}</dt>
          <dd>{{ run.createdBy }}</dd>
          <dt>{{ t('runViews.run.createdAt') }}</dt>
          <dd>{{ when(run.createdAt) }}</dd>
          <template v-if="run.endedAt">
            <dt>{{ t('runViews.run.endedAt') }}</dt>
            <dd>{{ when(run.endedAt) }}</dd>
          </template>
          <template v-if="run.pendingEffects.length > 0">
            <dt>{{ t('runViews.run.pendingEffects') }}</dt>
            <dd>{{ run.pendingEffects.join(', ') }}</dd>
          </template>
        </dl>
        <el-alert
          v-if="run.deferralCause"
          type="info"
          :title="t('runViews.run.deferral', { cause: run.deferralCause.kind })"
        />
      </el-card>

      <RunActions
        ref="actions"
        :run="run"
        :plan="plan"
        @changed="load().catch(() => undefined)"
      />

      <el-card
        v-if="run.holdId"
        :header="t('runViews.run.hold')"
        data-test="hold"
      >
        <dl class="run-facts">
          <dt>{{ t('runViews.run.holdReason') }}</dt>
          <dd><RunStatusTag :row="run" /></dd>
          <dt>{{ t('runViews.run.holdSince') }}</dt>
          <dd>{{ when(run.holdSince) }} ({{ intervalLabel(run.heldFor, t) }})</dd>
          <template v-if="run.holdEvidence?.error">
            <dt>{{ t('runViews.run.error') }}</dt>
            <dd>
              <code>{{ run.holdEvidence.error.failureReason }}</code>
              — {{ run.holdEvidence.error.raw }}
            </dd>
          </template>
          <template v-if="run.holdEvidence?.questions?.length">
            <dt>{{ t('runViews.run.questions') }}</dt>
            <dd>
              <ul class="run-list">
                <li
                  v-for="q in run.holdEvidence.questions"
                  :key="q.id"
                >
                  {{ q.text }}
                </li>
              </ul>
            </dd>
          </template>
          <template v-if="run.holdEvidence?.findings?.length">
            <dt>{{ t('runViews.col.findings') }}</dt>
            <dd>
              <ul class="run-list">
                <li
                  v-for="f in run.holdEvidence.findings"
                  :key="f.ref"
                >
                  [{{ f.severity }}] {{ f.ref }}
                  <template v-if="f.fault">: {{ f.fault }}</template>
                </li>
              </ul>
            </dd>
          </template>
        </dl>
        <details>
          <summary>{{ t('runViews.run.holdEvidence') }}</summary>
          <pre class="run-json">{{ json(run.holdEvidence) }}</pre>
        </details>
        <details v-if="run.releaseTarget">
          <summary>{{ t('runViews.run.releaseTarget') }}</summary>
          <pre class="run-json">{{ json(run.releaseTarget) }}</pre>
        </details>
        <details v-if="run.holdAwaits">
          <summary>{{ t('runViews.run.awaits') }}</summary>
          <pre class="run-json">{{ json(run.holdAwaits) }}</pre>
        </details>
      </el-card>

      <el-card
        v-if="run.alerts.length > 0"
        :title="t('runViews.alerts.title')"
      >
        <HealthAlertList :alerts="run.alerts" />
      </el-card>

      <el-card
        v-if="plan"
        :header="t('runViews.run.plan')"
      >
        <WorkTable
          :data="plan.members"
          :columns="planColumns"
        >
          <template #run="{ row }">
            <RouterLink
              v-if="row.runId"
              :to="runPageLocation(row.runId)"
            >
              {{ row.runId.slice(0, 8) }}
            </RouterLink>
          </template>
        </WorkTable>
      </el-card>

      <el-card
        v-if="run.counters.length > 0"
        :title="t('runViews.run.counters')"
      >
        <WorkTable
          :data="run.counters"
          :columns="counterColumns"
        >
          <template #at="{ row }">{{ when(row.reachedAt) }}</template>
        </WorkTable>
      </el-card>

      <el-card
        v-if="run.attempts && run.attempts.length > 0"
        :title="t('runViews.run.attempts')"
      >
        <WorkTable
          :data="cell(run.attempts)"
          :columns="columnsOf(run.attempts)"
        />
      </el-card>

      <el-card
        v-if="run.cost && run.cost.length > 0"
        :title="t('runViews.run.cost')"
      >
        <WorkTable
          :data="cell(run.cost)"
          :columns="columnsOf(run.cost)"
        />
      </el-card>

      <el-card :header="t('runViews.run.decisions')">
        <el-empty
          v-if="run.decisions.length === 0"
          :description="t('runViews.common.empty')"
        />
        <WorkTable
          v-else
          :data="run.decisions"
          :columns="decisionColumns"
          row-key="id"
        >
          <template #at="{ row }">{{ when(row.at) }}</template>
          <template #applied="{ row }">
            {{ row.applied ? t('runViews.run.yes') : t('runViews.run.no') }}
          </template>
        </WorkTable>
      </el-card>

      <el-card
        v-if="run.refusals.length > 0"
        :title="t('runViews.run.refusals')"
      >
        <WorkTable
          :data="run.refusals"
          :columns="refusalColumns"
          row-key="id"
        >
          <template #at="{ row }">{{ when(row.at) }}</template>
        </WorkTable>
      </el-card>

      <el-card
        v-if="run.effects.length > 0"
        :title="t('runViews.run.effects')"
      >
        <WorkTable
          :data="run.effects"
          :columns="effectColumns"
          row-key="id"
        >
          <template #at="{ row }">{{ when(row.createdAt) }}</template>
          <template #ops="{ row }">
            <template v-if="effectOpen(row as EffectRow)">
              <el-button
                link
                :data-test="`outbox-retry-${row.id}`"
                @click="actions?.open('operator.outboxRetryNow', { outbox: Number(row.id) })"
              >
                {{ t('runActions.action.operator.outboxRetryNow') }}
              </el-button>
              <el-button
                link
                :data-test="`outbox-drop-${row.id}`"
                @click="actions?.open('operator.outboxDrop', { outbox: Number(row.id) })"
              >
                {{ t('runActions.action.operator.outboxDrop') }}
              </el-button>
            </template>
          </template>
        </WorkTable>
      </el-card>

      <el-card :header="t('runViews.run.history')">
        <WorkTable
          :data="run.history"
          :columns="historyColumns"
          row-key="seq"
        >
          <template #at="{ row }">{{ when(row.at) }}</template>
          <template #payload="{ row }">
            <code class="run-payload">{{ row.payload ? JSON.stringify(row.payload) : '' }}</code>
          </template>
        </WorkTable>
      </el-card>
    </div>
  </AppPage>
</template>

<style scoped>
  .run-page {
    display: grid;
    gap: var(--spacing-xl);
    min-width: 0;
  }

  .run-facts {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: var(--spacing-xs) var(--spacing-md);
    margin: 0 0 var(--spacing-sm);
  }

  .run-facts dt {
    color: var(--el-text-color-secondary);
  }

  .run-facts dd {
    margin: 0;
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .run-list {
    margin: 0;
    padding-left: var(--spacing-md);
  }

  .run-json {
    max-height: 320px;
    overflow: auto;
    font-size: var(--font-size-sm, 12px);
  }

  .run-payload {
    font-size: var(--font-size-sm, 12px);
    overflow-wrap: anywhere;
  }
</style>
