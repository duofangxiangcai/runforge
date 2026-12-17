<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import WorkTable from '@/components/WorkTable.vue'
  import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue'
  import { ElMessage } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import { advisorService } from '@/advisors/api'
  import {
    PROBE_RESULTS,
    ticketSubject,
    type AdvisorRun,
    type AdvisorState,
    type AdvisorSuggestion,
    type ProbeResult,
  } from '@/advisors/contract'
  import {
    STOP_VERDICTS,
    capReached,
    isDecidable,
    isLive,
    notDelivered,
    panelState,
  } from '@/advisors/panelState'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import { useAuthStore } from '@/stores/auth'
  import { createRequestSequence, detach, settle, settleLatest } from '@/utils/asyncGuard'

  // The ticket investigator on one ticket (design §8): one state read decides what is shown, and
  // every button is a person's action the server re-checks (viewer, lock, who may cancel). Rows are
  // pseudonymised as stored; a token such as ⟦PERSON_3⟧ is shown as it is.
  //
  // While a run is queued or running the state is read again every few seconds; the poll stops when
  // the run ends, when the ticket changes and when the panel goes away.
  const props = defineProps<{ ticketRef: string }>()
  const emit = defineEmits<{ 'state-changed': [state: AdvisorState] }>()

  const { t } = useI18n()
  const { dateTime } = useTimeFormat()
  const auth = useAuthStore()
  const service = advisorService()

  const POLL_MS = 5_000

  const state = ref<AdvisorState | null>(null)
  const loadError = ref<string | null>(null)
  const busy = ref<string | null>(null)
  const openSections = ref<string[]>([])
  // The full panel lives in a dialog; the ticket shows one line and the button that opens it.
  const open = ref(false)

  const subject = computed(() => ticketSubject(props.ticketRef))
  const view = computed(() => (state.value ? panelState(state.value) : null))
  const run = computed<AdvisorRun | null>(() => state.value?.run ?? null)
  const canWrite = computed(() => state.value?.viewer.canRead === true)
  // C10 off (design §5): the server refuses answers and probe results, so neither is offered.
  const humanProbes = computed(() => state.value?.switches.on.C10 === true)
  const mayCancel = computed(
    () =>
      run.value !== null &&
      (run.value.startedBy === auth.currentUser?.username || auth.isAdmin === true),
  )
  const capText = computed(() =>
    state.value
      ? t('advisors.state.cap', {
          used: state.value.capUsage.used,
          cap: state.value.capUsage.cap,
          at: dateTime(state.value.capUsage.resetsAt),
        })
      : '',
  )

  const statusText = computed(() => {
    if (loadError.value) return t('advisors.loadFailed')
    const v = view.value
    if (!v) return ''
    if (v.kind === 'off' || v.kind === 'unavailable' || v.kind === 'cap')
      return t(`advisors.summary.${v.kind}`)
    if (v.kind === 'not-run') return t('advisors.summary.notRun')
    return t(`advisors.status.${v.run.status}`)
  })

  // ---- Reading ----------------------------------------------------------------------------------
  const loads = createRequestSequence()
  let timer: ReturnType<typeof setTimeout> | null = null

  function stopPolling() {
    if (timer !== null) clearTimeout(timer)
    timer = null
  }

  async function load() {
    stopPolling()
    const outcome = await settleLatest(
      loads,
      () => service.state(subject.value),
      t('advisors.loadFailed'),
    )
    if (outcome.status === 'superseded') return
    if (outcome.status === 'failed') {
      loadError.value = outcome.message
    } else {
      loadError.value = null
      state.value = outcome.value
      emit('state-changed', outcome.value)
    }
    if (isLive(state.value?.run ?? null)) timer = setTimeout(() => detach(load()), POLL_MS)
  }

  // ---- Writes -----------------------------------------------------------------------------------
  // A refused write shows the server's reason and leaves the panel as it was; any other write reads
  // the state again, so what is shown is what the server holds.
  async function act(key: string, op: () => Promise<unknown>, done?: string): Promise<boolean> {
    busy.value = key
    const outcome = await settle(op, t('advisors.writeFailed'))
    busy.value = null
    if (outcome.status === 'failed') {
      ElMessage.error(outcome.message)
      return false
    }
    if (done) ElMessage.success(done)
    await load()
    return true
  }

  function investigate(force: boolean) {
    detach(act('start', () => service.start(subject.value, force)))
  }

  function cancelRun() {
    const r = run.value
    if (r) detach(act('cancel', () => service.cancel(r.id)))
  }

  function accept(row: AdvisorSuggestion) {
    detach(act(`accept-${row.id}`, () => service.decide(row.id, 'accepted')))
  }

  async function copy(row: AdvisorSuggestion) {
    await act(
      `copy-${row.id}`,
      async () => {
        await navigator.clipboard.writeText(row.proposed)
        await service.copied(row.id)
      },
      t('advisors.row.copied'),
    )
  }

  function postComment() {
    const r = run.value
    if (r) detach(act('post', () => service.postComment(r.id), t('advisors.locked.posted')))
  }

  // One inline form at a time: a reject reason, an answer or a probe result.
  const edit = reactive<{
    id: number | null
    mode: 'reject' | 'answer' | 'record' | null
    text: string
    result: ProbeResult
  }>({ id: null, mode: null, text: '', result: 'confirms' })

  function openEdit(row: AdvisorSuggestion, mode: 'reject' | 'answer' | 'record') {
    Object.assign(edit, { id: row.id, mode, text: '', result: 'confirms' })
  }

  function closeEdit() {
    Object.assign(edit, { id: null, mode: null, text: '' })
  }

  async function saveEdit(row: AdvisorSuggestion) {
    const text = edit.text.trim()
    if (!text) return
    if (await act(`edit-${row.id}`, editOp(row, text))) closeEdit()
  }

  /** The write behind the open form; the call itself stays deferred until `act` runs it. */
  function editOp(row: AdvisorSuggestion, text: string) {
    if (edit.mode === 'reject') return () => service.decide(row.id, 'rejected', text)
    if (edit.mode === 'answer') return () => service.answer(row.id, text)
    return () => service.record(row.id, edit.result, text)
  }

  // A new ticket starts from nothing: no state, no error, no open form of the previous one.
  watch(
    () => props.ticketRef,
    () => {
      state.value = null
      loadError.value = null
      closeEdit()
      detach(load())
    },
    { immediate: true },
  )
  onBeforeUnmount(() => {
    stopPolling()
    loads.cancel()
  })

  // ---- Shown values -----------------------------------------------------------------------------
  const minutesSince = (iso: string | null): number =>
    iso ? Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60_000)) : 0

  const refOf = (s: string): string => s.slice(s.indexOf(':') + 1)

  const holders = computed(() =>
    (state.value?.slotHolders ?? []).filter((h) => h.runId !== run.value?.id),
  )

  const notCheckedOf = (r: AdvisorRun): Array<[string, string]> =>
    Object.entries({ ...r.snapshot.notChecked, ...r.result?.checks?.notChecked })

  /** Who ended the run: the canceller by name, else the system (a kill is always a switch). */
  const endedBy = (r: AdvisorRun): string => {
    const at = dateTime(r.finishedAt ?? r.createdAt)
    const status = t(`advisors.status.${r.status}`)
    if (r.stoppedBy) return t('advisors.ended.by', { status, person: r.stoppedBy, at })
    if (r.status === 'killed') return t('advisors.ended.switchedOff', { at })
    return t('advisors.ended.bySystem', { status, at })
  }

  const evidenceRows = computed(() => run.value?.evidence ?? [])

  const capabilityColumns = computed(() => [
    { prop: 'id', label: t('advisors.capabilities.colId'), width: 90 },
    { prop: 'permission', label: t('advisors.capabilities.colPermission') },
    { prop: 'credential', label: t('advisors.capabilities.colCredential') },
    { prop: 'on', label: t('advisors.capabilities.colState'), slot: 'capState' },
  ])

  const decisionLabel = (d: string) => t(`advisors.row.decision.${d}`)
  const tagTypeOf = (d: string) => {
    switch (d) {
      case 'accepted':
        return 'success'
      case 'rejected':
        return 'danger'
      case 'open':
        return ''
      default:
        return 'info'
    }
  }
