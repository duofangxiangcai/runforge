<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import WorkTable from '@/components/WorkTable.vue'
  // The Usage tab (slice 1): the refused-call list and the limits card. It refreshes the list every
  // 5 s while mounted (R-61). Charts and aggregates are slice 1b.
  import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
  import { ElMessage } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import { ApiError } from '@/api'
  import { useAiProvidersStore } from '@/stores/aiProviders'

  const { t } = useI18n()
  const store = useAiProvidersStore()

  const REFRESH_MS = 5000
  let timer: ReturnType<typeof setInterval> | undefined
  const refresh = () => store.loadCalls('refused')
  // `store.error` is shared with the provider list and only a list load clears it.
  async function retry() {
    await store.load()
    await refresh()
  }
  onMounted(() => {
    void refresh()
    timer = setInterval(() => {
      if (document.visibilityState !== 'hidden') void refresh()
    }, REFRESH_MS)
  })
  onUnmounted(() => clearInterval(timer))

  const columns = [
    { prop: 'at', label: t('aiProviders.usage.colTime'), template: 'at', width: 190 },
    { prop: 'purpose', label: t('aiProviders.usage.colPurpose') },
    { prop: 'callerKind', label: t('aiProviders.usage.colCaller'), template: 'caller' },
    { prop: 'ticketId', label: t('aiProviders.usage.colTicket'), width: 130 },
    { prop: 'reason', label: t('aiProviders.usage.colReason'), template: 'reason' },
  ]

  // ---- Limits card: the verification switch, changed through a dialog ---------------------------
  const verification = computed(() => store.gatewayState?.verification ?? null)
  const lockText = computed(() => {
    const lock = verification.value?.lock
    return lock ? t(`aiProviders.usage.lock${lock[0].toUpperCase()}${lock.slice(1)}`) : ''
  })

  const dialogOpen = ref(false)
  const form = reactive({ verificationMode: false })
  function openEdit() {
    form.verificationMode = verification.value?.mode ?? false
    dialogOpen.value = true
  }
  async function save() {
    try {
      await store.setVerificationMode(form.verificationMode)
      ElMessage.success(t('aiProviders.usage.saved'))
    } catch (err) {
      const reason = err instanceof ApiError ? err.messages.join('; ') : ''
      ElMessage.error(t('aiProviders.usage.saveFailed', { reason }))
      return false // keep the dialog open
    }
  }
</script>

<template>
  <div data-test="usage-tab">
    <el-card
      :header="$t('aiProviders.usage.limitsTitle')"
      class="page-section"
      data-test="limits-card"
    >
      <div class="limits">
        <div>
          <strong>{{ $t('aiProviders.usage.verification') }}</strong>
          <div data-test="verification-state">
            {{
              verification?.mode
                ? $t('aiProviders.usage.verificationOn')
                : $t('aiProviders.usage.verificationOff')
            }}
          </div>
          <div
            v-if="lockText"
            class="limits__hint"
          >
            {{ lockText }}
          </div>
        </div>
        <el-button
          :disabled="!verification"
          data-test="verification-edit"
          @click="openEdit"
        >
          {{ $t('aiProviders.usage.edit') }}
        </el-button>
      </div>
    </el-card>

    <el-card
      :header="$t('aiProviders.usage.refusalsTitle')"
      data-test="refusals-card"
    >
      <div class="refusals__bar">
        <span class="limits__hint">{{ $t('aiProviders.usage.autoRefresh') }}</span>
        <el-button
          data-test="refresh"
          @click="refresh"
        >
          <AppIcon name="sync" />
          {{ $t('aiProviders.usage.refresh') }}
        </el-button>
      </div>

      <LoadErrorAlert
        v-if="store.error"
        :title="$t('common.loadFailed')"
        :detail="store.error"
        @retry="retry"
      />
      <WorkTable
        v-else
        :columns="columns"
        :data="store.calls"
        :show-search="false"
        :show-pagination="false"
        :show-filter-select="false"
      >
        <template #empty>
          {{ $t('aiProviders.usage.empty') }}
        </template>
        <template #at="{ row }">
          {{ new Date(row.at).toLocaleString() }}
          <el-tag
            v-if="!row.written"
            type="warning"
            size="small"
          >
            {{ $t('aiProviders.usage.ringOnly') }}
          </el-tag>
        </template>
        <template #caller="{ row }">{{ row.callerKind }} {{ row.callerRef }}</template>
        <template #reason="{ row }">
          <strong>{{ row.reason }}</strong>
          <div
            v-if="row.detail"
            class="limits__hint"
          >
            {{ row.detail }}
          </div>
        </template>
      </WorkTable>
    </el-card>

    <el-dialog
      v-model="dialogOpen"
      v-model:form-value="form"
      width="420px"
      :title="$t('aiProviders.usage.dialogTitle')"
      :on-submit="save"
    >
      <el-form-item
        prop="verificationMode"
        :label="$t('aiProviders.usage.verification')"
        :tooltip="$t('aiProviders.usage.dialogHint')"
      >
        <el-switch
          v-model="form.verificationMode"
          :right-label="$t('aiProviders.usage.switchLabel')"
        />
      </el-form-item>
    </el-dialog>
  </div>
</template>

<style scoped>
  /* The card body would inherit Ui's 20px base size; the page text around it is 14px. */
  .limits {
    font-size: var(--font-size-mini);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--spacing-md);
  }

  .limits__hint {
    font-size: 0.78rem;
    color: var(--el-text-color-secondary);
  }

  .refusals__bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: var(--spacing-sm);
  }
</style>
