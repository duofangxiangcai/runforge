<script setup lang="ts">
  import WorkTable from '@/components/WorkTable.vue'
  import { computed, h, onMounted, ref, resolveComponent } from 'vue'
  import { ElMessage, ElMessageBox } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import { ApiError } from '@/api'
  import type { AiProviderView, GatewayModelPrice, GatewayRouteView, RefusalCode } from '@/ai/types'
  import { useAiProvidersStore } from '@/stores/aiProviders'

  const { t } = useI18n()
  const store = useAiProvidersStore()

  const columns = [
    { prop: 'labelKey', label: t('aiProviders.routes.colPurpose'), template: 'label', width: 280 },
    { prop: 'route', label: t('aiProviders.routes.colRoute'), template: 'route' },
    { prop: 'state', label: t('aiProviders.routes.colState'), template: 'state', width: 260 },
    { prop: 'actions', label: '', template: 'actions', width: 200 },
  ]

  // ---- Option list: "provider · model", only enabled models; the rest disabled with the reason ---
  const SEP = '|' // provider ids are slugs, so the first '|' splits the pair
  const valueOf = (providerId: string, modelId: string) => `${providerId}${SEP}${modelId}`
  const splitValue = (v: string): [string, string] => {
    const i = v.indexOf(SEP)
    return [v.slice(0, i), v.slice(i + 1)]
  }

  // Mirror of the gateway's resolve rules, for the reason shown on a disabled option. The server
  // still decides: a write it refuses surfaces its own code in the toast.
  // ponytail: a `cli-login` provider is never pre-disabled (the row view carries no `wires` list);
  // the server refuses a mismatch and the toast names it.
  function incompatibility(row: GatewayRouteView, p: AiProviderView): string | null {
    if (p.authMode !== 'cli-login') {
      if (!p.credentialSet && p.providerType !== 'local')
        return t('aiProviders.routes.noCredential')
      const wire = p.providerType === 'claude' ? 'anthropic' : 'openai'
      const allowed = row.wire === 'text' ? ['openai', 'anthropic'] : [row.wire]
      if (row.wire && !allowed.includes(wire)) return t('aiProviders.routes.otherWire')
    }
    if (row.tools && p.toolsSupported === false) return t('aiProviders.routes.needsTools')
    return null
  }

  // ---- Prices: a paid model with no price is refused under a money budget (price-missing) --------
  const prices = ref<Record<string, GatewayModelPrice[] | undefined>>({})
  const isPaid = (p: AiProviderView) => (p.billing ? p.billing === 'paid' : p.location === 'cloud')
  const globalMoneyBudget = computed(() =>
    (store.gatewayState?.budgets ?? []).some(
      (b) => b.scope === 'day' && !b.providerId && b.limitUsd != null,
    ),
  )
  const hasMoneyBudget = (p: AiProviderView) =>
    p.budgetUsd != null || p.dayBudgetUsd != null || globalMoneyBudget.value
  const needsPriceCheck = (p: AiProviderView) => p.status === 'enabled' && isPaid(p)
  function priceMissing(providerId: string, modelId: string): boolean {
    const p = store.list.find((x) => x.id === providerId)
    const known = prices.value[providerId]
    if (!p || !known || !isPaid(p) || !hasMoneyBudget(p)) return false
    return !known.some((m) => m.modelId === modelId)
  }

  function optionsFor(row: GatewayRouteView) {
    return store.list
      .filter((p) => p.status === 'enabled')
      .flatMap((p) =>
        p.models
          .filter((m) => m.enabled)
          .map((m) => {
            const why = incompatibility(row, p)
            const noPrice = !why && priceMissing(p.id, m.modelId)
            const name = `${p.displayName} · ${m.displayName || m.modelId}`
            let suffix = ''
            if (why) suffix = ` (${why})`
            else if (noPrice) suffix = ` (${t('aiProviders.routes.noPriceMark')})`
            return { label: name + suffix, value: valueOf(p.id, m.modelId), disabled: !!why }
          }),
      )
  }

  const nameOf = (providerId: string, modelId: string) => {
    const p = store.list.find((x) => x.id === providerId)
    const m = p?.models.find((x) => x.modelId === modelId)
    return `${p?.displayName ?? providerId} · ${m?.displayName || modelId}`
  }

  // ---- Row presentation --------------------------------------------------------------------------
  function label(row: GatewayRouteView): string {
    const text = t(`aiProviders.${row.labelKey}`)
    return text === `aiProviders.${row.labelKey}` ? row.id : text
  }
  const current = (row: GatewayRouteView) =>
    row.own ? valueOf(row.own.providerId, row.own.modelId) : ''
  const placeholder = (row: GatewayRouteView) =>
    row.route ? nameOf(row.route.providerId, row.route.modelId) : t('aiProviders.routes.notSet')

  function stateText(row: GatewayRouteView): string {
    if (row.readOnly) return t('aiProviders.routes.envRouted')
    if (row.state.startsWith('refused: ')) return row.state
    // A default or group row some of whose members are refused; `detail` names them.
    if (row.state === 'partial') return t('aiProviders.routes.partial')
    if (row.state === 'not configured') return t('aiProviders.routes.notConfigured')
    if (!row.own && row.inheritedFrom) {
      return row.inheritedFrom === '*'
        ? t('aiProviders.routes.inheritsDefault')
        : t('aiProviders.routes.inheritsGroup', { group: row.inheritedFrom.replace('group:', '') })
    }
    return t('aiProviders.routes.ok')
  }
  function stateTag(row: GatewayRouteView): 'success' | 'warning' | 'danger' | 'info' {
    if (row.readOnly) return 'info'
    if (row.state.startsWith('refused: ')) return 'danger'
    return row.state === 'not configured' || row.state === 'partial' ? 'warning' : 'success'
  }

  // ---- Writes. Every refusal shows its reason; nothing is swallowed. -----------------------------
  const busy = ref('')
  function reasonOf(err: unknown): string {
    if (err instanceof ApiError) return err.code ? `${err.code}: ${err.message}` : err.message
    return err instanceof Error ? err.message : String(err)
  }
  const fail = (err: unknown) =>
    ElMessage.error(t('aiProviders.routes.toastFailed', { reason: reasonOf(err) }))

  // Resolved here, in setup: ElButton is registered globally (app.use(ElementPlus)), and `h()` in a
  // toast callback has no component context to resolve it from.
  const UiButtonComponent = resolveComponent('ElButton')

  // A toast with an Undo button.
  function undoToast(text: string, undo: (() => Promise<void>) | null) {
    const toast = ElMessage.success({
      duration: 8000,
      showClose: true,
      message: h('span', [
        text,
        undo
          ? h(
              UiButtonComponent,
              {
                link: true,
                color: 'primary',
                onClick: () => {
                  toast.close()
                  void undo()
                },
              },
              () => t('aiProviders.routes.undo'),
            )
          : null,
      ]),
    })
  }

  async function change(row: GatewayRouteView, value: string) {
    if (!value || busy.value) return
    const [providerId, modelId] = splitValue(value)
    if (priceMissing(providerId, modelId)) {
      try {
        await ElMessageBox.confirm(
          t('aiProviders.routes.priceMissingConfirm', {
            model: nameOf(providerId, modelId),
            code: 'price-missing' satisfies RefusalCode,
          }),
          t('aiProviders.routes.priceMissingTitle'),
        )
      } catch {
        return // cancelled: nothing is saved
      }
    }
    busy.value = row.id
    const before = row.own
    try {
      if (row.kind === 'group') {
        const out = await store.setGroupRoute(row.group ?? '', providerId, modelId)
        const kept = out.kept.map((k) => `${k.purposeId}: ${k.reason}`).join('; ')
        undoToast(
          t('aiProviders.routes.toastSaved', { name: label(row) }) +
            (kept ? ` ${t('aiProviders.routes.keptMembers', { kept })} ` : ' '),
          before ? () => restoreGroup(row, before.providerId, before.modelId) : null,
        )
      } else {
        await store.setRoute(row.id, providerId, modelId)
        undoToast(t('aiProviders.routes.toastSaved', { name: label(row) }) + ' ', () =>
          before ? undoRow(row) : clearRow(row),
        )
      }
    } catch (err) {
      fail(err)
    } finally {
      busy.value = ''
    }
  }

  async function undoRow(row: GatewayRouteView) {
    try {
      await store.undoRoute(row.id)
      ElMessage.success(t('aiProviders.routes.toastUndone', { name: label(row) }))
    } catch (err) {
      fail(err)
    }
  }

  // The API has no undo for a group row: the group is switched back by writing its previous route.
  async function restoreGroup(row: GatewayRouteView, providerId: string, modelId: string) {
    try {
      await store.setGroupRoute(row.group ?? '', providerId, modelId)
      ElMessage.success(t('aiProviders.routes.toastUndone', { name: label(row) }))
    } catch (err) {
      fail(err)
    }
  }

  async function clearRow(row: GatewayRouteView) {
    try {
      await store.clearRoute(row.id)
      ElMessage.success(t('aiProviders.routes.toastCleared', { name: label(row) }))
    } catch (err) {
      fail(err)
    }
  }

  const canBack = (row: GatewayRouteView) => !row.readOnly && !!row.own?.prevProviderId
  function back(row: GatewayRouteView) {
    const o = row.own
    if (!o?.prevProviderId || !o.prevModelId) return
    return row.kind === 'group' ? restoreGroup(row, o.prevProviderId, o.prevModelId) : undoRow(row)
  }
  // Group rows have no clear endpoint; the default `*` and purpose rows do.
  const canClear = (row: GatewayRouteView) => !row.readOnly && !!row.own && row.kind !== 'group'

  async function loadPrices() {
    // A failed price read only loses the "no price" mark; the server refuses an unpriced call anyway.
    await Promise.all(
      store.list.filter(needsPriceCheck).map(async (p) => {
        try {
          prices.value[p.id] = await store.loadPrices(p.id)
        } catch {
          prices.value[p.id] = undefined
        }
      }),
    )
  }

  async function retry() {
    await store.load() // clears the shared error
    await store.loadRoutes()
  }

  onMounted(async () => {
    await Promise.all([
      store.loadRoutes(),
      store.loadState(),
      store.list.length ? Promise.resolve() : store.load(),
    ])
    await loadPrices()
  })