</script>

<template>
  <section
    class="advisor-panel"
    :data-state="view?.kind ?? 'loading'"
    data-test="advisor-panel"
  >
    <div class="advisor-panel__head">
      <h3 class="advisor-panel__title">{{ t('advisors.title') }}</h3>
      <span
        class="advisor-panel__status"
        data-test="advisor-status"
      >
        {{ statusText }}
      </span>
      <el-button
        data-test="advisor-open"
        @click="open = true"
      >
        {{ t('advisors.open') }}
      </el-button>
    </div>

    <el-dialog
      v-model="open"
      :title="t('advisors.title')"
      width="960px"
      body-max-height="70vh"
      :show-footer="false"
      data-test="advisor-dialog"
    >
      <div class="advisor-panel__body">
        <p
          v-if="loadError"
          class="advisor-panel__error"
          data-test="advisor-load-error"
        >
          {{ loadError }}
          <el-button
            link
            type="primary"
            @click="detach(load())"
          >
            {{ t('advisors.retry') }}
          </el-button>
        </p>

        <template v-if="state && view">
          <p
            v-if="!state.viewer.canRead && state.viewer.reason"
            class="advisor-panel__note"
            data-test="advisor-viewer-refused"
          >
            {{ t('advisors.viewerRefused', { reason: state.viewer.reason }) }}
          </p>

          <!-- Off, unavailable, cap: only why. -->
          <p
            v-if="view.kind === 'off'"
            class="advisor-panel__reason"
            data-test="advisor-reason"
          >
            {{ view.hardOff ? t('advisors.state.hardOff') : t('advisors.state.off') }}
          </p>
          <p
            v-else-if="view.kind === 'unavailable'"
            class="advisor-panel__reason"
            data-test="advisor-reason"
          >
            {{ t('advisors.state.unavailable', { reason: view.reason }) }}
          </p>
          <p
            v-else-if="view.kind === 'cap'"
            class="advisor-panel__reason"
            data-test="advisor-reason"
          >
            {{ capText }}
          </p>

          <!-- Not run: what it may do, what it costs, and the one button. -->
          <template v-else-if="view.kind === 'not-run'">
            <p
              class="advisor-panel__reason"
              data-test="advisor-reason"
            >
              {{ t('advisors.notRun.intro') }} {{ t('advisors.notRun.estimate') }}
            </p>
            <p
              v-if="state.bridge.lastAdvisorAnswerAt"
              class="advisor-panel__note"
              data-test="advisor-last-answer"
            >
              {{
                t('advisors.notRun.lastAnswer', { at: dateTime(state.bridge.lastAdvisorAnswerAt) })
              }}
            </p>
            <p class="advisor-panel__note">{{ t('advisors.notRun.packHint') }}</p>
            <h4 class="advisor-panel__sub">{{ t('advisors.capabilities.title') }}</h4>
            <WorkTable
              :data="state.capabilities"
              :columns="capabilityColumns"
              row-key="id"
              data-test="advisor-capabilities"
            >
              <template #capState="{ row }">
                <el-tag
                  v-if="row.built"
                  :type="row.on ? 'success' : 'info'"
                  size="small"
                >
                  {{ row.on ? t('advisors.capabilities.on') : t('advisors.capabilities.off') }}
                </el-tag>
                <span v-else>{{ row.offReason }}</span>
              </template>
            </WorkTable>
            <div class="advisor-panel__actions">
              <el-button
                v-if="canWrite"
                type="primary"
                :loading="busy === 'start'"
                data-test="advisor-investigate"
                @click="investigate(false)"
              >
                {{ t('advisors.actions.investigate') }}
              </el-button>
            </div>
          </template>

          <!-- Queued or running: why it waits, how far it got, and Cancel for whoever may. -->
          <template v-else-if="view.kind === 'live'">
            <p
              class="advisor-panel__reason"
              data-test="advisor-reason"
            >
              <el-tag
                type="warning"
                size="small"
              >
                {{ t(`advisors.status.${view.run.status}`) }}
              </el-tag>
              {{ view.run.errorDetail ?? '' }}
            </p>
            <div
              v-if="holders.length"
              class="advisor-panel__note"
              data-test="advisor-holders"
            >
              {{ t('advisors.live.holders') }}
              <ul class="advisor-panel__holders">
                <li
                  v-for="h in holders"
                  :key="h.runId"
                >
                  <RouterLink
                    v-if="h.subject.startsWith('ticket:')"
                    :to="{ name: 'pipeline-tickets', query: { ticket: refOf(h.subject) } }"
                  >
                    {{
                      t('advisors.live.holder', {
                        ticket: refOf(h.subject),
                        person: h.startedBy,
                        min: minutesSince(h.claimedAt),
                      })
                    }}
                  </RouterLink>
                  <template v-else>
                    {{ t('advisors.live.holderOther', { min: minutesSince(h.claimedAt) }) }}
                  </template>
                </li>
              </ul>
            </div>
            <p
              class="advisor-panel__note"
              data-test="advisor-progress"
            >
              {{
                t('advisors.live.progress', {
                  min: minutesSince(view.run.claimedAt ?? view.run.createdAt),
                  turns: view.run.usage.turns ?? 0,
                  calls: view.run.usage.calls ?? 0,
                  evidence: view.run.evidence.length,
                })
              }}
            </p>
            <div class="advisor-panel__actions">
              <el-button
                v-if="mayCancel && canWrite"
                type="danger"
                :loading="busy === 'cancel'"
                data-test="advisor-cancel"
                @click="cancelRun"
              >
                {{ t('advisors.actions.cancel') }}
              </el-button>
              <span
                v-else
                class="advisor-panel__note"
                data-test="advisor-cancel-only"
              >
                {{ t('advisors.live.cancelOnly', { person: view.run.startedBy }) }}
              </span>
            </div>
          </template>

          <!-- A run that ended without an answer: why, by whom, when, what was and was not checked. -->
          <template v-else-if="view.kind === 'ended'">
            <p
              class="advisor-panel__reason"
              data-test="advisor-reason"
            >
              <el-tag
                type="danger"
                size="small"
              >
                {{ t(`advisors.status.${view.run.status}`) }}
              </el-tag>
              {{
                t('advisors.ended.reason', {
                  class: view.run.errorClass ?? view.run.status,
                  detail: view.run.errorDetail ?? '',
                })
              }}
            </p>
            <p class="advisor-panel__note">
              {{ endedBy(view.run) }}
            </p>
            <!-- An unanswered bridge: when it last answered an advisor (spec §10 step 14b). -->
            <p
              v-if="view.run.errorClass === 'model-unavailable' && state.bridge.lastAdvisorAnswerAt"
              class="advisor-panel__note"
              data-test="advisor-last-answer"
            >
              {{
                t('advisors.notRun.lastAnswer', { at: dateTime(state.bridge.lastAdvisorAnswerAt) })
              }}
            </p>
            <ul
              v-if="evidenceRows.length"
              class="advisor-panel__list"
              data-test="advisor-checked"
            >
              <li
                v-for="e in evidenceRows"
                :key="e.id"
              >
                {{ t('advisors.run.checked') }}: {{ e.kind }} · {{ e.citation }}
              </li>
            </ul>
            <ul
              v-if="notCheckedOf(view.run).length"
              class="advisor-panel__list"
              data-test="advisor-not-checked"
            >
              <li
                v-for="[tool, why] in notCheckedOf(view.run)"
                :key="tool"
              >
                {{ t('advisors.run.notChecked') }}: {{ tool }}: {{ why }}
              </li>
            </ul>
          </template>

          <!-- Finished, or stale or locked (both read-only): the answer and its rows. -->
          <template
            v-else-if="view.kind === 'finished' || view.kind === 'stale' || view.kind === 'locked'"
          >
            <p
              v-if="view.kind === 'stale'"
              class="advisor-panel__reason"
              data-test="advisor-reason"
            >
              <el-tag
                type="warning"
                size="small"
              >
                {{ t('advisors.stale.tag') }}
              </el-tag>
              {{
                t('advisors.stale.reason', {
                  id: view.run.id,
                  person: view.run.startedBy,
                  at: dateTime(view.run.claimedAt ?? view.run.createdAt),
                })
              }}
            </p>
            <template v-if="view.kind === 'locked'">
              <p
                class="advisor-panel__reason"
                data-test="advisor-reason"
              >
                <AppIcon name="lock" />
                {{ t('advisors.locked.title', { id: view.run.id }) }}: {{ view.reason }}
              </p>
              <el-alert
                v-if="view.run.result && STOP_VERDICTS.includes(view.run.result.verdict)"
                type="warning"
                data-test="advisor-stop-banner"
              >
                {{ t('advisors.locked.stop', { verdict: view.run.result.verdict }) }}:
                {{ view.run.result.summary }}
              </el-alert>
            </template>

            <p class="advisor-panel__meta">
              {{
                t('advisors.run.heading', {
                  id: view.run.id,
                  person: view.run.startedBy,
                  at: dateTime(view.run.finishedAt ?? view.run.createdAt),
                })
              }}
              <el-tag
                size="small"
                :type="view.run.status === 'succeeded' ? 'success' : 'warning'"
              >
                {{ t(`advisors.status.${view.run.status}`) }}
              </el-tag>
            </p>
            <dl
              v-if="view.run.result"
              class="advisor-panel__result"
              data-test="advisor-result"
            >
              <dt>{{ t('advisors.run.verdict') }}</dt>
              <dd>{{ view.run.result.verdict }}</dd>
              <dt>{{ t('advisors.run.causeClass') }}</dt>
              <dd>{{ view.run.result.causeClass }}</dd>
            </dl>
            <p
              v-if="view.run.result"
              class="advisor-panel__summary"
            >
              {{ view.run.result.summary }}
            </p>
            <p
              v-if="(state.newCommentsSinceRun ?? 0) > 0"
              class="advisor-panel__note"
              data-test="advisor-new-comments"
            >
              {{
                t('advisors.run.newComments', {
                  n: state.newCommentsSinceRun,
                  at: dateTime(view.run.claimedAt ?? view.run.createdAt),
                })
              }}
            </p>
            <p
              v-if="!view.run.snapshot.pack"
              class="advisor-panel__note"
            >
              {{ t('advisors.run.noPack') }}
            </p>

            <template v-if="view.kind === 'locked' && notDelivered(view.run).length">
              <h4 class="advisor-panel__sub">
                {{
                  view.jobRunId
                    ? t('advisors.locked.notDeliveredAt', { id: view.jobRunId })
                    : t('advisors.locked.notDelivered')
                }}
              </h4>
              <ul
                class="advisor-panel__list"
                data-test="advisor-not-delivered"
              >
                <li
                  v-for="row in notDelivered(view.run)"
                  :key="row.id"
                >
                  {{ row.kind }}: {{ row.proposed }}
                </li>
              </ul>
            </template>

            <h4 class="advisor-panel__sub">{{ t('advisors.run.suggestions') }}</h4>
            <p
              v-if="!view.run.suggestions.length"
              class="advisor-panel__note"
            >
              {{ t('advisors.run.noSuggestions') }}
            </p>
            <ol
              v-else
              class="advisor-rows"
            >
              <li
                v-for="row in view.run.suggestions"
                :key="row.id"
                class="advisor-row"
                :data-test="`advisor-row-${row.id}`"
              >
                <div class="advisor-row__head">
                  <el-tag size="small">{{ row.kind }}</el-tag>
                  <el-tag
                    size="small"
                    :type="tagTypeOf(row.decision) || undefined"
                  >
                    {{ decisionLabel(row.decision) }}
                  </el-tag>
                  <el-tag
                    v-for="flag in row.flags"
                    :key="flag"
                    size="small"
                    type="warning"
                    effect="plain"
                  >
                    {{ flag }}
                  </el-tag>
                </div>
                <p class="advisor-row__text">{{ row.proposed }}</p>
                <p
                  v-if="row.rationale"
                  class="advisor-row__why"
                >
                  {{ row.rationale }}
                </p>
                <p
                  v-if="row.answer"
                  class="advisor-row__why"
                >
                  {{ row.answer }}
                </p>
                <p
                  v-if="row.decidedBy && row.decision !== 'open'"
                  class="advisor-row__why"
                >
                  {{
                    t('advisors.row.decidedBy', {
                      decision: decisionLabel(row.decision),
                      person: row.decidedBy,
                    })
                  }}
                  <template v-if="row.reason">: {{ row.reason }}</template>
                </p>

                <div
                  v-if="view.kind === 'finished' && canWrite"
                  class="advisor-row__actions"
                >
                  <template v-if="edit.id !== row.id">
                    <template v-if="isDecidable(row)">
                      <el-button
                        link
                        type="success"
                        :loading="busy === `accept-${row.id}`"
                        :data-test="`advisor-accept-${row.id}`"
                        @click="accept(row)"
                      >
                        {{ t('advisors.actions.accept') }}
                      </el-button>
                      <el-button
                        link
                        type="danger"
                        :data-test="`advisor-reject-${row.id}`"
                        @click="openEdit(row, 'reject')"
                      >
                        {{ t('advisors.actions.reject') }}
                      </el-button>
                    </template>
                    <el-button
                      v-if="
                        humanProbes &&
                        row.kind === 'question' &&
                        row.decision === 'open' &&
                        !row.answer
                      "
                      link
                      type="primary"
                      :data-test="`advisor-answer-${row.id}`"
                      @click="openEdit(row, 'answer')"
                    >
                      {{ t('advisors.actions.answer') }}
                    </el-button>
                    <el-button
                      v-if="
                        humanProbes &&
                        row.kind === 'probe' &&
                        row.decision === 'open' &&
                        !row.answer
                      "
                      link
                      type="primary"
                      :data-test="`advisor-record-${row.id}`"
                      @click="openEdit(row, 'record')"
                    >
                      {{ t('advisors.actions.record') }}
                    </el-button>
                    <el-button
                      link
                      type="default"
                      :loading="busy === `copy-${row.id}`"
                      :data-test="`advisor-copy-${row.id}`"
                      @click="copy(row)"
                    >
                      {{ t('advisors.actions.copy') }}
                    </el-button>
                  </template>

                  <form
                    v-else
                    class="advisor-row__form"
                    :data-test="`advisor-edit-${row.id}`"
                    @submit.prevent="saveEdit(row)"
                  >
                    <div
                      v-if="edit.mode === 'record'"
                      class="advisor-row__results"
                    >
                      <el-button
                        v-for="r in PROBE_RESULTS"
                        :key="r"
                        link
                        :type="edit.result === r ? 'primary' : 'default'"
                        :aria-pressed="edit.result === r"
                        :data-test="`advisor-result-${r}`"
                        @click="edit.result = r"
                      >
                        {{ t(`advisors.row.result.${r}`) }}
                      </el-button>
                    </div>
                    <el-input
                      v-model="edit.text"
                      type="textarea"
                      :rows="2"
                      :maxlength="edit.mode === 'reject' ? 2000 : 4000"
                      :placeholder="
                        edit.mode === 'reject'
                          ? t('advisors.row.rejectReason')
                          : edit.mode === 'answer'
                            ? t('advisors.row.answerPlaceholder')
                            : t('advisors.row.recordPlaceholder')
                      "
                      :aria-label="
                        edit.mode === 'reject'
                          ? t('advisors.row.rejectReason')
                          : edit.mode === 'answer'
                            ? t('advisors.row.answerPlaceholder')
                            : t('advisors.row.recordPlaceholder')
                      "
                      data-test="advisor-edit-text"
                    />
                    <el-button
                      native-type="submit"
                      :type="edit.mode === 'reject' ? 'danger' : 'primary'"
                      :disabled="!edit.text.trim()"
                      :loading="busy === `edit-${row.id}`"
                      data-test="advisor-edit-save"
                    >
                      {{
                        edit.mode === 'reject'
                          ? t('advisors.actions.rejectSave')
                          : edit.mode === 'answer'
                            ? t('advisors.actions.answerSave')
                            : t('advisors.actions.recordSave')
                      }}
                    </el-button>
                    <el-button
                      link
                      type="default"
                      @click="closeEdit"
                    >
                      {{ t('advisors.actions.back') }}
                    </el-button>
                  </form>
                </div>
              </li>
            </ol>

            <el-collapse
              v-model="openSections"
              class="advisor-panel__details"
            >
              <el-collapse-item
                v-if="view.run.result?.claims?.length"
                name="claims"
                :title="t('advisors.run.claims')"
              >
                <ul class="advisor-panel__list">
                  <li
                    v-for="c in view.run.result.claims"
                    :key="c.id"
                  >
                    [{{ c.id }}] {{ c.kind }} · {{ c.status }}: {{ c.text }}
                  </li>
                </ul>
              </el-collapse-item>
              <el-collapse-item
                v-if="evidenceRows.length"
                name="evidence"
                :title="t('advisors.run.evidence')"
              >
                <ul
                  class="advisor-panel__list"
                  data-test="advisor-evidence"
                >
                  <li
                    v-for="e in evidenceRows"
                    :key="e.id"
                  >
                    [{{ e.id }}] {{ e.kind }} · {{ e.citation }}
                    <code v-if="e.excerpt">{{ e.excerpt }}</code>
                  </li>
                </ul>
              </el-collapse-item>
              <el-collapse-item
                v-if="view.run.result?.rivals?.length"
                name="rivals"
                :title="t('advisors.run.rivals')"
              >
                <ol class="advisor-panel__list">
                  <li
                    v-for="r in view.run.result.rivals"
                    :key="r.id"
                  >
                    {{ r.hypothesis }}
                  </li>
                </ol>
              </el-collapse-item>
              <el-collapse-item
                v-if="view.run.result?.needs?.length || notCheckedOf(view.run).length"
                name="needs"
                :title="t('advisors.run.needs')"
              >
                <ul class="advisor-panel__list">
                  <li
                    v-for="n in view.run.result?.needs ?? []"
                    :key="n.capability + n.text"
                  >
                    {{ n.capability }}: {{ n.text }}
                  </li>
                  <li
                    v-for="[tool, why] in notCheckedOf(view.run)"
                    :key="tool"
                  >
                    {{ t('advisors.run.notChecked') }}: {{ tool }}: {{ why }}
                  </li>
                </ul>
              </el-collapse-item>
            </el-collapse>
          </template>

          <!-- Bottom actions of a run that is over. -->
          <div
            v-if="view.kind === 'finished' || view.kind === 'stale' || view.kind === 'ended'"
            class="advisor-panel__actions"
          >
            <template v-if="canWrite">
              <el-button
                v-if="!capReached(state)"
                type="primary"
                :loading="busy === 'start'"
                data-test="advisor-rerun"
                @click="investigate(true)"
              >
                {{ t('advisors.actions.rerun') }}
              </el-button>
              <span
                v-else
                class="advisor-panel__note"
                data-test="advisor-cap"
              >
                {{ capText }}
              </span>
            </template>
          </div>
          <div
            v-else-if="view.kind === 'locked'"
            class="advisor-panel__actions"
          >
            <RouterLink
              v-if="view.jobRunId"
              :to="{ name: 'pipeline-run', params: { id: String(view.jobRunId) } }"
              data-test="advisor-open-run"
            >
              {{ t('advisors.actions.openRun', { id: view.jobRunId }) }}
            </RouterLink>
            <el-button
              v-if="canWrite && notDelivered(view.run).length"
              type="primary"
              :loading="busy === 'post'"
              data-test="advisor-post-comment"
              @click="postComment"
            >
              {{ t('advisors.actions.postComment') }}
            </el-button>
          </div>
        </template>
      </div>
    </el-dialog>
  </section>
