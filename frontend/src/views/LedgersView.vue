<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import { computed, onMounted, ref, watch } from 'vue'
  import { useRoute, useRouter } from 'vue-router'
  import { useI18n } from '@/i18n/composable'
  import PageHeader from '@/components/PageHeader.vue'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import LedgerTable from '@/workflow/components/LedgerTable.vue'
  import { fetchLedgerEntries, type LedgerEntryRow } from '@/workflow/genericViewsApi'

  // Every Ledger on one page (quarantine, flake, false-positive, release, docs, accepted-specs, ...),
  // replacing the station 3 quarantine/repair cards and the release ladder view. `?name=` and
  // `?state=` filter; a person clears, reopens or promotes an entry from the table.
  const STATES = ['open', 'cleared', 'promoted'] as const

  const route = useRoute()
  const router = useRouter()
  const { t } = useI18n()
  const entries = ref<LedgerEntryRow[]>([])
  const names = ref<string[]>([])
  const error = ref('')
  const loading = ref(false)

  const q = (k: string) => (typeof route.query[k] === 'string' ? (route.query[k] as string) : '')
  const name = computed(() => q('name'))
  const state = computed(() => q('state'))
  const nameOptions = computed(() => names.value.map((n) => ({ value: n, label: n })))
  const stateOptions = STATES.map((s) => ({
    value: s,
    label: t(`genericViews.ledger.stateNames.${s}`),
  }))

  function setQuery(patch: Record<string, string>) {
    const next: Record<string, string> = {}
    for (const [k, v] of Object.entries({ ...route.query, ...patch }))
      if (typeof v === 'string' && v !== '') next[k] = v
    void router.replace({ query: next })
  }

  async function load() {
    loading.value = true
    error.value = ''
    try {
      entries.value = await fetchLedgerEntries({
        ...(name.value ? { name: name.value } : {}),
        ...(state.value ? { state: state.value } : {}),
      })
      const seen = new Set([...names.value, ...entries.value.map((e) => e.ledger)])
      names.value = [...seen].sort()
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
    } finally {
      loading.value = false
    }
  }

  watch(() => [name.value, state.value], load)
  onMounted(load)
</script>

<template>
  <AppPage>
    <template #header>
      <PageHeader
        :title="t('genericViews.ledger.title')"
        :subtitle="t('genericViews.ledger.description')"
      >
        <template #actions>
          <el-button
            icon="sync-alt"
            :loading="loading"
            :aria-label="t('runViews.common.refresh')"
            :title="t('runViews.common.refresh')"
            data-test="refresh"
            @click="load"
          />
        </template>
      </PageHeader>
    </template>

    <LoadErrorAlert
      v-if="error"
      :title="t('runViews.common.loadFailed')"
      :detail="error"
      @retry="load"
    />

    <el-card>
      <div class="ledgers__filters">
        <el-select
          :model-value="name"
          :placeholder="t('genericViews.ledger.anyLedger')"
          data-test="filter-ledger"
          @update:model-value="setQuery({ name: String($event ?? '') })"
        >
          <el-option
            v-for="opt in nameOptions"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
        <el-select
          :model-value="state"
          :filterable="false"
          :placeholder="t('runViews.common.anyState')"
          data-test="filter-state"
          @update:model-value="setQuery({ state: String($event ?? '') })"
        >
          <el-option
            v-for="opt in stateOptions"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
      </div>
      <LedgerTable
        :entries="entries"
        editable
        @acted="load"
      />
    </el-card>
  </AppPage>
</template>

<style scoped>
  .ledgers__filters {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-bottom: var(--spacing-sm);
  }
</style>
