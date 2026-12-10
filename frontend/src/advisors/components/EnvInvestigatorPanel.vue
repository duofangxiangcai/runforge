<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
  import { ElMessage } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import { envAdvisorService } from '@/advisors/api'
  import {
    ENV_SUBJECT,
    type AdvisorEvidence,
    type AdvisorRun,
    type AdvisorState,
    type EnvLinkStatus,
    type EnvResult,
  } from '@/advisors/contract'
  import { isLive } from '@/advisors/panelState'
  import { createRequestSequence, detach, settle, settleLatest } from '@/utils/asyncGuard'

  // The environment investigator for the signed-in person (design 2026-11-02 section 3.6): start or
  // cancel, the evidence rows as progress while it runs, then the seven-link chain and the findings
  // with Copy, and a follow-up question that starts a new run. Nothing here is accepted or rejected:
  // the findings are information a person acts on elsewhere. Rows are pseudonymised as stored.
  const props = defineProps<{ initialQuestion?: string }>()

  const { t } = useI18n()
  const service = envAdvisorService()

  const POLL_MS = 5_000
  const QUESTION_MAX = 500

  const LINK_ICON: Record<EnvLinkStatus, string> = {
    ok: 'check-circle',
    broken: 'times-circle',
    unknown: 'question-circle',
    'not-applicable': 'minus-circle',
  }
  const LINK_TAG: Record<EnvLinkStatus, 'success' | 'danger' | 'warning' | 'info'> = {
    ok: 'success',
    broken: 'danger',
    unknown: 'warning',
    'not-applicable': 'info',
  }

  const state = ref<AdvisorState | null>(null)
  const loadError = ref<string | null>(null)
  const startError = ref<string | null>(null)
  const busy = ref(false)
  const followUp = ref('')
  // The panel opened with a question while a run was live: say so rather than drop it.
  const startNote = ref(false)

  const run = computed<AdvisorRun | null>(() => state.value?.run ?? null)
  const live = computed(() => isLive(run.value))
  const finished = computed(
    () => run.value?.status === 'succeeded' || run.value?.status === 'inconclusive',
  )
  const result = computed(() =>
    finished.value ? (run.value?.result as unknown as EnvResult) : null,
  )
  const off = computed(
    () => state.value !== null && (!state.value.switches.masterOn || state.value.switches.hardOff),
  )
  const modelUnavailable = computed(
    () => run.value?.status === 'failed' && run.value.errorClass === 'model-unavailable',
  )

  const EXCERPT_CHARS = 120
  /** One short line per evidence row: the tool's citation, then the excerpt's first line, cut. */
  const progressLine = (row: AdvisorEvidence): string => {
    const first = (row.excerpt ?? '').split('\n', 1)[0].trim().slice(0, EXCERPT_CHARS)
    return first ? `${row.citation}: ${first}` : row.citation
  }

  const loads = createRequestSequence()
  // `loads.cancel()` only supersedes a read in flight; a write that finishes later reads again, so
  // every continuation checks this before it touches state, starts a run or arms the poll.
  let unmounted = false
  let timer: ReturnType<typeof setTimeout> | null = null
  const stopPolling = () => {
    if (timer !== null) clearTimeout(timer)
    timer = null
  }

  /** `ok` when this read's state is now shown; `failed` or `stale` (superseded or unmounted) else. */
  async function load(): Promise<'ok' | 'failed' | 'stale'> {
    stopPolling()
    const outcome = await settleLatest(
      loads,
      () => service.state(ENV_SUBJECT),
      t('envInvestigator.loadFailed'),
    )
    if (outcome.status === 'superseded' || unmounted) return 'stale'
    if (outcome.status === 'failed') {
      loadError.value = outcome.message
    } else {
      loadError.value = null
      state.value = outcome.value
    }
    if (live.value) timer = setTimeout(() => detach(load()), POLL_MS)
    return outcome.status === 'failed' ? 'failed' : 'ok'
  }

  // A refusal (the daily cap, "start a new investigation") is shown as the server wrote it.
  // A later start (a follow-up sent while the first answer is out) supersedes an earlier one.
  const starts = createRequestSequence()
  async function begin(extra?: { question?: string; followUpOf?: number }) {
    const token = starts.begin()
    busy.value = true
    startError.value = null
    const outcome = await settle(
      () => service.start(ENV_SUBJECT, false, extra),
      t('envInvestigator.startFailed'),
    )
    if (unmounted || !starts.isCurrent(token)) return
    busy.value = false
    if (outcome.status === 'failed') startError.value = outcome.message
    else followUp.value = ''
    await load()
  }

  function cancelRun() {
    const r = run.value
    if (!r) return
    detach(
      (async () => {
        busy.value = true
        const outcome = await settle(() => service.cancel(r.id), t('envInvestigator.startFailed'))
        if (unmounted) return
        busy.value = false
        if (outcome.status === 'failed') ElMessage.error(outcome.message)
        await load()
      })(),
    )
  }

  function sendFollowUp() {
    const question = followUp.value.trim()
    const r = run.value
    if (question && r) detach(begin({ question, followUpOf: r.id }))
  }

  async function copy(index: number) {
    const finding = result.value?.findings[index]
    if (!finding) return
    // One `finding` suggestion per finding, claimIds [finding.id]; the position is the fallback.
    const rows = run.value?.suggestions ?? []
    const row = rows.find((r) => r.claimIds.includes(finding.id)) ?? rows[index]
    try {
      await navigator.clipboard.writeText(finding.fix.text)
    } catch {
      // navigator.clipboard is undefined outside secure contexts (plain http).
      ElMessage.error(t('envInvestigator.copyFailed'))
      return
    }
    if (row) await settle(() => service.copied(row.id), t('envInvestigator.copyFailed'))
    ElMessage.success(t('envInvestigator.copied'))
  }

  /** Starts on the question the panel was opened with, or says a run is live; nothing while off. */
  async function ask(question: string | undefined) {
    const q = question?.trim()
    if (!q || off.value) return
    if (live.value) startNote.value = true
    else await begin({ question: q.slice(0, QUESTION_MAX) })
  }

  onMounted(async () => {
    if ((await load()) === 'ok') await ask(props.initialQuestion)
  })
  // The page reopened the panel on another check: ask that question like the first one.
  watch(
    () => props.initialQuestion,
    (question) => {
      if (state.value && !loadError.value) detach(ask(question))
    },
  )
  onBeforeUnmount(() => {
    unmounted = true
    // A start or cancel in flight returns early once unmounted; it must not leave the panel busy.
    busy.value = false
    loads.cancel()
    starts.cancel()
    stopPolling()
  })
