<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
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
  import RunJourney from '@/workflow/components/RunJourney.vue'
  import RunStatusTag from '@/workflow/components/RunStatusTag.vue'
  import RunTrack from '@/workflow/components/RunTrack.vue'
  import type { EffectRow, PlanView } from '@/workflow/contract'
  import {
    buildJourney,
    buildTrack,
    elapsedLabel,
    runTone,
    summarizeCost,
  } from '@/workflow/runJourney'
  import { intervalLabel } from '@/workflow/runStatus'
  import { stationIcon, stationLabel } from '@/workflow/stationDisplay'
  import { fetchPlan } from '@/workflow/runViewsApi'

  // One Run's page (GET /api/runs/:id, HAC `hac_run_page_v` plus counters, alerts, refusals,
  // decision records, outbox effects and history; VEX attempts, MGW cost and the EXT ticket mark
  // when those views exist). Every field that explains why the Run stands where it stands is a
  // column of the view (Q-018). The page leads with where the run is now, the station track it
  // walked and the journey of its visits; the raw records sit in the collapsible section at the
  // bottom. The human actions go through POST /api/actions (RunActions).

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
  const createdByText = computed(() => (run.value?.createdBy ?? '').replace(/^user:/, ''))

  const definition = computed(() =>
    run.value ? (store.definitions[run.value.workflowName] ?? null) : null,
  )
  const track = computed(() => (run.value ? buildTrack(run.value, definition.value) : []))
  const visits = computed(() => (run.value ? buildJourney(run.value) : []))
  const tone = computed(() => (run.value ? runTone(run.value) : 'active'))
  const stationName = computed(() => (run.value ? stationLabel(run.value.station, t) : ''))
  const heroIcon = computed(() => {
    const r = run.value
    if (!r) return 'Grid'
    if (r.state === 'held') return 'WarningFilled'
    if (r.state === 'cancelled') return 'Remove'
    if (r.state === 'done') return r.terminalKind === 'abort' ? 'CircleClose' : 'CircleCheck'
    if (r.visitStage === 'effecting') return 'Cpu'
    if (r.visitStage === 'acting') return 'Promotion'
    return stationIcon(definition.value, r.station)
  })
  const nowTitle = computed(() => {
    const r = run.value
    if (!r) return ''
    const station = stationName.value
    if (r.state === 'held') return t('runViews.run.now.held', { station })
    if (r.state === 'done')
      return t(r.terminalKind === 'abort' ? 'runViews.run.now.abort' : 'runViews.run.now.success', {
        station,
      })
    if (r.state === 'cancelled') return t('runViews.run.now.cancelled', { station })
    if (r.deferralCause) return t('runViews.run.now.deferred', { station })
    const stage =
      r.visitStage === 'effecting' ? 'effecting' : r.visitStage === 'acting' ? 'acting' : 'working'
    return t(`runViews.run.now.${stage}`, { station })
  })
  const nowHint = computed(() => {
    const r = run.value
    if (!r) return ''
    if (r.state === 'held' && r.holdReason) return t(`runViews.run.now.hint.hold.${r.holdReason}`)
    if (r.state === 'done')
      return t(
        r.terminalKind === 'abort'
          ? 'runViews.run.now.hint.abort'
          : 'runViews.run.now.hint.success',
      )
    if (r.state === 'cancelled') return t('runViews.run.now.hint.cancelled')
    if (r.deferralCause) return t('runViews.run.now.hint.deferred', { cause: r.deferralCause.kind })
    if (r.visitStage === 'effecting')
      return t('runViews.run.now.hint.effecting', {
        n: r.pendingEffects.length || openEffects.value.length,
      })
    return t(`runViews.run.now.hint.${r.visitStage === 'acting' ? 'acting' : 'working'}`)
  })
  const totalDuration = computed(() =>
    run.value ? elapsedLabel(run.value.createdAt, run.value.endedAt, t) : '',
  )
  const costSummary = computed(() =>
    run.value ? summarizeCost(run.value) : { cost: null, calls: null },
  )
  const costText = computed(() => {
    const cost = costSummary.value.cost
    if (cost === null) return ''
    return `$${cost < 0.01 ? cost.toFixed(4) : cost.toFixed(3)}`
  })
  const costMeta = computed(() => {
    const parts: string[] = []
    if (costText.value) parts.push(costText.value)
    if (costSummary.value.calls !== null)
      parts.push(t('runViews.run.stats.calls', { n: costSummary.value.calls }))
    return parts.join(' · ')
  })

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
    const workflow = run.value?.workflowName
    if (workflow) {
      // The definition is cached per active version, so this costs nothing on a poll. A failed
      // read leaves the definition empty and the track falls back to the stations the data shows.
      if (store.workflows.length === 0) await store.loadWorkflows()
      await store.loadDefinitions()
    }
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
  const openEffects = computed(() => (run.value?.effects ?? []).filter(effectOpen))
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
          <el-button
            icon="sync-alt"
            :aria-label="t('runViews.common.refresh')"
            :title="t('runViews.common.refresh')"
            data-test="refresh"
            @click="load().catch(() => undefined)"
          />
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

      <!-- Where the run stands right now, in one sentence, with its numbers. -->
      <section
        class="run-hero"
        :class="`is-${tone}`"
        data-test="run-now"
      >
        <div class="run-hero__main">
          <span class="run-hero__badge">
            <AppIcon :name="heroIcon" />
          </span>
          <div class="run-hero__text">
            <div class="run-hero__eyebrow">
              <RunStatusTag :row="run" />
            </div>
            <h2 class="run-hero__title">{{ nowTitle }}</h2>
            <p class="run-hero__hint">{{ nowHint }}</p>
            <div class="run-hero__meta">
              <span>
                {{ t('runViews.run.createdAt') }}
                <strong>{{ when(run.createdAt) }}</strong>
              </span>
              <span v-if="run.endedAt">
                {{ t('runViews.run.endedAt') }}
                <strong>{{ when(run.endedAt) }}</strong>
              </span>
              <span>
                {{ t('runViews.run.createdBy') }}
                <strong>{{ createdByText }}</strong>
              </span>
              <span v-if="costMeta">
                {{ t('runViews.run.stats.cost') }}
                <strong>{{ costMeta }}</strong>
              </span>
            </div>
          </div>
        </div>
        <div class="run-hero__stats">
          <div class="run-stat">
            <small>{{ t('runViews.run.stats.duration') }}</small>
            <strong>{{ totalDuration }}</strong>
          </div>
          <div class="run-stat">
            <small>{{ t('runViews.run.stats.visits') }}</small>
            <strong>{{ visits.length }}</strong>
          </div>
          <div class="run-stat">
            <small>{{ t('runViews.run.stats.attempts') }}</small>
            <strong>{{ run.attempts?.length ?? 0 }}</strong>
          </div>
          <div class="run-stat">
            <small>{{ t('runViews.run.stats.decisions') }}</small>
            <strong>{{ run.decisions.length }}</strong>
          </div>
        </div>
      </section>

      <!-- The hold: why it stopped, since when, and the evidence that explains it. -->
      <section
        v-if="run.holdId"
        class="panel run-hold"
        data-test="hold"
      >
        <div class="panel__head">
          <div>
            <h3 class="panel__title">{{ t('runViews.run.hold') }}</h3>
            <p class="panel__hint">
              {{ t('runViews.run.holdSince') }} {{ when(run.holdSince) }} ({{
                intervalLabel(run.heldFor, t)
              }})
            </p>
          </div>
          <RunStatusTag :row="run" />
        </div>
        <dl class="run-facts">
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
      </section>

      <RunActions
        ref="actions"
        :run="run"
        :plan="plan"
        @changed="load().catch(() => undefined)"
      />

      <!-- The line as this run walked it: passed, current, not reached yet. -->
      <section
        class="panel"
        data-test="run-track-panel"
      >
        <div class="panel__head">
          <div>
            <h3 class="panel__title">{{ t('runViews.run.track.title') }}</h3>
            <p class="panel__hint">{{ t('runViews.run.track.hint') }}</p>
          </div>
        </div>
        <RunTrack
          :nodes="track"
          :tone="tone"
        />
        <p
          v-if="!definition"
          class="panel__note"
        >
          {{ t('runViews.run.track.noDefinition') }}
        </p>
      </section>

      <section
        v-if="run.alerts.length > 0"
        class="panel"
      >
        <div class="panel__head">
          <h3 class="panel__title">{{ t('runViews.alerts.title') }}</h3>
        </div>
        <HealthAlertList :alerts="run.alerts" />
      </section>

      <section
        v-if="plan"
        class="panel"
      >
        <div class="panel__head">
          <h3 class="panel__title">{{ t('runViews.run.plan') }}</h3>
        </div>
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
      </section>

      <!-- The whole process: one chapter per station visit, oldest first. -->
      <section
        class="panel"
        data-test="run-journey-panel"
      >
        <div class="panel__head">
          <div>
            <h3 class="panel__title">{{ t('runViews.run.journey.title') }}</h3>
            <p class="panel__hint">{{ t('runViews.run.journey.hint') }}</p>
          </div>
        </div>
        <RunJourney
          :visits="visits"
          :definition="definition"
          :tone="tone"
        />
      </section>

      <section
        v-if="run.effects.length > 0"
        class="panel"
        data-test="run-effects"
      >
        <div class="panel__head">
          <h3 class="panel__title">{{ t('runViews.run.effects') }}</h3>
        </div>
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
      </section>

      <!-- Raw records, kept in full but folded away so they do not bury the picture above. -->
      <details class="panel run-details">
        <summary class="run-details__summary">
          <AppIcon
            class="run-details__chevron"
            name="ArrowRight"
          />
          <span class="run-details__title">{{ t('runViews.run.more.title') }}</span>
          <span class="panel__hint">{{ t('runViews.run.more.hint') }}</span>
        </summary>
        <div class="run-details__body">
          <dl class="run-facts">
            <dt>{{ t('runViews.run.workflow') }}</dt>
            <dd>{{ run.workflowRef }}</dd>
            <dt>{{ t('runViews.run.entryKey') }}</dt>
            <dd>
              <code>{{ run.entryKey }}</code>
            </dd>
            <template v-if="run.pendingEffects.length > 0">
              <dt>{{ t('runViews.run.pendingEffects') }}</dt>
              <dd>{{ run.pendingEffects.join(', ') }}</dd>
            </template>
          </dl>

          <section
            v-if="run.counters.length > 0"
            class="run-sub"
          >
            <h4 class="run-sub__title">{{ t('runViews.run.counters') }}</h4>
            <WorkTable
              :data="run.counters"
              :columns="counterColumns"
            >
              <template #at="{ row }">{{ when(row.reachedAt) }}</template>
            </WorkTable>
          </section>

          <section class="run-sub">
            <h4 class="run-sub__title">{{ t('runViews.run.decisions') }}</h4>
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
          </section>

          <section
            v-if="run.refusals.length > 0"
            class="run-sub"
          >
            <h4 class="run-sub__title">{{ t('runViews.run.refusals') }}</h4>
            <WorkTable
              :data="run.refusals"
              :columns="refusalColumns"
              row-key="id"
            >
              <template #at="{ row }">{{ when(row.at) }}</template>
            </WorkTable>
          </section>

          <section
            v-if="run.attempts && run.attempts.length > 0"
            class="run-sub"
          >
            <h4 class="run-sub__title">{{ t('runViews.run.attempts') }}</h4>
            <WorkTable
              :data="cell(run.attempts)"
              :columns="columnsOf(run.attempts)"
            />
          </section>

          <section
            v-if="run.cost && run.cost.length > 0"
            class="run-sub"
          >
            <h4 class="run-sub__title">{{ t('runViews.run.cost') }}</h4>
            <WorkTable
              :data="cell(run.cost)"
              :columns="columnsOf(run.cost)"
            />
          </section>

          <section class="run-sub">
            <h4 class="run-sub__title">{{ t('runViews.run.history') }}</h4>
            <WorkTable
              :data="run.history"
              :columns="historyColumns"
              row-key="seq"
            >
              <template #at="{ row }">{{ when(row.at) }}</template>
              <template #payload="{ row }">
                <code class="run-payload">
                  {{ row.payload ? JSON.stringify(row.payload) : '' }}
                </code>
              </template>
            </WorkTable>
          </section>
        </div>
      </details>
    </div>
  </AppPage>
