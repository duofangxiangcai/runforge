<script setup lang="ts">
  import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue'
  import { ElMessage } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import { demoToken } from '@/agent/runStatus'
  import type {
    ChainStep,
    ConnectorCredentialStatus,
    Outcome,
    OutcomeReason,
  } from '@/connectors/contract'
  import { createConnectorCredentialService, navigateTo } from '@/connectors/fetchProvider'
  import { POPUP_DONE_PATH, openConnectPopup, watchPopup } from '@/connectors/popup'
  import { useAuthStore } from '@/stores/auth'
  import { useRelayStore } from '@/stores/relay'
  import type { Connector } from '@/auth/connectors'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import { rememberSsoResume } from '@/utils/safeRedirect'

  // The message for a chain that gave no url: its reason, unless there is none or it is the plain
  // "not configured".
  function chainFailureKey(reason: string | undefined) {
    return reason && reason !== 'not-configured'
      ? `settings.chainReason.${reason}`
      : 'settings.oauthNotConfigured'
  }

  // Per-user credential card for a server-persisted connector (ERPNext, GitLab, Jira): persists to the
  // governed `/api/connectors/<id>/credential` BFF (server-side AES-256-GCM, owner-scoped). The secret
  // is write-only: we show only configured/updated status and never prefill the inputs.
  const props = defineProps<{ connector: Connector; outcome?: Outcome }>()
  // A Connect that ran in a popup has ended (done or closed): the page re-reads the outcomes.
  const emit = defineEmits<{ connected: [] }>()
  const cred = props.connector.credential
  const id = props.connector.id
  // Without an OAuth flow (Jira) there is no Connect, and the token form is the card's only input.
  const oauth = props.connector.oauth === true
  const openItems = ref<string[]>(oauth ? [] : ['token'])
  const { t } = useI18n()
  const { dateTime } = useTimeFormat()
  const auth = useAuthStore()
  const svc = createConnectorCredentialService(() => demoToken(auth.currentUser?.username))
  // A ticket source's credential decides who "me" is there; a new or cleared one may be somebody else.
  const forgetTicketIdentity = () => {
    if (id === 'erpnext' || id === 'jira') useRelayStore().forgetIdentity(id)
  }

  const form = reactive<Record<string, string>>(
    Object.fromEntries(cred.fields.map((f) => [f.key, ''])),
  )
  const status = ref<ConnectorCredentialStatus>({ configured: false })
  // A failed read is not "not connected": the card says the state is unknown instead.
  const loadFailed = ref(false)
  const busy = ref(false)
  // Bumped by every save/clear, so a slow initial read cannot overwrite the status they returned.
  let statusRevision = 0

  onMounted(async () => {
    const revision = statusRevision
    try {
      const next = await svc.getStatus(id)
      if (revision === statusRevision) status.value = next
    } catch {
      if (revision === statusRevision) loadFailed.value = true
    }
  })

  function setStatus(next: ConnectorCredentialStatus): void {
    statusRevision++
    loadFailed.value = false
    status.value = next
  }

  async function save() {
    // `:loading` dims the button but does not block a second click.
    if (busy.value) return
    if (cred.fields.some((f) => !form[f.key].trim())) {
      ElMessage.error(t('settings.leaveBlankHint'))
      return
    }
    busy.value = true
    try {
      const payload = { apiKey: '', apiSecret: '' }
      for (const f of cred.fields) payload[f.target] = form[f.key]
      setStatus(await svc.store(id, payload))
      forgetTicketIdentity()
      for (const f of cred.fields) form[f.key] = ''
      ElMessage.success(t('settings.savedPersisted'))
    } catch {
      ElMessage.error(t('settings.saveFailed'))
    } finally {
      busy.value = false
    }
  }

  // Connect runs in a popup (connectors/popup.ts): it opens on this app's start page at once, this
  // card asks for the chain meanwhile, and the popup's button sends it to the system's authorization
  // page. The card re-reads itself when the popup ends. A blocked popup falls back to handing the
  // whole page over. A null url says why there is none.
  let stopWatch: (() => void) | null = null
  onBeforeUnmount(() => stopWatch?.())

  async function popupEnded() {
    stopWatch = null
    busy.value = false
    try {
      setStatus(await svc.getStatus(id))
    } catch {
      // The card keeps its last status; the page's outcome read still says what happened.
    }
    forgetTicketIdentity()
    emit('connected')
  }

  function endPopup(popup: Window) {
    stopWatch?.()
    stopWatch = null
    popup.close()
  }

  // What a popup watch needs to carry the chain's url to the window once both are there.
  function watchForGo(popup: Window) {
    const flow = { url: null as string | null, goWanted: false }
    stopWatch = watchPopup(popup, {
      onDone: () => void popupEnded(),
      onGo: () => {
        if (flow.url) popup.location.href = flow.url
        else flow.goWanted = true
      },
    })
    return flow
  }

  function followStep(
    step: ChainStep,
    popup: Window | null,
    flow: ReturnType<typeof watchForGo> | null,
  ) {
    if (step.url && popup && flow) {
      flow.url = step.url
      // Clicked before the chain was there: go now.
      if (flow.goWanted && !popup.closed) popup.location.href = step.url
    } else if (step.url) {
      // An SSO session (it has an email) resumes on the way back; see rememberSsoResume.
      if (auth.currentUser?.email) rememberSsoResume('/settings')
      navigateTo(step.url)
    } else {
      if (popup) endPopup(popup)
      ElMessage.warning(t(chainFailureKey(step.reason)))
    }
  }

  async function connect() {
    if (busy.value) return
    // Before any await: a browser opens a window only in direct answer to the click.
    const popup = openConnectPopup(id)
    busy.value = true
    const flow = popup ? watchForGo(popup) : null
    try {
      const step = await svc.chain(popup ? POPUP_DONE_PATH : '/settings', id)
      followStep(step, popup, flow)
    } catch {
      if (popup) endPopup(popup)
      ElMessage.error(t('settings.connectFailed'))
    } finally {
      // While the popup runs the card stays busy, so a second click does not start a second flow.
      if (!stopWatch) busy.value = false
    }
  }

  // An attempt that never reached the system says nothing about a credential that works, so it is
  // hidden while the card is connected (it lingered after a host move and its revert).
  const TRANSIENT_REASONS: ReadonlySet<OutcomeReason> = new Set(['unreachable', 'interrupted'])

  // The last attempt is shown while it is newer than the stored credential, a manual token included.
  const showOutcome = computed(() => {
    const o = props.outcome
    if (o?.result !== 'skipped' || !o.reason) return false
    const connected = status.value.configured && !status.value.needsReconnect
    if (connected && TRANSIENT_REASONS.has(o.reason)) return false
    const stored = status.value.configured ? status.value.updatedAt : undefined
    return !stored || Date.parse(o.at) > Date.parse(stored)
  })

  async function clear() {
    if (busy.value) return
    busy.value = true
    try {
      setStatus(await svc.clear(id))
      forgetTicketIdentity()
      ElMessage.success(t('settings.cleared'))
    } catch {
      ElMessage.error(t('settings.saveFailed'))
    } finally {
      busy.value = false
    }
  }
