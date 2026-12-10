<script setup lang="ts">
  import { computed, ref, watch } from 'vue'
  import { ElMessage } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import { advisorService } from '@/advisors/api'
  import type { AdvisorRun, AdvisorSuggestion } from '@/advisors/contract'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import { LABELLED_KINDS, tokenParts, type TextPart } from '@/advisors/tokens'
  import { createRequestSequence, settleToken, type RequestToken } from '@/utils/asyncGuard'

  // The accept-time review (design §6, "At accept"; ruling W16): the newest run's undecided and
  // accepted-but-uncommitted `amend` rows, before the ticket gets an accept status. Rows the person
  // accepted in the panel start checked, on a stale run too; every open row starts unchecked. Open
  // questions are answered inline (the answer route), and the answer's row joins the list checked.
  // "Accept ticket with N suggestions" commits only the checked rows; "Accept without suggestions"
  // commits nothing. Either way the run's rows still open then end `skipped-at-accept` (best effort:
  // a failure is logged and never blocks the accept), and the page writes the status exactly as it
  // would without the investigator. Closing the dialog changes nothing. Tokens show as a role label
  // with the raw token in its title; nothing is re-identified in the browser.
  const open = defineModel<boolean>({ default: false })
  const props = withDefaults(
    defineProps<{
      run: AdvisorRun
      rows: AdvisorSuggestion[]
      stale: boolean
      questions?: AdvisorSuggestion[]
    }>(),
    { questions: () => [] },
  )
  const emit = defineEmits<{ accept: [] }>()

  const { t } = useI18n()
  const { dateTime } = useTimeFormat()
  const service = advisorService()

  const checked = ref<number[]>([])
  const busy = ref(false)
  // Answer rows added in this dialog, the questions answered here, and the draft answers.
  const added = ref<AdvisorSuggestion[]>([])
  const answered = ref<number[]>([])
  const drafts = ref<Record<number, string>>({})
  const answering = ref<number | null>(null)
  // A commit still in flight when the dialog closes or opens afresh accepts nothing into it.
  const openings = createRequestSequence()

  watch(
    open,
    (isOpen) => {
      openings.cancel()
      busy.value = false
      answering.value = null
      if (isOpen) {
        checked.value = props.rows.filter((r) => r.decision === 'accepted').map((r) => r.id)
        added.value = []
        answered.value = []
        drafts.value = {}
      }
    },
    { immediate: true },
  )

  const count = computed(() => checked.value.length)
  const shownRows = computed(() => [...props.rows, ...added.value])
  const openQuestions = computed(() =>
    props.questions.filter((q) => !answered.value.includes(q.id)),
  )

  function tokenLabel(part: Extract<TextPart, { token: string }>): string {
    return LABELLED_KINDS.includes(part.kind)
      ? t(`advisors.token.${part.kind}`, { n: part.n })
      : part.token
  }

  async function answer(q: AdvisorSuggestion) {
    const text = (drafts.value[q.id] ?? '').trim()
    if (!text) return
    const token = openings.begin()
    answering.value = q.id
    const outcome = await settleToken(
      openings,
      token,
      () => service.answer(q.id, text),
      t('advisors.writeFailed'),
    )
    if (outcome.status === 'superseded') return
    answering.value = null
    if (outcome.status === 'failed') {
      ElMessage.error(outcome.message)
      return
    }
    answered.value = [...answered.value, q.id]
    added.value = [...added.value, outcome.value.amend]
    checked.value = [...checked.value, outcome.value.amend.id]
  }

  /**
   * Best effort: the run's rows still open end skipped-at-accept; a failure is logged and never
   * blocks the accept. False only when the dialog closed or opened afresh meanwhile.
   */
  async function skipOpen(token: RequestToken): Promise<boolean> {
    const outcome = await settleToken(
      openings,
      token,
      () => service.skipOpen(props.run.id),
      t('advisors.writeFailed'),
    )
    if (outcome.status === 'failed')
      console.warn(`advisor run #${props.run.id}: open rows not marked skipped`, outcome.message)
    return outcome.status !== 'superseded'
  }

  function toggle(id: number, on: unknown) {
    checked.value = on ? [...checked.value, id] : checked.value.filter((x) => x !== id)
  }

  async function acceptWithout() {
    const token = openings.begin()
    busy.value = true
    if (!(await skipOpen(token))) return
    busy.value = false
    open.value = false
    emit('accept')
  }

  async function commitAndAccept() {
    const token = openings.begin()
    busy.value = true
    const outcome = await settleToken(
      openings,
      token,
      () => service.commit(props.run.id, [...checked.value]),
      t('advisors.writeFailed'),
    )
    if (outcome.status === 'superseded') return
    if (outcome.status === 'failed') {
      busy.value = false
      ElMessage.error(outcome.message)
      return
    }
    // After the commit took the checked rows: only the unchecked ones are still open.
    if (!(await skipOpen(token))) return
    busy.value = false
    open.value = false
    emit('accept')
  }

  const ranAt = computed(() => dateTime(props.run.claimedAt ?? props.run.createdAt))
