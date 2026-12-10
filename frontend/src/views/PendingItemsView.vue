<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import WorkTable from '@/components/WorkTable.vue'
  import { computed, onMounted, ref, watch } from 'vue'
  import { useRoute, useRouter } from 'vue-router'
  import { useI18n } from '@/i18n/composable'
  import PageHeader from '@/components/PageHeader.vue'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import DocsDraftPreview from '@/workflow/components/DocsDraftPreview.vue'
  import PendingItemPanel from '@/workflow/components/PendingItemPanel.vue'
  import type { PendingItemRow } from '@/workflow/contract'
  import { fetchPendingItems } from '@/workflow/runViewsApi'

  // PendingItems of every station on one page (GET /api/pending-items), no page per station. The
  // filters and the opened item live in the URL (`?station=`, `?state=`, `?item=`). The docs
  // station's items also show the draft they hold.
  const DOCS_STATION = 'docs'
  const STATES = ['open', 'acting', 'settled', 'disposed'] as const

  const route = useRoute()
  const router = useRouter()
  const { t } = useI18n()
  const { dateTime } = useTimeFormat()

  const items = ref<PendingItemRow[]>([])
  const error = ref('')
  const loading = ref(false)
  const q = (k: string) => (typeof route.query[k] === 'string' ? (route.query[k] as string) : '')
  const station = computed(() => q('station'))
  const state = computed(() => q('state') || 'open')
  const selected = computed(() => items.value.find((i) => i.id === q('item')) ?? null)

  const stationOptions = computed(() => {
    const names = new Set(items.value.map((i) => i.station))
    if (station.value) names.add(station.value)
    return [...names].sort().map((s) => ({ value: s, label: s }))
  })
  const stateOptions = STATES.map((s) => ({
    value: s,
    label: t(`genericViews.pending.stateNames.${s}`),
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
      items.value = await fetchPendingItems({
        ...(station.value ? { station: station.value } : {}),
        state: state.value,
      })
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e)
    } finally {
      loading.value = false
    }
  }

  const columns = computed(() => [
    { prop: 'station', label: t('runViews.col.station'), width: 130 },
    { prop: 'ticketRef', label: t('runViews.col.ticket'), minWidth: 120 },
    { prop: 'fromKind', label: t('runViews.col.kind'), width: 120 },
    { prop: 'state', label: t('runViews.col.state'), width: 100 },
    { prop: 'createdAt', label: t('runViews.col.created'), slot: 'created', width: 170 },
    { prop: 'id', label: '', slot: 'open', width: 100 },
  ])

  watch(() => [station.value, state.value], load)
  onMounted(load)
</script>

<template>
  <AppPage>
    <template #header>
      <PageHeader
        :title="t('genericViews.pending.title')"
        :subtitle="t('genericViews.pending.description')"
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

    <div class="pending-page">
      <el-card>
        <div class="pending-page__filters">
          <el-select
            :model-value="station"
            :placeholder="t('genericViews.pending.anyStation')"
            data-test="filter-station"
            @update:model-value="setQuery({ station: String($event ?? ''), item: '' })"
          >
            <el-option
              v-for="opt in stationOptions"
              :key="opt.value"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
          <el-select
            :model-value="state"
            :clearable="false"
            :filterable="false"
            data-test="filter-state"
            @update:model-value="setQuery({ state: String($event), item: '' })"
          >
            <el-option
              v-for="opt in stateOptions"
              :key="opt.value"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
        </div>
        <el-empty
          v-if="items.length === 0"
          :description="t('runViews.common.empty')"
        />
        <WorkTable
          v-else
          :data="items"
          :columns="columns"
          row-key="id"
          data-test="pending-items"
        >
          <template #created="{ row }">
            {{ dateTime(row.createdAt) }}
          </template>
          <template #open="{ row }">
            <el-button
              link
              :data-test="`open-${row.id}`"
              @click="setQuery({ item: row.id })"
            >
              {{ t('runViews.common.open') }}
            </el-button>
          </template>
        </WorkTable>
      </el-card>

      <el-card
        v-if="selected"
        :header="t('genericViews.pending.item', { station: selected.station })"
      >
        <PendingItemPanel
          :item="selected"
          @acted="load"
        >
          <DocsDraftPreview
            v-if="selected.station === DOCS_STATION"
            :item-id="selected.id"
            :version="selected.version"
          />
        </PendingItemPanel>
      </el-card>
    </div>
  </AppPage>
</template>

<style scoped>
  /* Grid, not a flex column: a UiCard is a flex item with a zero basis and would collapse. */
  .pending-page {
    display: grid;
    min-width: 0;
    gap: var(--spacing-md);
  }

  .pending-page__filters {
    display: flex;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-bottom: var(--spacing-sm);
  }
</style>
