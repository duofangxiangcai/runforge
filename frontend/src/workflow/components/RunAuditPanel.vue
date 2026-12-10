<script setup lang="ts">
  import WorkTable from '@/components/WorkTable.vue'
  import { computed, ref, watch } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import { ApiError } from '@/api'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import type { GateAuditView, JournalRow, VerdictRow } from '@/workflow/contract'
  import {
    fetchGateAudit,
    fetchJournal,
    fetchTranscript,
    fetchVerdicts,
  } from '@/workflow/runViewsApi'
  import { createRequestSequence, settleLatest } from '@/utils/asyncGuard'

  // The Run page's read-only audit tabs: Verdicts with the chosen Attempt's gate audit and Panel
  // rounds, the VEX Journal, and the chosen Attempt's transcript (Admin only; HAC read endpoints).
  const props = defineProps<{
    view: 'verdicts' | 'journal' | 'transcript'
    runId: string
    attemptIds: string[]
  }>()

  const { t } = useI18n()
  const { dateTime } = useTimeFormat()
  const requests = createRequestSequence()

  const attemptId = ref<string>(props.attemptIds[0] ?? '')
  watch(
    () => props.attemptIds,
    (ids) => {
      if (!ids.includes(attemptId.value)) attemptId.value = ids[0] ?? ''
    },
  )
  const attemptOptions = computed(() =>
    props.attemptIds.map((id) => ({ label: id.slice(0, 8), value: id })),
  )
  const needsAttempt = computed(() => props.view !== 'journal')

  const loading = ref(false)
  const error = ref<string | null>(null)
  const verdicts = ref<VerdictRow[]>([])
  const audit = ref<GateAuditView | null>(null)
  const journal = ref<JournalRow[]>([])
  const transcript = ref<string | null>(null)

  interface Read {
    verdicts?: VerdictRow[]
    audit?: GateAuditView | null
    journal?: JournalRow[]
    transcript?: string | null
  }

  // Reads only; `load` applies the answer once the guard says it is still the current request.
  async function read(): Promise<Read> {
    const { view, runId } = props
    const attempt = attemptId.value
    if (view === 'verdicts') {
      const [v, a] = await Promise.all([
        fetchVerdicts(runId),
        attempt ? fetchGateAudit(attempt) : Promise.resolve(null),
      ])
      return { verdicts: v, audit: a }
    }
    if (view === 'journal') return { journal: await fetchJournal(runId) }
    return { transcript: attempt ? await fetchTranscript(attempt) : null }
  }

  async function load() {
    loading.value = true
    error.value = null
    if (props.view === 'transcript') transcript.value = null
    const outcome = await settleLatest(requests, read, t('runViews.common.loadFailed'))
    if (outcome.status === 'superseded') return
    loading.value = false
    if (outcome.status === 'ok') {
      const r = outcome.value
      if (r.verdicts) verdicts.value = r.verdicts
      if (r.audit !== undefined) audit.value = r.audit
      if (r.journal) journal.value = r.journal
      if (r.transcript !== undefined) transcript.value = r.transcript
      return
    }
    // A transcript that was never stored (or was reclaimed) answers 404: that is an empty tab.
    const missing = outcome.error instanceof ApiError && outcome.error.status === 404
    if (!(props.view === 'transcript' && missing)) error.value = outcome.message
  }

  watch(
    () => [props.view, props.runId, attemptId.value],
    () => void load(),
    { immediate: true },
  )

  const json = (v: unknown) => (v === null || v === undefined ? '' : JSON.stringify(v))
  const short = (v: string | null) => (v ? v.slice(0, 8) : '')

  const verdictColumns = computed(() => [
    { prop: 'createdAt', label: t('runViews.col.at'), slot: 'at', width: 170 },
    { prop: 'gateId', label: t('runViews.col.gate'), minWidth: 140 },
    { prop: 'kind', label: t('runViews.col.kind'), width: 100 },
    { prop: 'outcome', label: t('runViews.col.outcome'), width: 100 },
    { prop: 'side', label: t('runViews.col.side'), width: 100 },
    { prop: 'attemptId', label: t('runViews.col.attempt'), slot: 'attempt', width: 110 },
    { prop: 'notRunReason', label: t('runViews.col.reason'), minWidth: 140 },
    { prop: 'findings', label: t('runViews.col.findings'), slot: 'findings', width: 90 },
  ])
  const auditColumns = computed(() => [
    { prop: 'at', label: t('runViews.col.at'), slot: 'at', width: 170 },
    { prop: 'gateId', label: t('runViews.col.gate'), minWidth: 140 },
    { prop: 'event', label: t('runViews.col.event'), width: 140 },
    { prop: 'detail', label: '', slot: 'detail', minWidth: 220 },
  ])
  const laneColumns = computed(() => [
    { prop: 'roundNo', label: t('runViews.col.round'), width: 80 },
    { prop: 'lane', label: t('runViews.col.lane'), minWidth: 120 },
    { prop: 'try', label: t('runViews.col.tries'), width: 70 },
    { prop: 'status', label: t('runViews.col.state'), width: 110 },
    { prop: 'cause', label: t('runViews.col.cause'), minWidth: 140, showOverflowTooltip: true },
    { prop: 'startedAt', label: t('runViews.col.from'), slot: 'started', width: 170 },
    { prop: 'finishedAt', label: t('runViews.col.to'), slot: 'finished', width: 170 },
  ])
  const journalColumns = computed(() => [
    { prop: 'seq', label: '#', width: 70 },
    { prop: 'at', label: t('runViews.col.at'), slot: 'at', width: 170 },
    { prop: 'kind', label: t('runViews.col.kind'), width: 120 },
    { prop: 'attemptId', label: t('runViews.col.attempt'), slot: 'attempt', width: 110 },
    { prop: 'body', label: '', slot: 'body', minWidth: 260 },
  ])