</script>

<template>
  <el-dialog
    v-model="open"
    :title="t('advisors.review.title')"
    data-test="advisor-review-dialog"
  >
    <p class="advisor-review__intro">
      {{ t('advisors.review.intro', { id: run.id, person: run.startedBy }) }}
    </p>
    <ul class="advisor-review__rows">
      <li
        v-for="row in shownRows"
        :key="row.id"
        class="advisor-review__row"
        :data-test="`advisor-review-row-${row.id}`"
      >
        <el-checkbox
          :model-value="checked.includes(row.id)"
          :disabled="busy"
          :data-test="`advisor-review-check-${row.id}`"
          @update:model-value="(on: unknown) => toggle(row.id, on)"
        />
        <div class="advisor-review__body">
          <p class="advisor-review__head">
            <el-tag size="small">{{ row.kind }}</el-tag>
            <el-tag
              v-if="row.decision === 'accepted'"
              size="small"
              type="success"
            >
              {{ t('advisors.row.decision.accepted') }}
            </el-tag>
            <el-tag
              v-for="flag in row.flags"
              :key="flag"
              size="small"
              type="warning"
            >
              {{ flag }}
            </el-tag>
          </p>
          <p class="advisor-review__text">
            <template
              v-for="(part, i) in tokenParts(row.proposed)"
              :key="i"
            >
              <el-tag
                v-if="'token' in part"
                size="small"
                type="info"
                effect="plain"
                :title="part.token"
                data-test="advisor-token"
              >
                {{ tokenLabel(part) }}
              </el-tag>
              <template v-else>{{ part.text }}</template>
            </template>
          </p>
          <p
            v-if="stale"
            class="advisor-review__stale"
            :data-test="`advisor-review-stale-${row.id}`"
          >
            {{ t('advisors.review.staleRow', { at: ranAt }) }}
          </p>
        </div>
      </li>
    </ul>

    <template v-if="openQuestions.length">
      <p class="advisor-review__intro advisor-review__questions">
        {{ t('advisors.review.questions') }}
      </p>
      <ul class="advisor-review__rows">
        <li
          v-for="q in openQuestions"
          :key="q.id"
          class="advisor-review__body"
          :data-test="`advisor-review-question-${q.id}`"
        >
          <p class="advisor-review__text">
            <template
              v-for="(part, i) in tokenParts(q.proposed)"
              :key="i"
            >
              <el-tag
                v-if="'token' in part"
                size="small"
                type="info"
                effect="plain"
                :title="part.token"
                data-test="advisor-token"
              >
                {{ tokenLabel(part) }}
              </el-tag>
              <template v-else>{{ part.text }}</template>
            </template>
          </p>
          <el-input
            v-model="drafts[q.id]"
            type="textarea"
            :rows="2"
            :maxlength="4000"
            :disabled="busy"
            :placeholder="t('advisors.row.answerPlaceholder')"
            :aria-label="t('advisors.row.answerPlaceholder')"
          />
          <div>
            <el-button
              type="primary"
              :disabled="busy || !(drafts[q.id] ?? '').trim()"
              :loading="answering === q.id"
              :data-test="`advisor-review-answer-${q.id}`"
              @click="answer(q)"
            >
              {{ t('advisors.actions.answerSave') }}
            </el-button>
          </div>
        </li>
      </ul>
    </template>

    <template #footer>
      <el-button
        data-test="advisor-review-back"
        @click="open = false"
      >
        {{ t('advisors.actions.back') }}
      </el-button>
      <el-button
        :disabled="busy || answering !== null"
        data-test="advisor-review-without"
        @click="acceptWithout"
      >
        {{ t('advisors.review.without') }}
      </el-button>
      <el-button
        type="primary"
        :disabled="count === 0 || answering !== null"
        :loading="busy"
        data-test="advisor-review-commit"
        @click="commitAndAccept"
      >
        {{ t('advisors.review.commit', { n: count }) }}
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
  .advisor-review__intro,
  .advisor-review__head,
  .advisor-review__text,
  .advisor-review__stale {
    margin: 0;
  }

  .advisor-review__rows {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-sm);
    padding: 0;
    margin: var(--spacing-sm) 0 0;
    list-style: none;
  }

  .advisor-review__row {
    display: flex;
    gap: var(--spacing-sm);
    align-items: flex-start;
  }

  .advisor-review__body {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-xs);
    min-width: 0;
    overflow-wrap: anywhere;
  }

  .advisor-review__head {
    display: flex;
    flex-wrap: wrap;
    gap: var(--spacing-xs);
  }

  .advisor-review__questions {
    margin-top: var(--spacing-md);
  }

  .advisor-review__stale {
    font-size: var(--font-size-small);
    color: var(--color-text-muted);
  }
</style>