</template>

<style scoped>
  .advisor-panel {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-sm);
    min-width: 0;
  }

  .advisor-panel__head {
    display: flex;
    align-items: center;
    gap: var(--spacing-sm);
  }

  .advisor-panel__status {
    color: var(--color-text-muted);
  }

  .advisor-panel__title {
    margin: 0;
    font-size: var(--font-size-base);
    font-weight: 600;
  }

  /* The dialog's content, at the dialog's text size; notes one step smaller. */
  .advisor-panel__body {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-sm);
    min-width: 0;
    font-size: var(--font-size-mini);
  }

  .advisor-panel__sub {
    margin: var(--spacing-sm) 0 0;
    font-size: var(--font-size-mini);
    font-weight: 600;
  }

  .advisor-panel__reason,
  .advisor-panel__summary,
  .advisor-panel__meta,
  .advisor-panel__note,
  .advisor-panel__error {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-xs);
    margin: 0;
  }

  .advisor-panel__note,
  .advisor-panel__meta {
    color: var(--color-text-muted);
    font-size: var(--font-size-micro);
  }

  .advisor-panel__error {
    color: var(--color-text-danger);
  }

  .advisor-panel__result {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: var(--spacing-xs) var(--spacing-md);
    margin: 0;
  }

  .advisor-panel__result dd {
    margin: 0;
  }

  .advisor-panel__actions,
  .advisor-row__actions,
  .advisor-row__results {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-sm);
  }

  .advisor-panel__list,
  .advisor-panel__holders,
  .advisor-rows {
    margin: 0;
    padding-left: var(--spacing-lg);
  }

  .advisor-rows {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-md);
  }

  .advisor-row__head {
    display: flex;
    flex-wrap: wrap;
    gap: var(--spacing-xs);
  }

  .advisor-row__text {
    margin: var(--spacing-xs) 0 0;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .advisor-row__why {
    margin: var(--spacing-xs) 0 0;
    color: var(--color-text-muted);
    font-size: var(--font-size-micro);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }

  .advisor-row__form {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: var(--spacing-sm);
    width: 100%;
  }
</style>
