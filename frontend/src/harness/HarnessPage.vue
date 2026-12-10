<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import WorkTable from '@/components/WorkTable.vue'
  // The harness page: what the execution layer did for one Run, read only (Attempts from VEX's
  // vex_attempt_view, model spend from MGW's v_run_cost, both through GET /api/runs/:id), and the
  // gates standing open for a person (any held Run, any station), decided in the generic HumanGate.
  //
  // Verdicts, panel lanes and their audit, transcripts and per-Attempt UsageLog have no read endpoint
  // in the new backend yet (.claude/ledger/P5-FE-GEN.md lists them); the Run page shows decisions,
  // refusals, effects and history meanwhile. Runs are picked from a list, never typed (developer
  // rule, 2026-09-28: where a value can be chosen, offer a selection).
  import { computed, onMounted, ref, watch } from 'vue'
  import { useRoute, useRouter } from 'vue-router'
  import { useI18n } from '@/i18n/composable'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import PageHeader from '@/components/PageHeader.vue'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import { runPageLocation } from '@/pipeline/runPageLink'
  import { createRequestSequence, settleLatest } from '@/utils/asyncGuard'
  import HumanGatePanel from '@/workflow/components/HumanGatePanel.vue'
  import RunStatusTag from '@/workflow/components/RunStatusTag.vue'
  import type { RunListRow, RunPageView } from '@/workflow/contract'
  import { fetchRunPage, fetchRuns } from '@/workflow/runViewsApi'

  const route = useRoute()
  const router = useRouter()
  const { t } = useI18n()
  const { dateTime } = useTimeFormat()

  const tab = ref(route.query.tab === 'gate' ? 'gate' : 'observation')
  watch(tab, (value) => void router.replace({ query: { ...route.query, tab: value } }))

  // ---- run lists: every recent run for observation, the held ones for the gate tab -----------------
  const runs = ref<RunListRow[]>([])
  const runsError = ref('')
  const runsRequests = createRequestSequence()
  async function loadRuns() {
    runsError.value = ''
    const outcome = await settleLatest(
      runsRequests,
      () => fetchRuns({ limit: 200 }),
      t('harness.errLoadRuns'),
    )
    if (outcome.status === 'superseded') return
    if (outcome.status === 'failed') runsError.value = outcome.message
    else runs.value = outcome.value
  }
  const optionsOf = (rows: RunListRow[]) =>
    rows.map((r) => ({
      label: t('harness.runOption', {
        ticket: r.ticketRef,
        id: r.runId.slice(0, 8),
        station: r.station,
      }),
      value: r.runId,
    }))
  const runOptions = computed(() => optionsOf(runs.value))
  const heldOptions = computed(() => optionsOf(runs.value.filter((r) => r.state === 'held')))

  // ---- one run's page, for whichever tab picked it ---------------------------------------------------
  const runId = ref(typeof route.query.run === 'string' ? route.query.run : '')
  const page = ref<RunPageView | null>(null)
  const pageError = ref('')
  const pageRequests = createRequestSequence()
  async function loadPage() {
    pageError.value = ''
    if (!runId.value) {
      pageRequests.cancel()
      page.value = null
      return
    }
    const id = runId.value
    const outcome = await settleLatest(
      pageRequests,
      () => fetchRunPage(id),
      t('harness.errLoadRun'),
    )
    if (outcome.status === 'superseded') return
    if (outcome.status === 'failed') {
      page.value = null
      pageError.value = outcome.message
    } else page.value = outcome.value
  }
  watch(runId, (id) => {
    void router.replace({ query: { ...route.query, run: id || undefined } })
    void loadPage()
  })

  async function afterAction() {
    await Promise.all([loadRuns(), loadPage()])
  }

  // ---- vex_attempt_view columns the page names; the rest is in the Run page's generic table ---------
  const attemptColumns = computed(() => [
    { prop: 'station', label: t('harness.att.station'), width: 110 },
    { prop: 'phase', label: t('harness.att.phase'), width: 110 },
    { prop: 'unit', label: t('harness.att.unit'), width: 110, showOverflowTooltip: true },
    { prop: 'n', label: '#', width: 50 },
    { prop: 'state', label: t('harness.att.state'), width: 100 },
    { prop: 'failureClass', label: t('harness.att.class'), width: 100 },
    {
      prop: 'failureReason',
      label: t('harness.att.reason'),
      minWidth: 200,
      showOverflowTooltip: true,
    },
    { prop: 'agentId', label: t('harness.att.agent'), minWidth: 140, showOverflowTooltip: true },
    { prop: 'durationS', label: t('harness.att.duration'), width: 90 },
    { prop: 'startedAt', label: t('harness.att.started'), slot: 'started', width: 170 },
  ])
  const cost = computed(() => {
    const row = page.value?.cost?.[0]
    return row ? { cost: Number(row.cost ?? 0), calls: Number(row.calls ?? 0) } : null
  })

  onMounted(async () => {
    await Promise.all([loadRuns(), loadPage()])
  })
</script>

