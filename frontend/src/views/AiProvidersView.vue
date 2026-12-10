<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import AppIcon from '@/components/AppIcon.vue'
  import WorkTable from '@/components/WorkTable.vue'
  import { computed, onMounted, reactive, ref } from 'vue'
  import { ElMessage, ElMessageBox } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import PageHeader from '@/components/PageHeader.vue'
  import { ApiError } from '@/api'
  import type {
    AiProviderInput,
    AiProviderView,
    AuthKind,
    GatewayModelPrice,
    ProviderLocation,
    ProviderType,
  } from '@/ai/types'
  import GatewayStateStrip from '@/ai/GatewayStateStrip.vue'
  import RoutesTab from '@/ai/RoutesTab.vue'
  import UsageTab from '@/ai/UsageTab.vue'
  import { useAiProvidersStore } from '@/stores/aiProviders'

  const { t } = useI18n()
  const store = useAiProvidersStore()

  type Tab = 'providers' | 'routes' | 'usage'
  const tab = ref<Tab>('providers')
  const tabs = computed(() => [
    { id: 'providers', label: t('aiProviders.tabProviders') },
    { id: 'routes', label: t('aiProviders.tabRoutes') },
    { id: 'usage', label: t('aiProviders.tabUsage') },
  ])

  // ---- Static option lists (mirror the backend enums) -------------------------------------------
  const providerTypeOptions: { label: string; value: ProviderType }[] = [
    { label: t('aiProviders.typeClaude'), value: 'claude' },
    { label: t('aiProviders.typeOpenai'), value: 'openai' },
    { label: t('aiProviders.typeOpenaiCompatible'), value: 'openai-compatible' },
    { label: t('aiProviders.typeLocal'), value: 'local' },
  ]
  const typeLabel = (v: ProviderType) => providerTypeOptions.find((o) => o.value === v)?.label ?? v
  const locationOptions: { label: string; value: ProviderLocation }[] = [
    { label: t('aiProviders.locationCloud'), value: 'cloud' },
    { label: t('aiProviders.locationLocal'), value: 'local' },
  ]
  const authKindOptions: { label: string; value: AuthKind }[] = [
    { label: t('aiProviders.authBearer'), value: 'bearer' },
    { label: t('aiProviders.authToken'), value: 'token' },
    { label: t('aiProviders.authBasic'), value: 'basic' },
  ]

  // ---- List columns -----------------------------------------------------------------------------
  const columns = [
    { prop: 'displayName', label: t('aiProviders.colDisplayName'), template: 'displayName' },
    { prop: 'providerType', label: t('aiProviders.colType'), template: 'providerType', width: 170 },
    { prop: 'location', label: t('aiProviders.colLocation'), template: 'location', width: 110 },
    { prop: 'status', label: t('aiProviders.colStatus'), template: 'status', width: 170 },
    { prop: 'billing', label: t('aiProviders.gw.colBilling'), template: 'billing', width: 100 },
    { prop: 'defaultModelId', label: t('aiProviders.colDefaultModel') },
    {
      prop: 'credentialSet',
      label: t('aiProviders.colCredential'),
      template: 'credential',
      width: 120,
    },
    { prop: 'health', label: t('aiProviders.colHealth'), template: 'health', width: 170 },
    { prop: 'actions', label: '', template: 'actions', width: 90 },
  ]

  // ---- Per-row connectivity test ---------------------------------------------------------------
  const testingId = ref('')
  async function test(row: AiProviderView) {
    if (testingId.value) return
    testingId.value = row.id
    try {
      const result = await store.test(row.id)
      if (result.ok) {
        ElMessage.success(t('aiProviders.toastTestOk', { ms: result.latencyMs }))
      } else {
        ElMessage.error(t('aiProviders.toastTestFail', { error: result.error ?? '' }))
      }
    } catch (err) {
      ElMessage.error(t('aiProviders.toastTestFail', { error: reasonOf(err) }))
    } finally {
      testingId.value = ''
    }
  }

  // ---- Blocked providers: re-check and clear the block ------------------------------------------
  const reasonOf = (err: unknown) => (err instanceof ApiError ? err.messages.join('; ') : '')

  async function recheck(row: AiProviderView) {
    await test(row)
    // The test already toasted its result; a failed refresh only leaves the row as it was.
    await Promise.all([store.refreshOne(row.id).catch(() => undefined), store.loadState()])
  }

  async function clearBlock(row: AiProviderView) {
    try {
      await ElMessageBox.confirm(
        t('aiProviders.gw.clearBlockConfirm', { name: row.displayName }),
        t('aiProviders.gw.clearBlockTitle'),
      )
    } catch {
      return // cancelled
    }
    try {
      await store.clearBlock(row.id)
      await store.refreshOne(row.id)
      ElMessage.success(t('aiProviders.gw.blockCleared'))
    } catch (err) {
      ElMessage.error(t('aiProviders.gw.blockClearFailed', { reason: reasonOf(err) }))
    }
  }

  // ---- Lifecycle: disable / enable / delete -----------------------------------------------------
  async function disable(row: AiProviderView) {
    try {
      await ElMessageBox.confirm(
        t('aiProviders.disableConfirm', { name: row.displayName }),
        t('aiProviders.disableConfirmTitle'),
      )
    } catch {
      return // cancelled
    }
    try {
      await store.disable(row.id)
      ElMessage.success(t('aiProviders.toastDisabled'))
    } catch {
      ElMessage.error(t('aiProviders.toastLifecycleFailed'))
    }
  }

  async function enable(row: AiProviderView) {
    try {
      await store.enable(row.id)
      ElMessage.success(t('aiProviders.toastEnabled'))
    } catch {
      ElMessage.error(t('aiProviders.toastLifecycleFailed'))
    }
  }

  async function remove(row: AiProviderView) {
    try {
      await ElMessageBox.confirm(
        t('aiProviders.deleteConfirm', { name: row.displayName }),
        t('aiProviders.deleteConfirmTitle'),
      )
    } catch {
      return // cancelled
    }
    try {
      await store.remove(row.id)
      ElMessage.success(t('aiProviders.toastDeleted'))
    } catch (err) {
      // A built-in delete is rejected with 409 by the API even though we hide the action — surface it.
      if (err instanceof ApiError && err.isConflict) {
        ElMessage.error(t('aiProviders.toastDeleteBuiltin'))
      } else {
        ElMessage.error(t('aiProviders.toastDeleteFailed'))
      }
    }
  }

  // ---- Create / edit dialog ---------------------------------------------------------------------
  const dialogOpen = ref(false)
  const isCreate = ref(true)
  // The form is a write-input; credential is captured here only on create (never prefilled on edit).
  const form = reactive<AiProviderInput>(emptyForm())
  const tagsText = ref('')

  // The gateway fields of the dialog. `proxyUrl` is compared with `proxyShown` on save: the view
  // carries the stored proxy redacted, so it is sent only when the user changed the text.
  interface PriceInput {
    inPerM?: number
    outPerM?: number
    cachedPerM?: number
  }
  const emptyGateway = () => ({
    billing: '' as '' | 'paid' | 'free',
    toolsSupported: true,
    budgetUsd: undefined as number | undefined,
    budgetTokens: undefined as number | undefined,
    budgetSince: '',
    warnPct: undefined as number | undefined,
    proxyUrl: '',
    prices: {} as Record<string, PriceInput>,
  })
  const gw = reactive(emptyGateway())
  const proxyShown = ref('')
  const pricesLoaded = ref(false)
  const billingOptions = [
    { label: t('aiProviders.gw.billingPaid'), value: 'paid' },
    { label: t('aiProviders.gw.billingFree'), value: 'free' },
  ]
  // The price inputs of one model row, created on first use.
  const priceOf = (modelId: string) => (gw.prices[modelId] ??= {})
  const num = (v: number | null | undefined) =>
    typeof v === 'number' && !Number.isNaN(v) ? v : null

  // The technical id is derived from the display name on create and shown read-only. A numeric
  // suffix keeps it unique, because the store treats an existing id as an update.
  function slugify(name: string): string {
    return name
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean)
      .join('-')
  }
  const derivedId = computed(() => {
    const base = slugify(form.displayName)
    if (!base) return ''
    let id = base
    let n = 2
    while (store.list.some((p) => p.id === id)) {
      id = `${base}-${n}`
      n++
    }
    return id
  })
  const requiredRule = (key: string) => [
    { required: true, message: t(key), trigger: ['blur', 'change'] },
  ]

  function emptyForm(): AiProviderInput {
    return {
      id: '',
      displayName: '',
      providerType: 'openai-compatible',
      baseUrl: '',
      location: 'cloud',
      status: 'enabled',
      authKind: 'bearer',
      defaultModelId: '',
      models: [],
      tags: [],
      credential: '',
    }
  }

  // baseUrl only applies to self-hosted / compatible endpoints (claude & openai use fixed bases).
  const showBaseUrl = computed(
    () => form.providerType === 'openai-compatible' || form.providerType === 'local',
  )

  // The single default-model picker offers only enabled models that have an id.
  const enabledModelOptions = computed(() =>
    form.models
      .filter((m) => m.enabled && m.modelId.trim())
      .map((m) => ({ label: m.displayName || m.modelId, value: m.modelId })),
  )

  function openCreate() {
    isCreate.value = true
    Object.assign(form, emptyForm())
    tagsText.value = ''
    Object.assign(gw, emptyGateway())
    proxyShown.value = ''
    pricesLoaded.value = true
    dialogOpen.value = true
  }

  function openEdit(row: AiProviderView) {
    isCreate.value = false
    Object.assign(form, {
      id: row.id,
      displayName: row.displayName,
      providerType: row.providerType,
      baseUrl: row.baseUrl ?? '',
      location: row.location,
      status: row.status,
      authKind: row.authKind,
      defaultModelId: row.defaultModelId ?? '',
      // Deep-clone the models so edits don't mutate the list row before save.
      models: row.models.map((m) => ({ ...m, tags: m.tags ? [...m.tags] : undefined })),
      tags: [...row.tags],
      credential: '', // never prefill the secret on edit
    })
    tagsText.value = row.tags.join(', ')
    Object.assign(gw, {
      billing: row.billing ?? '',
      toolsSupported: row.toolsSupported ?? true,
      budgetUsd: row.budgetUsd,
      budgetTokens: row.budgetTokens,
      budgetSince: row.budgetSince?.slice(0, 10) ?? '',
      warnPct: row.warnPct,
      proxyUrl: row.proxyUrl ?? '',
      prices: {},
    })
    proxyShown.value = row.proxyUrl ?? ''
    pricesLoaded.value = false
    dialogOpen.value = true
    const id = row.id
    store
      .loadPrices(id)
      .then((stored: GatewayModelPrice[]) => {
        if (form.id !== id) return
        for (const p of stored) {
          gw.prices[p.modelId] = { inPerM: p.inPerM, outPerM: p.outPerM, cachedPerM: p.cachedPerM }
        }
        pricesLoaded.value = true
      })
      .catch(() => {
        // The prices stay empty and unchecked; the rest of the dialog works without them.
      })
  }

  function addModel() {
    form.models.push({ modelId: '', displayName: '', enabled: true })
  }

  function removeModel(index: number) {
    const removed = form.models[index]
    form.models.splice(index, 1)
    if (removed && form.defaultModelId === removed.modelId) {
      form.defaultModelId = ''
    }
  }

  function buildPayload(): AiProviderInput {
    return {
      id: isCreate.value ? derivedId.value : form.id,
      displayName: form.displayName.trim(),
      providerType: form.providerType,
      baseUrl: showBaseUrl.value ? form.baseUrl?.trim() || undefined : undefined,
      location: form.location,
      status: form.status,
      authKind: form.authKind,
      defaultModelId: form.defaultModelId || undefined,
      // Spread, not rebuild: `AiProviderInput.models` is the FULL write payload, so a model
      // reconstructed from the three fields this dialog edits erases `contextWindow`,
      // `maxOutputTokens` and the per-model `tags` server-side. `openEdit` deep-clones those
      // precisely to carry them through an edit; a rename must not be what resets them.
      models: form.models
        .filter((m) => m.modelId.trim())
        .map((m) => ({
          ...m,
          modelId: m.modelId.trim(),
          displayName: m.displayName.trim() || m.modelId.trim(),
        })),
      tags: tagsText.value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean),
      // Credential is sent only on create (and only if entered); on edit it is rotated separately.
      credential: isCreate.value && form.credential ? form.credential : undefined,
      billing: gw.billing || undefined,
      toolsSupported: gw.toolsSupported,
      // On update `null` clears a field; on create an empty one is simply left out.
      budgetUsd: isCreate.value ? (num(gw.budgetUsd) ?? undefined) : num(gw.budgetUsd),
      budgetTokens: isCreate.value ? (num(gw.budgetTokens) ?? undefined) : num(gw.budgetTokens),
      budgetSince: gw.budgetSince || (isCreate.value ? undefined : null),
      warnPct: isCreate.value ? (num(gw.warnPct) ?? undefined) : num(gw.warnPct),
    }
  }

  // The prices entered for the payload's models, or null (after saying why) when one is half filled.
  function collectPrices(payload: AiProviderInput): GatewayModelPrice[] | null {
    const priced: GatewayModelPrice[] = []
    for (const m of payload.models) {
      const p = gw.prices[m.modelId]
      const [inPerM, outPerM, cachedPerM] = [num(p?.inPerM), num(p?.outPerM), num(p?.cachedPerM)]
      if (inPerM === null && outPerM === null) continue
      if (inPerM === null || outPerM === null) {
        ElMessage.error(t('aiProviders.errRequired'))
        return null
      }
      priced.push({
        modelId: m.modelId,
        inPerM,
        outPerM,
        ...(cachedPerM === null ? {} : { cachedPerM }),
      })
    }
    return priced
  }

  // Saves the provider; false (after saying why) keeps the dialog open.
  async function persistProvider(payload: AiProviderInput) {
    try {
      await store.save(payload)
      ElMessage.success(t('aiProviders.toastSaved'))
    } catch (err) {
      const reason = reasonOf(err)
      // A proxy URL the backend refuses (a credential in it) is named, not hidden behind "failed".
      if (payload.proxyUrl && /proxyUrl/.test(reason)) {
        ElMessage.error(t('aiProviders.gw.proxyRefused', { reason }))
      } else {
        ElMessage.error(t('aiProviders.toastSaveFailed'))
      }
      return false
    }
    return true
  }

  async function persistPrices(id: string, priced: GatewayModelPrice[]) {
    try {
      await store.savePrices(id, priced)
    } catch (err) {
      ElMessage.error(t('aiProviders.gw.pricesFailed', { reason: reasonOf(err) }))
      return false
    }
    return true
  }

  async function save() {
    if (!form.displayName.trim() || (isCreate.value && !derivedId.value)) {
      ElMessage.error(t('aiProviders.errNameRequired'))
      return false
    }
    const payload = buildPayload()
    const proxy = gw.proxyUrl.trim()
    if (proxy !== proxyShown.value) payload.proxyUrl = proxy || (isCreate.value ? undefined : null)
    const priced = collectPrices(payload)
    if (!priced) return false
    if (!(await confirmUnpriced(payload, priced))) return false
    if (!(await persistProvider(payload))) return false // keep the dialog open
    if (priced.length && !(await persistPrices(payload.id, priced))) return false
  }

  // A money budget cannot count a routed paid model without a price: list them and ask.
  async function confirmUnpriced(payload: AiProviderInput, priced: GatewayModelPrice[]) {
    if (!num(payload.budgetUsd) || !pricesLoaded.value) return true
    const paid = (payload.billing ?? (payload.location === 'cloud' ? 'paid' : 'free')) === 'paid'
    if (!paid) return true
    await store.loadRoutes()
    const have = new Set(priced.map((p) => p.modelId))
    const missing = [
      ...new Set(
        store.routes
          .filter((r) => r.route?.providerId === payload.id && !have.has(r.route.modelId))
          .map((r) => r.route!.modelId),
      ),
    ]
    if (!missing.length) return true
    try {
      await ElMessageBox.confirm(
        t('aiProviders.gw.unpricedConfirm', { models: missing.join(', ') }),
        t('aiProviders.gw.unpricedTitle'),
      )
      return true
    } catch {
      return false // cancelled
    }
  }

  // ---- Set-credential dialog (separate password input that posts and clears) --------------------
  const credentialDialogOpen = ref(false)
  const credentialTarget = ref<AiProviderView | null>(null)
  const credentialForm = reactive<{ credential: string }>({ credential: '' })

  function openSetCredential(row: AiProviderView) {
    credentialTarget.value = row
    credentialForm.credential = ''
    credentialDialogOpen.value = true
  }

  async function saveCredential() {
    const target = credentialTarget.value
    if (!target || !credentialForm.credential) return false
    try {
      await store.setCredential(target.id, credentialForm.credential)
      credentialForm.credential = '' // clear on success — never retain the secret
      ElMessage.success(t('aiProviders.toastCredentialSet'))
    } catch {
      ElMessage.error(t('aiProviders.toastCredentialFailed'))
      return false
    }
  }

  // ---- Presentation helpers ---------------------------------------------------------------------
  function locationTagType(location: ProviderLocation): 'success' | 'info' {
    return location === 'local' ? 'success' : 'info'
  }

  function healthLabel(row: AiProviderView): string {
    if (!row.lastTestStatus) return t('aiProviders.healthUntested')
    return row.lastTestStatus === 'ok'
      ? t('aiProviders.healthOk', { ms: row.lastLatencyMs ?? 0 })
      : t('aiProviders.healthFail')
  }

  // Single dispatch for the per-row action dropdown. UiDropdown emits the command as
  // `string | number | object`; ours are always strings.
  function onRowCommand(command: string | number | object, row: AiProviderView) {
    switch (command) {
      case 'test':
        void test(row)
        break
      case 'edit':
        openEdit(row)
        break
      case 'credential':
        openSetCredential(row)
        break
      case 'disable':
        void disable(row)
        break
      case 'enable':
        void enable(row)
        break
      case 'delete':
        void remove(row)
        break
      case 'recheck':
        void recheck(row)
        break
      case 'clear-block':
        void clearBlock(row)
        break
    }
  }

  onMounted(() => store.load())

  // Test seam, the same posture as UsersView / FormDefinitionsView: a test that drives the dialog
  // only through its stub would be asserting about the stub.
  defineExpose({ form, gw, openEdit, save })