</template>

<style scoped>
  .run-page {
    display: grid;
    gap: var(--spacing-xl, 24px);
    min-width: 0;
  }

  .panel {
    min-width: 0;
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

  .panel__note {
    margin: 12px 0 0;
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  /* The answer to "what is happening now?": one colour, one sentence, the numbers beside it. */
  .run-hero {
    --run-tone: var(--el-color-primary);
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 20px 28px;
    padding: 22px 24px;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--radius-xl, 28px);
    background: var(--el-bg-color-overlay);
    box-shadow: var(--wb-shadow-card);
  }

  .run-hero.is-warning {
    --run-tone: var(--el-color-warning);
  }

  .run-hero.is-success {
    --run-tone: var(--el-color-success);
  }

  .run-hero.is-danger {
    --run-tone: var(--el-color-danger);
  }

  .run-hero.is-muted {
    --run-tone: var(--el-text-color-secondary);
  }

  .run-hero__main {
    display: flex;
    align-items: flex-start;
    gap: 16px;
    min-width: 0;
  }

  .run-hero__badge {
    display: grid;
    flex: 0 0 auto;
    place-items: center;
    width: 52px;
    height: 52px;
    border-radius: 16px;
    background: color-mix(in srgb, var(--run-tone) 14%, transparent);
    color: var(--run-tone);
    font-size: 26px;
  }

  .run-hero__text {
    min-width: 0;
  }

  .run-hero__eyebrow {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }

  .run-hero__title {
    margin: 6px 0 0;
    font-size: 22px;
    font-weight: 700;
    letter-spacing: -0.02em;
    line-height: 1.25;
  }

  .run-hero__hint {
    margin: 6px 0 0;
    color: var(--el-text-color-regular);
    font-size: 13px;
    line-height: 1.5;
  }

  .run-hero__meta {
    display: flex;
    flex-wrap: wrap;
    gap: 6px 16px;
    margin-top: 10px;
    color: var(--el-text-color-secondary);
    font-size: 12px;
  }

  .run-hero__meta strong {
    color: var(--el-text-color-regular);
    font-weight: 600;
  }

  .run-hero__stats {
    display: grid;
    grid-template-columns: repeat(2, minmax(104px, 1fr));
    gap: 10px;
  }

  .run-stat {
    display: grid;
    gap: 2px;
    padding: 8px 12px;
    border-radius: var(--radius-md, 16px);
    background: var(--el-fill-color-light);
  }

  .run-stat small {
    color: var(--el-text-color-secondary);
    font-size: 11px;
  }

  .run-stat strong {
    font-size: 17px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    letter-spacing: -0.01em;
  }

  .run-hold {
    border-color: color-mix(in srgb, var(--el-color-warning) 45%, var(--el-border-color-lighter));
    background: color-mix(in srgb, var(--el-color-warning) 4%, var(--el-bg-color-overlay));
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

  .run-details {
    padding: 0;
  }

  .run-details__summary {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 4px 10px;
    padding: 16px 22px;
    cursor: pointer;
    list-style: none;
  }

  .run-details__summary::-webkit-details-marker {
    display: none;
  }

  .run-details__summary:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: -2px;
    border-radius: var(--radius-xl, 28px);
  }

  .run-details__chevron {
    color: var(--el-text-color-secondary);
    font-size: 13px;
    transition: transform 0.18s ease;
  }

  .run-details[open] .run-details__chevron {
    transform: rotate(90deg);
  }

  .run-details__title {
    font-size: 15px;
    font-weight: 650;
    letter-spacing: -0.01em;
  }

  .run-details__summary .panel__hint {
    margin: 0;
  }

  .run-details__body {
    display: grid;
    gap: 22px;
    padding: 4px 22px 22px;
    border-top: 1px solid var(--el-border-color-lighter);
    padding-top: 18px;
  }

  .run-sub {
    display: grid;
    gap: 10px;
    min-width: 0;
  }

  .run-sub__title {
    margin: 0;
    color: var(--el-text-color-regular);
    font-size: 13px;
    font-weight: 650;
  }

  @media (max-width: 900px) {
    .run-hero {
      grid-template-columns: minmax(0, 1fr);
    }

    .run-hero__stats {
      grid-template-columns: repeat(4, minmax(0, 1fr));
    }
  }

  @media (max-width: 640px) {
    .run-hero__stats {
      grid-template-columns: repeat(2, minmax(0, 1fr));
    }
  }
</style>