</script>

<template>
  <el-card
    :header="props.connector.label"
    class="settings__card"
  >
    <div :class="`${id}-status`">
      <el-tag
        :type="
          status.needsReconnect || loadFailed ? 'warning' : status.configured ? 'success' : 'info'
        "
        data-test="state"
      >
        <template v-if="loadFailed">{{ $t('settings.statusUnknown') }}</template>
        <template v-else-if="status.needsReconnect">{{ $t('settings.needsReconnect') }}</template>
        <template v-else-if="status.kind === 'oauth'">
          {{ $t('settings.connectedAs', { email: status.accountEmail ?? '' }) }}
        </template>
        <template v-else-if="status.configured">{{ $t('settings.manualToken') }}</template>
        <template v-else>{{ $t('settings.notConnected') }}</template>
      </el-tag>
      <span
        v-if="status.configured && status.updatedAt"
        :class="`${id}-status__at`"
      >
        {{ $t('settings.lastUpdated', { at: dateTime(status.updatedAt ?? '') }) }}
      </span>
    </div>

    <p
      v-if="status.needsReconnect && status.reconnectReason"
      :class="`${id}-note`"
      data-test="reconnect-reason"
    >
      {{ $t(`settings.reconnectReason.${status.reconnectReason}`) }}
    </p>

    <p
      v-if="showOutcome && outcome?.reason"
      :class="`${id}-note`"
      data-test="outcome"
    >
      {{ $t(`settings.outcome.${outcome.reason}`) }}
      <template v-if="outcome.reason === 'identity-mismatch' && outcome.otherAccount">
        {{ $t('settings.otherAccount', { email: outcome.otherAccount }) }}
      </template>
    </p>

    <div :class="`${id}-actions`">
      <el-button
        v-if="oauth"
        type="primary"
        :loading="busy"
        data-test="connect"
        @click="connect"
      >
        {{ $t('settings.connect') }}
      </el-button>
      <el-button
        :disabled="busy || !status.configured"
        data-test="disconnect"
        @click="clear"
      >
        {{ $t('settings.disconnect') }}
      </el-button>
    </div>

    <el-collapse v-model="openItems">
      <el-collapse-item
        :title="$t(oauth ? 'settings.useTokenInstead' : 'settings.token')"
        name="token"
      >
        <el-form
          :model="form"
          label-position="top"
        >
          <el-form-item
            v-for="f in cred.fields"
            :key="f.key"
            :label="$t(f.labelKey)"
            :prop="f.key"
          >
            <el-input
              v-model="form[f.key]"
              type="password"
              show-password
              :placeholder="$t('settings.leaveBlankHint')"
            />
          </el-form-item>
        </el-form>

        <p :class="`${id}-note`">{{ $t(cred.noteKey) }}</p>

        <el-button
          type="primary"
          :loading="busy"
          data-test="save"
          @click="save"
        >
          {{ $t('common.save') }}
        </el-button>
      </el-collapse-item>
    </el-collapse>
  </el-card>
</template>

<style scoped>
  /* The state, then when it was set on its own line: "Connected as <email>" fills a narrow card. */
  [class$='-status'] {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    gap: 0.25rem;
    margin-bottom: 0.75rem;
  }

  [class$='-status__at'] {
    color: var(--el-text-color-secondary);
    font-size: 0.8rem;
  }

  [class$='-note'] {
    margin: 0.5rem 0 0;
    color: var(--el-text-color-secondary);
    font-size: 0.8rem;
  }

  [class$='-actions'] {
    display: flex;
    gap: 0.5rem;
    margin-top: 1rem;
  }
</style>