</script>

<template>
  <AppPage>
    <template #header>
      <PageHeader
        :title="$t('aiProviders.title')"
        :subtitle="$t('aiProviders.subtitle')"
      />
    </template>

    <GatewayStateStrip class="page-section" />

    <!-- Element Plus ignores the old UiTabs :tabs prop; real el-tab-pane children are
         required for the tab strip to render. Keep :tabs for the component test stub. -->
    <el-tabs
      v-model="tab"
      :tabs="tabs"
      tab-type="section"
      :show-content="false"
      class="page-section"
      data-test="ai-providers-tabs"
    >
      <el-tab-pane
        v-for="item in tabs"
        :key="item.id"
        :name="item.id"
        :label="item.label"
      />
    </el-tabs>

    <!-- WorkTable does not render UiList's #toolbar-right slot, so the primary action is
         drawn here until that shared wrapper supports a toolbar. -->
    <div
      v-if="tab === 'providers' && !store.error"
      class="providers-toolbar"
    >
      <el-button
        type="primary"
        @click="openCreate"
      >
        <AppIcon name="plus" />
        {{ $t('aiProviders.addProvider') }}
      </el-button>
    </div>

    <RoutesTab v-if="tab === 'routes'" />

    <UsageTab v-else-if="tab === 'usage'" />

    <LoadErrorAlert
      v-else-if="store.error"
      :title="$t('common.loadFailed')"
      :detail="store.error"
      @retry="store.load()"
    />

    <WorkTable
      v-else
      :columns="columns"
      :data="store.list"
      :loading="store.loading"
      row-key="id"
      :show-search="false"
      :show-pagination="false"
      :show-filter-select="false"
    >
      <template #toolbar-right>
        <el-button
          type="primary"
          @click="openCreate"
        >
          <AppIcon name="plus" />
          {{ $t('aiProviders.addProvider') }}
        </el-button>
      </template>

      <template #empty>
        {{ $t('aiProviders.empty') }}
      </template>

      <template #displayName="{ row }">
        <span class="name-cell">
          <span>{{ row.displayName }}</span>
          <el-tag
            v-if="row.builtin"
            type="info"
            size="small"
            effect="plain"
          >
            {{ $t('aiProviders.builtinTag') }}
          </el-tag>
        </span>
        <div class="name-cell__id">{{ row.id }}</div>
      </template>

      <template #providerType="{ row }">
        {{ typeLabel(row.providerType) }}
      </template>

      <template #location="{ row }">
        <el-tag :type="locationTagType(row.location)">
          {{
            row.location === 'local'
              ? $t('aiProviders.locationLocal')
              : $t('aiProviders.locationCloud')
          }}
        </el-tag>
      </template>

      <template #status="{ row }">
        <el-tag :type="row.status === 'enabled' ? 'success' : 'info'">
          {{
            row.status === 'enabled'
              ? $t('aiProviders.statusEnabled')
              : $t('aiProviders.statusDisabled')
          }}
        </el-tag>
        <el-tooltip
          v-if="row.blockedReason"
          :content="$t('aiProviders.gw.blockedTip', { reason: row.blockedReason })"
        >
          <el-tag
            type="danger"
            data-test="blocked-badge"
          >
            {{ $t('aiProviders.gw.blockedTag') }}
          </el-tag>
        </el-tooltip>
      </template>

      <template #billing="{ row }">
        {{
          row.billing === 'free'
            ? $t('aiProviders.gw.billingFree')
            : row.billing === 'paid'
              ? $t('aiProviders.gw.billingPaid')
              : '–'
        }}
      </template>

      <template #credential="{ row }">
        <el-tag :type="row.credentialSet ? 'success' : 'warning'">
          {{
            row.credentialSet ? $t('aiProviders.credentialSet') : $t('aiProviders.credentialNotSet')
          }}
        </el-tag>
      </template>

      <template #health="{ row }">
        <el-tag
          v-if="testingId === row.id"
          type="info"
        >
          {{ $t('aiProviders.healthTesting') }}
        </el-tag>
        <el-tooltip
          v-else-if="row.lastTestStatus === 'fail' && row.lastError"
          :content="row.lastError"
        >
          <el-tag type="danger">{{ healthLabel(row) }}</el-tag>
        </el-tooltip>
        <el-tag
          v-else
          :type="!row.lastTestStatus ? 'info' : row.lastTestStatus === 'ok' ? 'success' : 'danger'"
        >
          {{ healthLabel(row) }}
        </el-tag>
      </template>

      <template #actions="{ row }">
        <el-dropdown @command="(cmd) => onRowCommand(cmd, row)">
          <el-button
            icon="ellipsis-v"
            :aria-label="$t('aiProviders.rowActions', { name: row.displayName })"
          />
          <template #dropdown>
            <el-dropdown-item
              command="test"
              :disabled="!!testingId"
              icon="plug"
            >
              {{ $t('aiProviders.actionTest') }}
            </el-dropdown-item>
            <el-dropdown-item
              v-if="row.blockedReason"
              command="recheck"
              icon="sync"
            >
              {{ $t('aiProviders.gw.recheck') }}
            </el-dropdown-item>
            <el-dropdown-item
              v-if="row.blockedReason"
              command="clear-block"
              icon="unlock"
            >
              {{ $t('aiProviders.gw.clearBlock') }}
            </el-dropdown-item>
            <el-dropdown-item
              command="edit"
              icon="pen"
            >
              {{ $t('aiProviders.actionEdit') }}
            </el-dropdown-item>
            <el-dropdown-item
              command="credential"
              icon="key"
            >
              {{ $t('aiProviders.actionSetCredential') }}
            </el-dropdown-item>
            <el-dropdown-item
              v-if="!row.builtin && row.status === 'enabled'"
              command="disable"
              icon="ban"
              divided
            >
              {{ $t('aiProviders.actionDisable') }}
            </el-dropdown-item>
            <el-dropdown-item
              v-if="!row.builtin && row.status === 'disabled'"
              command="enable"
              icon="check-circle"
              divided
            >
              {{ $t('aiProviders.actionEnable') }}
            </el-dropdown-item>
            <el-dropdown-item
              v-if="!row.builtin"
              command="delete"
              icon="trash"
            >
              {{ $t('aiProviders.actionDelete') }}
            </el-dropdown-item>
          </template>
        </el-dropdown>
      </template>
    </WorkTable>

    <!-- Create / edit dialog -->
    <el-dialog
      v-model="dialogOpen"
      v-model:form-value="form"
      width="640px"
      :title="
        isCreate
          ? $t('aiProviders.createTitle')
          : $t('aiProviders.editTitle', { name: form.displayName })
      "
      :on-submit="save"
    >
      <el-form-item
        prop="displayName"
        :label="$t('aiProviders.fieldDisplayName')"
        :rules="requiredRule('aiProviders.errNameRequired')"
        required
      >
        <el-input v-model="form.displayName" />
      </el-form-item>

      <el-form-item
        v-if="isCreate"
        :label="$t('aiProviders.fieldId')"
        :tooltip="$t('aiProviders.fieldIdHint')"
      >
        <el-input
          :model-value="derivedId"
          readonly
          :placeholder="$t('aiProviders.fieldIdPlaceholder')"
        />
      </el-form-item>

      <el-form-item
        prop="providerType"
        :label="$t('aiProviders.fieldProviderType')"
        :rules="requiredRule('aiProviders.errRequired')"
        required
      >
        <el-select
          v-model="form.providerType"
          :clearable="false"
          :filterable="false"
        >
          <el-option
            v-for="opt in providerTypeOptions"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
      </el-form-item>

      <el-form-item
        v-if="showBaseUrl"
        prop="baseUrl"
        :label="$t('aiProviders.fieldBaseUrl')"
      >
        <el-input
          v-model="form.baseUrl"
          :placeholder="$t('aiProviders.fieldBaseUrlPlaceholder')"
        />
      </el-form-item>

      <el-form-item
        prop="location"
        :label="$t('aiProviders.fieldLocation')"
        :rules="requiredRule('aiProviders.errRequired')"
        required
      >
        <el-select
          v-model="form.location"
          :clearable="false"
          :filterable="false"
        >
          <el-option
            v-for="opt in locationOptions"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
      </el-form-item>

      <el-form-item
        prop="authKind"
        :label="$t('aiProviders.fieldAuthKind')"
        :rules="requiredRule('aiProviders.errRequired')"
        required
      >
        <el-select
          v-model="form.authKind"
          :clearable="false"
          :filterable="false"
        >
          <el-option
            v-for="opt in authKindOptions"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
      </el-form-item>

      <el-form-item
        prop="tags"
        :label="$t('aiProviders.fieldTags')"
      >
        <el-input
          v-model="tagsText"
          :placeholder="$t('aiProviders.fieldTagsPlaceholder')"
        />
      </el-form-item>

      <!-- Models sub-editor -->
      <el-form-item :label="$t('aiProviders.modelsLabel')">
        <div class="models">
          <p
            v-if="!form.models.length"
            class="models__empty"
          >
            {{ $t('aiProviders.modelsEmpty') }}
          </p>
          <div
            v-for="(model, index) in form.models"
            :key="index"
            class="models__row"
          >
            <el-form-item
              :label="$t('aiProviders.modelId')"
              class="models__field"
            >
              <el-input v-model="model.modelId" />
            </el-form-item>
            <el-form-item
              :label="$t('aiProviders.modelDisplayName')"
              class="models__field"
            >
              <el-input v-model="model.displayName" />
            </el-form-item>
            <el-switch
              v-model="model.enabled"
              :right-label="$t('aiProviders.modelEnabled')"
            />
            <el-button
              color="danger"
              icon="trash"
              :aria-label="$t('aiProviders.modelRemove')"
              @click="removeModel(index)"
            />
          </div>
          <el-button @click="addModel">
            <AppIcon name="plus" />
            {{ $t('aiProviders.modelsAdd') }}
          </el-button>
        </div>
      </el-form-item>

      <el-form-item
        prop="defaultModelId"
        :label="$t('aiProviders.modelDefault')"
      >
        <el-select
          v-model="form.defaultModelId"
          clearable
        >
          <el-option
            v-for="opt in enabledModelOptions"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
      </el-form-item>

      <el-form-item :label="$t('aiProviders.gw.billing')">
        <el-select
          v-model="gw.billing"
          :clearable="true"
          :filterable="false"
          data-test="gw-billing"
        >
          <el-option
            v-for="opt in billingOptions"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
      </el-form-item>

      <el-form-item :label="$t('aiProviders.gw.toolsSupported')">
        <el-switch v-model="gw.toolsSupported" />
      </el-form-item>

      <el-form-item
        :label="$t('aiProviders.gw.budgetUsd')"
        :tooltip="$t('aiProviders.gw.budgetNote')"
      >
        <el-input-number
          v-model="gw.budgetUsd"
          data-test="gw-budget-usd"
        />
      </el-form-item>
      <el-form-item
        :label="$t('aiProviders.gw.budgetTokens')"
        :tooltip="$t('aiProviders.gw.budgetNote')"
      >
        <el-input-number v-model="gw.budgetTokens" />
      </el-form-item>
      <el-form-item :label="$t('aiProviders.gw.budgetSince')">
        <el-input
          v-model="gw.budgetSince"
          type="date"
        />
      </el-form-item>
      <el-form-item :label="$t('aiProviders.gw.warnPct')">
        <el-input-number v-model="gw.warnPct" />
      </el-form-item>
      <p class="models__empty">{{ $t('aiProviders.gw.budgetNote') }}</p>

      <el-form-item
        :label="$t('aiProviders.gw.proxyUrl')"
        :tooltip="$t('aiProviders.gw.proxyUrlHint')"
      >
        <el-input
          v-model="gw.proxyUrl"
          data-test="gw-proxy"
        />
      </el-form-item>

      <el-form-item
        v-if="form.models.some((m) => m.modelId.trim())"
        :label="$t('aiProviders.gw.prices')"
      >
        <div class="models">
          <div
            v-for="m in form.models.filter((x) => x.modelId.trim())"
            :key="m.modelId"
            class="prices__row"
            :data-test="`price-${m.modelId}`"
          >
            <span>{{ m.displayName || m.modelId }}</span>
            <el-input-number
              v-model="priceOf(m.modelId).inPerM"
              :placeholder="$t('aiProviders.gw.priceIn')"
            />
            <el-input-number
              v-model="priceOf(m.modelId).outPerM"
              :placeholder="$t('aiProviders.gw.priceOut')"
            />
            <el-input-number
              v-model="priceOf(m.modelId).cachedPerM"
              :placeholder="$t('aiProviders.gw.priceCached')"
            />
          </div>
        </div>
      </el-form-item>

      <!-- Credential is captured only on create; on edit it is rotated via the dedicated dialog. -->
      <el-form-item
        v-if="isCreate"
        prop="credential"
        :label="$t('aiProviders.fieldCredential')"
        :tooltip="$t('aiProviders.fieldCredentialHint')"
      >
        <el-input
          v-model="form.credential"
          type="password"
          autocomplete="new-password"
          show-password
          :placeholder="$t('aiProviders.fieldCredentialPlaceholder')"
        />
      </el-form-item>
    </el-dialog>

    <!-- Set / rotate credential dialog -->
    <el-dialog
      v-model="credentialDialogOpen"
      v-model:form-value="credentialForm"
      width="420px"
      :title="
        $t('aiProviders.credentialDialogTitle', { name: credentialTarget?.displayName ?? '' })
      "
      :on-submit="saveCredential"
    >
      <el-form-item
        prop="credential"
        :label="$t('aiProviders.credentialDialogField')"
        :tooltip="$t('aiProviders.credentialDialogHint')"
        :rules="requiredRule('aiProviders.errRequired')"
        required
      >
        <el-input
          v-model="credentialForm.credential"
          type="password"
          autocomplete="new-password"
          show-password
          :placeholder="$t('aiProviders.fieldCredentialPlaceholder')"
        />
      </el-form-item>
    </el-dialog>
  </AppPage>
</template>

<style scoped>
  .providers-toolbar {
    display: flex;
    justify-content: flex-end;
    margin-bottom: 0.75rem;
  }

  .name-cell {
    display: inline-flex;
    align-items: center;
    gap: 0.4rem;
    font-weight: 600;
  }

  .name-cell__id {
    font-size: 0.78rem;
    color: var(--el-text-color-secondary);
  }

  .models {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    width: 100%;
  }

  .models__empty {
    margin: 0;
    font-size: 0.82rem;
    color: var(--el-text-color-secondary);
  }

  .models__row {
    display: grid;
    grid-template-columns: 1fr 1fr auto auto;
    align-items: end;
    gap: 0.5rem;
  }

  .prices__row {
    display: grid;
    grid-template-columns: 1fr 1fr 1fr 1fr;
    align-items: center;
    gap: 0.5rem;
  }

  .models__field {
    margin-bottom: 0;
  }
</style>