</script>

<template>
  <section
    class="env-panel"
    data-test="env-panel"
  >
    <h3>{{ t('envInvestigator.title') }}</h3>

    <el-alert
      v-if="loadError"
      type="error"
      data-test="env-load-error"
    >
      {{ loadError }}
    </el-alert>
    <el-alert
      v-else-if="off"
      type="info"
      data-test="env-off"
    >
      {{ t('envInvestigator.off') }}
    </el-alert>

    <template v-else-if="state">
      <p
        v-if="!run"
        class="muted"
      >
        {{ t('envInvestigator.intro') }}
      </p>

      <template v-if="live && run">
        <p data-test="env-live">
          <AppIcon name="spinner" />
          {{
            run.status === 'queued'
              ? (run.errorDetail ?? t('envInvestigator.queued'))
              : t('envInvestigator.progress')
          }}
        </p>
        <ul
          v-if="run.status === 'running'"
          class="env-panel__progress"
          data-test="env-progress"
        >
          <li v-if="run.evidence.length === 0">{{ t('envInvestigator.progressEmpty') }}</li>
          <li
            v-for="row in run.evidence"
            :key="row.id"
            data-test="env-evidence"
          >
            {{ progressLine(row) }}
          </li>
        </ul>
        <el-button
          :disabled="busy"
          data-test="env-cancel"
          @click="cancelRun"
        >
          {{ t('envInvestigator.cancel') }}
        </el-button>
      </template>

      <template v-else>
        <el-alert
          v-if="modelUnavailable && run"
          type="warning"
          data-test="env-model-unavailable"
        >
          {{
            run.errorDetail
              ? t('envInvestigator.modelUnavailable', { reason: run.errorDetail })
              : t('envInvestigator.modelUnavailableNoReason')
          }}
        </el-alert>
        <el-alert
          v-else-if="run?.status === 'failed'"
          type="error"
          data-test="env-failed"
        >
          {{ t('envInvestigator.failed', { reason: run.errorDetail ?? run.errorClass ?? '' }) }}
        </el-alert>
        <p
          v-else-if="run && (run.status === 'cancelled' || run.status === 'killed')"
          data-test="env-cancelled"
        >
          {{ t('envInvestigator.cancelled') }}
        </p>

        <template v-if="result && run">
          <p
            v-if="run.status === 'inconclusive'"
            data-test="env-inconclusive"
          >
            {{ t('envInvestigator.inconclusive') }}
          </p>
          <p data-test="env-summary">
            <strong>{{ t('envInvestigator.summary') }}:</strong>
            {{ result.summary }}
          </p>

          <ul
            class="env-panel__chain"
            :aria-label="t('envInvestigator.chain')"
            data-test="env-chain"
          >
            <li
              v-for="item in result.chain"
              :key="item.link"
              :data-test="`env-link-${item.link}`"
            >
              <el-tag :type="LINK_TAG[item.status]">
                <AppIcon :name="LINK_ICON[item.status]" />
                {{ t(`envInvestigator.link.${item.link}`) }}:
                {{ t(`envInvestigator.status.${item.status}`) }}
              </el-tag>
            </li>
          </ul>

          <h4>{{ t('envInvestigator.findings') }}</h4>
          <p
            v-if="result.findings.length === 0"
            class="muted"
          >
            {{ t('envInvestigator.noFindings') }}
          </p>
          <article
            v-for="(f, i) in result.findings"
            :key="f.id"
            class="env-panel__finding"
            data-test="env-finding"
          >
            <strong>{{ f.title }}</strong>
            <el-tag size="small">
              {{ t(`envInvestigator.${f.status}`) }}
            </el-tag>
            <p>
              {{ t('envInvestigator.link.' + f.link) }} - {{ t('envInvestigator.cause') }}:
              {{ f.cause }}
            </p>
            <p>
              {{ t('envInvestigator.fix') }} ({{ t(`envInvestigator.where.${f.fix.where}`) }}):
              {{ f.fix.text }}
            </p>
            <p v-if="f.owner">{{ t('envInvestigator.owner', { owner: f.owner }) }}</p>
            <el-button
              :data-test="`env-copy-${i}`"
              @click="detach(copy(i))"
            >
              {{ t('envInvestigator.copy') }}
            </el-button>
          </article>

          <ul
            v-if="result.notChecked.length"
            data-test="env-not-checked"
          >
            <li
              v-for="n in result.notChecked"
              :key="n.link"
            >
              {{ t('envInvestigator.notChecked') }}: {{ t(`envInvestigator.link.${n.link}`) }} -
              {{ n.why }}
            </li>
          </ul>

          <div class="env-panel__followup">
            <el-input
              v-model="followUp"
              type="textarea"
              :rows="2"
              :maxlength="QUESTION_MAX"
              :placeholder="t('envInvestigator.followUpPlaceholder')"
              data-test="env-followup-input"
            />
            <el-button
              type="primary"
              :disabled="busy || !followUp.trim()"
              data-test="env-followup-send"
              @click="sendFollowUp"
            >
              {{ t('envInvestigator.followUpSend') }}
            </el-button>
          </div>
        </template>

        <el-button
          :color="result ? undefined : 'primary'"
          :loading="busy"
          data-test="env-start"
          @click="detach(begin())"
        >
          {{ t('envInvestigator.start') }}
        </el-button>
      </template>

      <el-alert
        v-if="startNote && live"
        type="info"
        data-test="env-already-running"
      >
        {{ t('envInvestigator.alreadyRunning') }}
      </el-alert>
      <el-alert
        v-if="startError"
        type="warning"
        data-test="env-start-error"
      >
        {{ startError }}
      </el-alert>
    </template>
  </section>
</template>

<style scoped>
  /* The page's base size is 20px; the panel's text matches the table and alerts around it. */
  .env-panel {
    font-size: var(--font-size-mini);
  }
  .env-panel > h3 {
    font-size: var(--font-size-medium);
  }
  .env-panel > .el-alert {
    margin-bottom: var(--spacing-sm);
  }
  .env-panel__progress,
  .env-panel__chain {
    list-style: none;
    padding: 0;
    display: flex;
    flex-wrap: wrap;
    gap: var(--spacing-sm);
  }
  .env-panel__progress {
    flex-direction: column;
  }
  .env-panel__finding {
    margin-bottom: var(--spacing-md);
  }
  .env-panel__followup {
    display: flex;
    gap: var(--spacing-sm);
    margin: var(--spacing-md) 0;
  }
</style>
