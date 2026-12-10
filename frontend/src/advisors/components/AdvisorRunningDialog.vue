<script setup lang="ts">
  import { computed, ref, watch } from 'vue'
  import { ElMessage } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import { advisorService } from '@/advisors/api'
  import type { AdvisorRun } from '@/advisors/contract'
  import { useAuthStore } from '@/stores/auth'
  import { createRequestSequence, settleToken } from '@/utils/asyncGuard'

  // An accept status picked while an investigation is queued or running (design §6, "At accept").
  // "Accept now" is everyone's: the status is written at once and the run's rows end
  // `superseded-by-intake` when it finishes (the backend's worker does that). "Cancel it and accept"
  // is the requester's or an Admin's: the cancel first, the status only once the server took it.
  // "Wait" closes the dialog and changes nothing.
  const open = defineModel<boolean>({ default: false })
  // `budgetMs` is the state route's: the run's own budget, else the definition's bridge budget.
  const props = defineProps<{ run: AdvisorRun; budgetMs?: number | null }>()
  const emit = defineEmits<{ accept: [] }>()

  const { t } = useI18n()
  const auth = useAuthStore()
  const service = advisorService()

  // No budget served: the bridge route's 30 min, the longer of the two.
  const FALLBACK_BUDGET_MIN = 30

  const busy = ref(false)
  const openings = createRequestSequence()
  watch(open, () => {
    openings.cancel()
    busy.value = false
  })

  const mayCancel = computed(
    () => props.run.startedBy === auth.currentUser?.username || auth.isAdmin === true,
  )

  const minutesLeft = computed(() => {
    const budget = props.budgetMs ? Math.round(props.budgetMs / 60_000) : FALLBACK_BUDGET_MIN
    const since = props.run.claimedAt
    if (!since) return budget
    const elapsed = Math.round((Date.now() - Date.parse(since)) / 60_000)
    return Math.max(1, budget - elapsed)
  })

  function acceptNow() {
    open.value = false
    emit('accept')
  }

  async function cancelAndAccept() {
    const token = openings.begin()
    busy.value = true
    const outcome = await settleToken(
      openings,
      token,
      () => service.cancel(props.run.id),
      t('advisors.writeFailed'),
    )
    if (outcome.status === 'superseded') return
    busy.value = false
    if (outcome.status === 'failed') {
      ElMessage.error(outcome.message)
      return
    }
    open.value = false
    emit('accept')
  }
</script>

<template>
  <el-dialog
    v-model="open"
    :title="t('advisors.running.title')"
    data-test="advisor-running-dialog"
  >
    <p class="advisor-running__text">
      {{
        t('advisors.running.body', {
          id: run.id,
          person: run.startedBy,
          status: t(`advisors.status.${run.status}`),
          min: minutesLeft,
        })
      }}
    </p>
    <p class="advisor-running__note">{{ t('advisors.running.acceptNowNote') }}</p>
    <p
      v-if="!mayCancel"
      class="advisor-running__note"
      data-test="advisor-running-cancel-only"
    >
      {{ t('advisors.live.cancelOnly', { person: run.startedBy }) }}
    </p>

    <template #footer>
      <el-button
        data-test="advisor-running-wait"
        @click="open = false"
      >
        {{ t('advisors.running.wait') }}
      </el-button>
      <el-button
        v-if="mayCancel"
        :loading="busy"
        data-test="advisor-running-cancel-accept"
        @click="cancelAndAccept"
      >
        {{ t('advisors.running.cancelAccept') }}
      </el-button>
      <el-button
        type="primary"
        :disabled="busy"
        data-test="advisor-running-accept-now"
        @click="acceptNow"
      >
        {{ t('advisors.running.acceptNow') }}
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
  .advisor-running__text,
  .advisor-running__note {
    margin: 0 0 var(--spacing-sm);
  }

  .advisor-running__note {
    font-size: var(--font-size-small);
    color: var(--color-text-muted);
  }
</style>
