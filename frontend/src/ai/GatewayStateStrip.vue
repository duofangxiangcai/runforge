<script setup lang="ts">
  // The gateway state strip: one line per current fact (blocks, budgets, verification lock, token
  // problems, readiness, ...). Shown above the tabs, so it is on every tab. It polls the state every
  // 5 s while mounted. The lock takeover is guarded twice: the button is disabled while the holder's
  // heartbeat is fresh, and a confirm names the holder; the backend's refusal text is shown verbatim.
  import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
  import { ElMessage, ElMessageBox } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import { ApiError } from '@/api'
  import { useAiProvidersStore } from '@/stores/aiProviders'

  const { t } = useI18n()
  const store = useAiProvidersStore()

  // Takeover is allowed only past this heartbeat age (the lock's own rule, 60 s).
  const STALE_MS = 60_000

  let stop: (() => void) | undefined
  onMounted(() => {
    stop = store.pollState()
  })
  onUnmounted(() => stop?.())

  // "Now" moves with each state refresh, so the heartbeat age is as fresh as the data.
  const now = ref(Date.now())
  watch(
    () => store.gatewayState,
    () => {
      now.value = Date.now()
    },
  )

  type Level = 'info' | 'warning' | 'error' | 'success'
  interface Line {
    key: string
    level: Level
    text: string
  }

  const lock = computed(() => store.gatewayState?.instance.lock ?? null)
  const heartbeatAgeS = computed(() =>
    lock.value
      ? Math.max(0, Math.round((now.value - Date.parse(lock.value.heartbeatAt)) / 1000))
      : 0,
  )
  const secondary = computed(() => !!store.gatewayState && !store.gatewayState.instance.holder)
  const holderStale = computed(() => heartbeatAgeS.value * 1000 > STALE_MS)

  const usd = (n: number) => `$${n.toFixed(2)}`
  const overWarn = (b: {
    spentTokens: number
    spentUsd: number
    limitTokens?: number
    limitUsd?: number
    warnPct?: number
  }) => {
    if (b.warnPct == null) return false
    const share = Math.max(
      b.limitTokens ? b.spentTokens / b.limitTokens : 0,
      b.limitUsd ? b.spentUsd / b.limitUsd : 0,
    )
    return share * 100 >= b.warnPct
  }

  type GatewayState = NonNullable<typeof store.gatewayState>
  type AddLine = (key: string, level: Level, text: string) => void

  // The tail of the strip: token and routing counters, then readiness.
  function addCounterLines(s: GatewayState, add: AddLine) {
    if (s.invalidTokensLastHour > 0)
      add(
        'invalid-tokens',
        'warning',
        t('aiProviders.state.invalidTokens', { n: s.invalidTokensLastHour }),
      )
    if (s.unknownBodyFields > 0)
      add(
        'unknown-fields',
        'info',
        t('aiProviders.state.unknownFields', { n: s.unknownBodyFields }),
      )
    if (s.envRoutedPurposes > 0)
      add('env-routed', 'info', t('aiProviders.state.envRouted', { n: s.envRoutedPurposes }))
    if (s.unwrittenRefusals > 0)
      add('unwritten', 'warning', t('aiProviders.state.unwritten', { n: s.unwrittenRefusals }))
    const inFlight = Object.values(s.readiness.inFlight).reduce((a, b) => a + b, 0)
    const running = s.readiness.runningAttempts
    const ready = running === 0 && inFlight === 0
    add(
      'readiness',
      ready ? 'success' : 'warning',
      ready
        ? t('aiProviders.state.ready')
        : t('aiProviders.state.notReady', { inFlight, running: running ?? '?' }),
    )
  }

  const lines = computed<Line[]>(() => {
    const out: Line[] = []
    const add = (key: string, level: Level, text: string) => out.push({ key, level, text })
    if (store.stateError)
      add('error', 'error', t('aiProviders.state.loadFailed', { error: store.stateError }))
    const s = store.gatewayState
    if (!s) return out
    if (s.shuttingDown) add('shutting-down', 'warning', t('aiProviders.state.shuttingDown'))
    if (s.tokenSecretMissing) add('secret-missing', 'error', t('aiProviders.state.secretMissing'))
    if (s.importedAt === null && s.tokenSecretMissing)
      add('import-pending', 'warning', t('aiProviders.state.importPending'))
    for (const b of s.blocked)
      add(
        `blocked:${b.providerId}`,
        'error',
        t('aiProviders.state.blocked', { id: b.providerId, reason: b.reason }),
      )
    for (const b of s.budgets.filter(overWarn))
      add(`budget:${b.key}`, 'warning', t('aiProviders.state.budgetWarn', { key: b.key }))
    if (s.unassignedUsed.length)
      add(
        'unassigned',
        'warning',
        t('aiProviders.state.unassigned', { purposes: s.unassignedUsed.join(', ') }),
      )
    add(
      'today',
      'info',
      s.today.incomplete
        ? t('aiProviders.state.todayIncomplete', { usd: usd(s.today.spentUsd) })
        : t('aiProviders.state.today', { usd: usd(s.today.spentUsd) }),
    )
    if (s.unpricedPaidRoutes.length)
      add(
        'unpriced',
        'warning',
        t('aiProviders.state.unpriced', { n: s.unpricedPaidRoutes.length }),
      )
    if (s.cloudMarkedFree.length)
      add(
        'cloud-free',
        'warning',
        t('aiProviders.state.cloudFree', { ids: s.cloudMarkedFree.join(', ') }),
      )
    if (s.verification.lock)
      add(
        'verification',
        'info',
        t('aiProviders.state.verification', { source: s.verification.lock }),
      )
    addCounterLines(s, add)
    return out
  })

  const taking = ref(false)
  async function takeOver() {
    const l = lock.value
    if (!l || taking.value) return
    try {
      await ElMessageBox.confirm(
        t('aiProviders.state.takeoverConfirm', {
          holder: l.hostPid,
          backendPid: l.backendPid,
          heartbeat: l.heartbeatAt,
        }),
        t('aiProviders.state.takeoverTitle'),
      )
    } catch {
      return // cancelled
    }
    taking.value = true
    try {
      await store.takeOverLock()
      ElMessage.success(t('aiProviders.state.takeoverDone'))
    } catch (err) {
      // The backend's refusal text (heartbeat-gated) is the reason; show it as it is.
      const reason = err instanceof ApiError ? err.messages.join('; ') : ''
      ElMessage.error(t('aiProviders.state.takeoverFailed', { reason }))
    } finally {
      taking.value = false
    }
  }
</script>

<template>
  <div
    class="state-strip"
    data-test="gateway-state-strip"
  >
    <el-alert
      v-for="line in lines"
      :key="line.key"
      :type="line.level"
      :closable="false"
      :data-test="`state-${line.key}`"
    >
      {{ line.text }}
    </el-alert>

    <el-alert
      v-if="secondary && lock"
      type="warning"
      :closable="false"
      data-test="state-secondary"
    >
      {{ $t('aiProviders.state.secondary', { holder: lock.hostPid }) }}
      <span
        v-if="!holderStale"
        data-test="state-holder-alive"
      >
        {{ $t('aiProviders.state.holderAlive', { s: heartbeatAgeS }) }}
      </span>
      <el-button
        :disabled="!holderStale || taking"
        :loading="taking"
        data-test="takeover"
        @click="takeOver"
      >
        {{ $t('aiProviders.state.takeover') }}
      </el-button>
    </el-alert>
  </div>
</template>

<style scoped>
  .state-strip {
    display: flex;
    flex-direction: column;
    gap: var(--spacing-sm);
  }
</style>
