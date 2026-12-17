<script setup lang="ts">
  import { computed, ref, watch } from 'vue'
  import { ElMessage } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import { newIdempotencyKey, postAction } from '@/workflow/actionsApi'
  import type { ActionRequest, ActionResponse } from '@/workflow/contract'

  // The one dialog every human action goes through (POST /api/actions, HAC §2.1): a required
  // reason, the action's own fields in the default slot, and the answer. Applied / recorded closes
  // with a toast; a refusal or a deferral stays open and shows the RefusalKind in words plus the
  // backend's sentence. The Idempotency-Key lives as long as one attempt: a network failure retries
  // with the same key (the backend returns the first answer), a refusal starts a new one so the
  // person can fix what was refused and send again.
  const props = defineProps<{
    modelValue: boolean
    // Everything but the reason; read when sending, so it sees the slot fields' current values.
    request: () => Omit<ActionRequest, 'reason'>
    title?: string
  }>()
  const emit = defineEmits<{
    'update:modelValue': [boolean]
    // Every answer the backend gave (also a refusal: it is recorded on the run page).
    done: [ActionResponse]
  }>()

  const { t } = useI18n()

  const reason = ref('')
  const busy = ref(false)
  const outcome = ref<ActionResponse | null>(null)
  const failure = ref<string | null>(null)
  let idemKey = newIdempotencyKey()

  const actionName = computed(() => props.request().action)
  const label = computed(() => t(`runActions.action.${actionName.value}`))

  watch(
    () => props.modelValue,
    (open) => {
      if (!open) return
      reason.value = ''
      outcome.value = null
      failure.value = null
      idemKey = newIdempotencyKey()
    },
    { immediate: true },
  )

  const open = computed({
    get: () => props.modelValue,
    set: (v: boolean) => emit('update:modelValue', v),
  })

  const refusal = computed(() => {
    const o = outcome.value
    if (o?.result === 'refused') {
      return {
        title: t('runActions.dialog.refused', { kind: t(`runActions.refusal.${o.kind}`) }),
        text: o.text,
        members: o.members ?? [],
      }
    }
    if (o?.result === 'deferred') {
      return {
        title: t('runActions.dialog.deferred', { reason: o.holdReason }),
        text: o.text,
        members: [],
      }
    }
    return null
  })

  async function send(): Promise<boolean> {
    failure.value = null
    if (reason.value.trim() === '') {
      failure.value = t('runActions.dialog.reasonRequired')
      return false
    }
    busy.value = true
    try {
      const res = await postAction({ ...props.request(), reason: reason.value.trim() }, idemKey)
      outcome.value = res
      emit('done', res)
      if (res.result === 'refused' || res.result === 'deferred') {
        idemKey = newIdempotencyKey()
        return false
      }
      if (res.result === 'recorded') {
        ElMessage.success(
          res.quorum
            ? t('runActions.dialog.quorum', { action: label.value, ...res.quorum })
            : t('runActions.dialog.recorded', { action: label.value }),
        )
        return true
      }
      ElMessage.success(t('runActions.dialog.applied', { action: label.value }))
      for (const e of res.effects ?? []) {
        if (e.outcome === 'refused') {
          ElMessage.warning(
            t('runActions.dialog.effectRefused', { effect: e.effect, text: e.text ?? '' }),
          )
        } else if (e.outcome === 'pending') {
          ElMessage.info(t('runActions.dialog.effectPending', { effect: e.effect }))
        }
      }
      return true
    } catch (e) {
      failure.value = t('runActions.dialog.failedWithReason', {
        reason: e instanceof Error ? e.message : String(e),
      })
      return false
    } finally {
      busy.value = false
    }
  }
</script>

<template>
  <el-dialog
    v-model="open"
    :title="title ?? label"
    width="560px"
  >
    <el-alert
      v-if="refusal"
      type="error"
      :closable="false"
      :title="refusal.title"
      data-test="action-refused"
    >
      <p class="action-text">{{ refusal.text }}</p>
      <ul
        v-if="refusal.members.length > 0"
        class="action-members"
      >
        <li
          v-for="m in refusal.members"
          :key="m.runId"
        >
          {{
            t('runActions.dialog.member', {
              run: m.runId.slice(0, 8),
              result: m.kind ? t(`runActions.refusal.${m.kind}`) : m.result,
            })
          }}
          <template v-if="m.text">— {{ m.text }}</template>
        </li>
      </ul>
    </el-alert>
    <el-alert
      v-if="failure"
      type="error"
      :closable="false"
      :title="failure"
      data-test="action-failed"
    />
    <el-form
      :model="{ reason }"
      label-position="top"
    >
      <slot />
      <el-form-item
        :label="t('runActions.dialog.reason')"
        required
      >
        <el-input
          v-model="reason"
          type="textarea"
          :placeholder="t('runActions.dialog.reasonPlaceholder')"
          data-test="action-reason"
        />
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button
        :disabled="busy"
        data-test="action-cancel"
        @click="open = false"
      >
        {{ t('runActions.dialog.cancel') }}
      </el-button>
      <el-button
        type="primary"
        :loading="busy"
        data-test="action-send"
        @click="send"
      >
        {{ t('runActions.dialog.send') }}
      </el-button>
    </template>
  </el-dialog>
</template>

<style scoped>
  .action-text {
    margin: 0;
    overflow-wrap: anywhere;
  }

  .action-members {
    margin: var(--spacing-xs) 0 0;
    padding-left: var(--spacing-md);
  }
</style>