</script>

<template>
  <div class="run-audit">
    <el-form-item
      v-if="needsAttempt && attemptIds.length > 0"
      :label="t('runViews.col.attempt')"
    >
      <el-select
        v-model="attemptId"
        :clearable="false"
        style="width: 160px"
        data-test="audit-attempt"
      >
        <el-option
          v-for="opt in attemptOptions"
          :key="opt.value"
          :label="opt.label"
          :value="opt.value"
        />
      </el-select>
    </el-form-item>

    <LoadErrorAlert
      v-if="error"
      :title="t('runViews.common.loadFailed')"
      :detail="error"
      @retry="load()"
    />

    <template v-else-if="view === 'verdicts'">
      <el-card :header="t('runViews.audit.verdicts')">
        <WorkTable
          :data="verdicts"
          :columns="verdictColumns"
        >
          <template #at="{ row }">{{ dateTime(row.createdAt) }}</template>
          <template #attempt="{ row }">
            <code>{{ short(row.attemptId) }}</code>
          </template>
          <template #findings="{ row }">{{ row.findings.length }}</template>
        </WorkTable>
      </el-card>
      <el-card :header="t('runViews.audit.gateAudit')">
        <el-empty
          v-if="!audit || (audit.audit.length === 0 && audit.panels.length === 0)"
          :description="
            attemptIds.length === 0 ? t('runViews.audit.noAttempts') : t('runViews.common.empty')
          "
        />
        <template v-else>
          <WorkTable
            v-if="audit.audit.length > 0"
            :data="audit.audit"
            :columns="auditColumns"
          >
            <template #at="{ row }">{{ dateTime(row.at) }}</template>
            <template #detail="{ row }">
              <code class="run-audit__code">{{ json(row.detail) }}</code>
            </template>
          </WorkTable>
          <section
            v-for="p in audit.panels"
            :key="`${p.chainId}-${p.gateId}`"
            class="run-audit__panel"
          >
            <h4>
              {{
                t('runViews.audit.panel', { gate: p.gateId, round: p.roundNo, state: p.roundState })
              }}
            </h4>
            <WorkTable
              :data="p.lanes"
              :columns="laneColumns"
            >
              <template #started="{ row }">
                {{ row.startedAt ? dateTime(row.startedAt) : '' }}
              </template>
              <template #finished="{ row }">
                {{ row.finishedAt ? dateTime(row.finishedAt) : '' }}
              </template>
            </WorkTable>
          </section>
        </template>
      </el-card>
    </template>

    <el-card
      v-else-if="view === 'journal'"
      :header="t('runViews.audit.journal')"
    >
      <WorkTable
        :data="journal"
        :columns="journalColumns"
      >
        <template #at="{ row }">{{ dateTime(row.at) }}</template>
        <template #attempt="{ row }">
          <code>{{ short(row.attemptId) }}</code>
        </template>
        <template #body="{ row }">
          <code class="run-audit__code">{{ json(row.body) }}</code>
        </template>
      </WorkTable>
    </el-card>

    <el-card
      v-else
      :header="t('runViews.audit.transcript')"
    >
      <el-empty
        v-if="!loading && !transcript"
        :description="
          attemptIds.length === 0
            ? t('runViews.audit.noAttempts')
            : t('runViews.audit.noTranscript')
        "
      />
      <pre
        v-else
        class="run-audit__transcript"
        data-test="audit-transcript"
        >{{ transcript }}</pre>
    </el-card>
  </div>
</template>

<style scoped>
  .run-audit {
    display: grid;
    gap: var(--spacing-xl);
    min-width: 0;
  }

  .run-audit__panel h4 {
    margin: var(--spacing-md) 0 var(--spacing-xs);
  }

  .run-audit__code {
    font-size: var(--font-size-sm, 12px);
    overflow-wrap: anywhere;
  }

  .run-audit__transcript {
    max-height: 640px;
    overflow: auto;
    margin: 0;
    font-size: var(--font-size-sm, 12px);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
</style>
