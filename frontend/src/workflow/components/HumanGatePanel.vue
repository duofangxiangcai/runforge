<script setup lang="ts">
  import { computed, reactive, ref, watch } from 'vue'
  import WorkTable from '@/components/WorkTable.vue'
  import { useI18n } from '@/i18n/composable'
  import type { ActionRequest, HumanActionName, RunPageView } from '@/workflow/contract'
  import { FINDING_RULINGS, HOLD_ACTIONS, type FindingRuling } from '@/workflow/genericViewsApi'
  import { useHumanAction } from '@/workflow/useHumanAction'

  // The generic HumanGate: one held Run's open Hold, whatever station or gate it is (station 0 spec
  // gate, the release ladder's go, an escalation, a question). It shows the Hold's evidence (gate,
  // findings, questions, error) and offers the actions that release a Hold of that reason (ENG §3.2),
  // each sent through POST /api/actions with the Run's entry key, a reason, the rulings and answers.
  // What the page showed is sent as `args.boundTo` when the evidence names it, so the admit pipeline
  // refuses a decision taken on stale material (HAC check 8).
  const props = defineProps<{ run: RunPageView }>()
  const emit = defineEmits<{ acted: [] }>()
  const { t } = useI18n()
  const { busy, act } = useHumanAction(() => emit('acted'))

  const evidence = computed(() => props.run.holdEvidence)
  const findings = computed(() => evidence.value?.findings ?? [])
  const questions = computed(() => evidence.value?.questions ?? [])
  const actions = computed<readonly HumanActionName[]>(() =>
    props.run.holdReason ? HOLD_ACTIONS[props.run.holdReason] : [],
  )

  const reason = ref('')
  const rulings = reactive<Record<string, FindingRuling | ''>>({})
  const answers = reactive<Record<string, string>>({})
  watch(
    () => props.run.holdId,
    () => {
      reason.value = ''
      for (const k of Object.keys(rulings)) delete rulings[k]
      for (const k of Object.keys(answers)) delete answers[k]
    },
  )

  const rulingOptions = computed(() =>
    FINDING_RULINGS.map((r) => ({ value: r, label: t(`genericViews.gate.ruling.${r}`) })),
  )
  const findingColumns = computed(() => [
    {
      prop: 'ref',
      label: t('genericViews.gate.finding'),
      minWidth: 220,
      showOverflowTooltip: true,
    },
    { prop: 'severity', label: t('genericViews.gate.severity'), width: 100 },
    { prop: 'fault', label: t('genericViews.gate.fault'), width: 110 },
    { prop: 'gateKind', label: t('genericViews.gate.gateKind'), width: 110 },
    { prop: 'ruling', label: t('genericViews.gate.rulingCol'), slot: 'ruling', width: 180 },
  ])

  function send(action: HumanActionName) {
    const chosen = Object.entries(rulings).filter((e): e is [string, FindingRuling] => e[1] !== '')
    const answered = Object.entries(answers).filter(([, v]) => v.trim() !== '')
    const boundTo = evidence.value?.boundTo
    const request: ActionRequest = {
      action,
      target: { run: props.run.runId, entryKey: props.run.entryKey },
      reason: reason.value.trim(),
      ...(chosen.length > 0
        ? { findingRulings: chosen.map(([findingRef, ruling]) => ({ findingRef, ruling })) }
        : {}),
      ...(answered.length > 0 ? { answers: Object.fromEntries(answered) } : {}),
      ...(boundTo ? { args: { boundTo } } : {}),
    }
    void act(request)
  }
</script>

<template>
  <div
    class="gate"
    data-test="human-gate"
  >
    <dl class="gate__facts">
      <dt>{{ t('genericViews.gate.station') }}</dt>
      <dd>{{ run.station }}</dd>
      <dt>{{ t('genericViews.gate.reason') }}</dt>
      <dd>{{ run.holdReason ? t(`runViews.status.hold.${run.holdReason}`) : '—' }}</dd>
      <dt>{{ t('genericViews.gate.gate') }}</dt>
      <dd>{{ evidence?.gate ?? '—' }}</dd>
      <dt>{{ t('genericViews.gate.evidenceKind') }}</dt>
      <dd>{{ evidence?.kind ?? '—' }}</dd>
    </dl>

    <el-alert
      v-if="evidence?.error"
      type="error"
      :closable="false"
      :title="evidence.error.failureReason"
    >
      <pre class="gate__raw">{{ evidence.error.raw }}</pre>
    </el-alert>

    <WorkTable
      v-if="findings.length > 0"
      :data="findings"
      :columns="findingColumns"
      row-key="ref"
      data-test="gate-findings"
    >
      <template #ruling="{ row }">
        <el-select
          v-model="rulings[row.ref]"
          :placeholder="t('genericViews.gate.noRuling')"
          :filterable="false"
        >
          <el-option
            v-for="opt in rulingOptions"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
      </template>
    </WorkTable>

    <el-form-item
      v-for="q in questions"
      :key="q.id"
      :label="q.text"
    >
      <el-input
        v-model="answers[q.id]"
        type="textarea"
        :rows="2"
        :data-test="`gate-answer-${q.id}`"
      />
    </el-form-item>

    <el-form-item :label="t('genericViews.reason')">
      <el-input
        v-model="reason"
        type="textarea"
        :rows="2"
        :placeholder="t('genericViews.reasonPlaceholder')"
        data-test="gate-reason"
      />
    </el-form-item>

    <div class="gate__actions">
      <el-button
        v-for="a in actions"
        :key="a"
        :type="a === 'accept' ? 'primary' : a === 'sendback' ? 'warning' : 'default'"
        :loading="busy === a"
        :disabled="reason.trim() === '' || (busy !== null && busy !== a)"
        :data-test="`gate-action-${a}`"
        @click="send(a)"
      >
        {{ t(`genericViews.action.${a}`) }}
      </el-button>
    </div>
  </div>
</template>

<style scoped>
  .gate {
    display: grid;
    min-width: 0;
    gap: var(--spacing-md);
  }

  .gate__facts {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 0.25rem 1rem;
    margin: 0;
  }

  .gate__facts dt {
    color: var(--el-text-color-secondary);
  }

  .gate__facts dd {
    margin: 0;
  }

  .gate__raw {
    margin: 0;
    white-space: pre-wrap;
  }

  .gate__actions {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
  }
</style>