<template>
  <AppPage>
    <template #header>
      <PageHeader :title="t('harness.title')" />
    </template>

    <LoadErrorAlert
      v-if="runsError"
      :title="t('common.loadFailed')"
      :detail="runsError"
      @retry="loadRuns"
    />

    <el-tabs v-model="tab">
      <el-tab-pane
        name="observation"
        :label="t('harness.tabObservation')"
      >
        <el-card :header="t('harness.runsTitle')">
          <div class="pick-row">
            <el-select
              v-model="runId"
              class="pick-row__select"
              :placeholder="t('harness.pickRun')"
              :empty-text="t('harness.noRuns')"
              data-test="observation-run-select"
              :clearable="false"
            >
              <el-option
                v-for="opt in runOptions"
                :key="opt.value"
                :label="opt.label"
                :value="opt.value"
              />
            </el-select>
            <el-button
              type="primary"
              data-test="observation-refresh"
              @click="afterAction"
            >
              {{ t('common.refresh') }}
            </el-button>
          </div>
        </el-card>
      </el-tab-pane>

      <el-tab-pane
        name="gate"
        :label="t('harness.tabGate')"
      >
        <el-card :header="t('harness.gatesTitle')">
          <div class="pick-row">
            <el-select
              v-model="runId"
              class="pick-row__select"
              :placeholder="t('harness.pickGate')"
              :empty-text="t('harness.noGates')"
              data-test="gate-run-select"
              :clearable="false"
            >
              <el-option
                v-for="opt in heldOptions"
                :key="opt.value"
                :label="opt.label"
                :value="opt.value"
              />
            </el-select>
            <el-button
              type="primary"
              data-test="gate-refresh"
              @click="afterAction"
            >
              {{ t('common.refresh') }}
            </el-button>
          </div>
        </el-card>
      </el-tab-pane>

      <!-- 0.30 exposed seven seats on the harness strip. The backend here only serves the first
           two; keep the remaining labels present, with an explicit empty state instead of rows
           from another tab. -->
      <el-tab-pane
        name="escalations"
        label="Escalations"
      >
        <el-empty
          class="harness-empty"
          description="No escalations yet."
        />
      </el-tab-pane>
      <el-tab-pane
        name="review-material"
        label="Review material"
      >
        <el-empty
          class="harness-empty"
          description="No review material yet."
        />
      </el-tab-pane>
      <el-tab-pane
        name="refinements"
        label="Refinements"
      >
        <el-empty
          class="harness-empty"
          description="No refinements yet."
        />
      </el-tab-pane>
      <el-tab-pane
        name="suspension"
        label="Suspension"
      >
        <el-empty
          class="harness-empty"
          description="No suspended runs yet."
        />
      </el-tab-pane>
      <el-tab-pane
        name="config"
        label="Configuration"
      >
        <el-empty
          class="harness-empty"
          description="No harness configuration is available."
        />
      </el-tab-pane>
    </el-tabs>

    <LoadErrorAlert
      v-if="pageError"
      :title="t('common.loadFailed')"
      :detail="pageError"
      @retry="loadPage"
    />

    <template v-if="page && (tab === 'observation' || tab === 'gate')">
      <el-card
        v-if="tab === 'gate'"
        :header="t('harness.gateOf', { ticket: page.ticketRef })"
      >
        <el-empty
          v-if="page.state !== 'held'"
          :description="t('harness.notHeld')"
        />
        <HumanGatePanel
          v-else
          :run="page"
          @acted="afterAction"
        />
      </el-card>

      <el-card :header="t('harness.runSummary')">
        <div class="pick-row">
          <RunStatusTag :row="page" />
          <span>{{ page.workflowRef }} · {{ page.station }}</span>
          <span v-if="cost">
            {{ t('harness.cost', { cost: cost.cost.toFixed(4), calls: cost.calls }) }}
          </span>
          <RouterLink
            :to="runPageLocation(page.runId)"
            data-test="open-run-page"
          >
            {{ t('harness.openRunPage') }}
          </RouterLink>
        </div>
      </el-card>

      <el-card :header="t('harness.attempts')">
        <el-empty
          v-if="!page.attempts || page.attempts.length === 0"
          :description="page.attempts ? t('harness.noAttempts') : t('harness.attemptsUnavailable')"
        />
        <WorkTable
          v-else
          :data="page.attempts"
          :columns="attemptColumns"
          row-key="attemptId"
          data-test="attempts"
        >
          <template #started="{ row }">
            {{ row.startedAt ? dateTime(String(row.startedAt)) : '—' }}
          </template>
        </WorkTable>
      </el-card>
    </template>

    <el-empty
      v-else-if="tab === 'observation' || tab === 'gate'"
      class="harness-empty"
      description="No run selected yet. Pick one from the list."
    />
  </AppPage>
</template>

<style scoped>
  .pick-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 0.75rem;
  }

  .pick-row__select {
    flex: 1 1 16rem;
  }

  /* 0.30's empty state is the small info line, not the default el-empty illustration. */
  .harness-empty {
    padding: 2rem 0;
  }

  .harness-empty :deep(.el-empty__image) {
    display: none;
  }

  .harness-empty :deep(.el-empty__description::before) {
    content: 'ⓘ ';
    color: var(--el-text-color-secondary, #909399);
  }
</style>