</script>

<template>
  <div>
    <LoadErrorAlert
      v-if="store.error"
      :title="$t('common.loadFailed')"
      :detail="store.error"
      @retry="retry"
    />
    <WorkTable
      v-else
      :columns="columns"
      :data="store.routes"
      row-key="id"
      :show-search="false"
      :show-pagination="false"
      :show-filter-select="false"
    >
      <template #empty>
        {{ $t('aiProviders.routes.empty') }}
      </template>

      <template #label="{ row }">
        <div class="route-label">{{ label(row) }}</div>
        <div class="route-label__id">{{ row.id }}</div>
      </template>

      <template #route="{ row }">
        <span v-if="row.readOnly">
          {{ row.envRoute ?? $t('aiProviders.routes.envRouteUnknown') }}
        </span>
        <el-select
          v-else
          :model-value="current(row)"
          :placeholder="placeholder(row)"
          :disabled="!!busy"
          :clearable="false"
          @update:model-value="(v) => change(row, String(v ?? ''))"
        >
          <el-option
            v-for="opt in optionsFor(row)"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
            :disabled="opt.disabled"
          />
        </el-select>
      </template>

      <template #state="{ row }">
        <el-tag :type="stateTag(row)">{{ stateText(row) }}</el-tag>
        <div
          v-if="row.detail"
          class="route-label__id route-state__detail"
        >
          {{ row.detail }}
        </div>
      </template>

      <template #actions="{ row }">
        <el-button
          v-if="canBack(row)"
          link
          type="primary"
          :disabled="!!busy"
          @click="back(row)"
        >
          {{
            $t('aiProviders.routes.back', {
              name: nameOf(row.own?.prevProviderId ?? '', row.own?.prevModelId ?? ''),
            })
          }}
        </el-button>
        <el-button
          v-if="canClear(row)"
          link
          :disabled="!!busy"
          @click="clearRow(row)"
        >
          {{ $t('aiProviders.routes.clear') }}
        </el-button>
      </template>
    </WorkTable>
  </div>
</template>

<style scoped>
  .route-label {
    font-weight: 600;
  }

  .route-label__id {
    font-size: 0.78rem;
    color: var(--el-text-color-secondary);
  }

  /* UiList cells do not wrap; a refusal detail is a sentence and must not be cut off. A group
     row's detail has one line per member reason. */
  .route-state__detail {
    white-space: pre-line;
  }
</style>
