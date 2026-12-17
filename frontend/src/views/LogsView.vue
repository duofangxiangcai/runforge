<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import AppIcon from '@/components/AppIcon.vue'
  import WorkTable from '@/components/WorkTable.vue'
  import { computed, onMounted, reactive, ref } from 'vue'
  import { useRoute, useRouter } from 'vue-router'
  import { useI18n } from '@/i18n/composable'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import PageHeader from '@/components/PageHeader.vue'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import { logHits, logUsers, queryLogs } from '@/logs/provider'
  import { createRequestSequence } from '@/utils/asyncGuard'
  import type { LogFilters, LogLevel, LogLine } from '@/logs/types'

  // The admin log page: structured filters over /api/logs (the backend builds the query, the browser
  // never sends LogsQL), a hits histogram, a cursor-paged table and the raw JSON of one line.
  // The route query mirrors the filters so a view can be linked.

  const PRESETS = { '15m': 15 * 60e3, '1h': 3600e3, '24h': 24 * 3600e3, '7d': 7 * 24 * 3600e3 }
  type Preset = keyof typeof PRESETS | 'custom'
  const LEVELS: LogLevel[] = ['trace', 'debug', 'info', 'warn', 'error', 'fatal']
  const FIELDS = ['context', 'reqId', 'runId', 'username', 'text'] as const

  const { t } = useI18n()
  const { dateTime } = useTimeFormat()
  const route = useRoute()
  const router = useRouter()

  const queryString = (key: string) => {
    const v = route.query[key]
    return typeof v === 'string' ? v : ''
  }

  const preset = ref<Preset>('1h')
  const range = ref<[Date, Date] | null>(null)
  const form = reactive({
    levels: [] as LogLevel[],
    context: '',
    reqId: '',
    runId: '',
    username: '',
    text: '',
  })

  // An older answer must not land on top of a newer filter set.
  const requests = createRequestSequence()
  const userRequests = createRequestSequence()

  const lines = ref<LogLine[]>([])
  const nextCursor = ref<string | null>(null)
  const buckets = ref<{ time: string; count: number }[]>([])
  const loading = ref(false)
  const loadingMore = ref(false)
  const error = ref('')
  const selected = ref<LogLine | null>(null)
  const users = ref<{ label: string; value: string }[]>([])

  function window(): Pick<LogFilters, 'from' | 'to'> {
    if (preset.value === 'custom' && range.value) {
      return { from: range.value[0].toISOString(), to: range.value[1].toISOString() }
    }
    const span = PRESETS[preset.value === 'custom' ? '1h' : preset.value]
    const now = Date.now()
    return { from: new Date(now - span).toISOString(), to: new Date(now).toISOString() }
  }

  // The window of the last load(): a cursor is only valid with the from/to it was issued for.
  let loadedWindow: Pick<LogFilters, 'from' | 'to'> | null = null

  function filters(win: Pick<LogFilters, 'from' | 'to'> = window()): LogFilters {
    const f: LogFilters = { ...win }
    if (form.levels.length) f.levels = [...form.levels]
    for (const k of FIELDS) if (form[k]) f[k] = form[k]
    return f
  }

  // `from`/`to` are only linked for a custom range; a preset is re-anchored to "now" on every load.
  function mirrorToRoute() {
    const query: Record<string, string> = { preset: preset.value }
    if (preset.value === 'custom' && range.value) {
      query.from = range.value[0].toISOString()
      query.to = range.value[1].toISOString()
    }
    if (form.levels.length) query.levels = form.levels.join(',')
    for (const k of FIELDS) if (form[k]) query[k] = form[k]
    void router.replace({ query })
  }

  async function load() {
    const token = requests.begin()
    loading.value = true
    error.value = ''
    nextCursor.value = null
    loadedWindow = window()
    const f = filters(loadedWindow)
    try {
      const [page, hits] = await Promise.all([queryLogs(f), logHits(f)])
      if (!requests.isCurrent(token)) return
      lines.value = page.lines
      nextCursor.value = page.nextCursor
      buckets.value = hits.buckets
      mirrorToRoute()
    } catch (e) {
      if (requests.isCurrent(token)) error.value = e instanceof Error ? e.message : String(e)
    } finally {
      if (requests.isCurrent(token)) loading.value = false
    }
  }

  async function loadMore() {
    if (!nextCursor.value) return
    const token = requests.begin()
    loadingMore.value = true
    try {
      const page = await queryLogs({
        ...filters(loadedWindow ?? window()),
        cursor: nextCursor.value,
      })
      if (!requests.isCurrent(token)) return
      lines.value = [...lines.value, ...page.lines]
      nextCursor.value = page.nextCursor
    } catch (e) {
      if (requests.isCurrent(token)) error.value = e instanceof Error ? e.message : String(e)
    } finally {
      loadingMore.value = false
    }
  }

  function pickPreset(p: keyof typeof PRESETS) {
    preset.value = p
    range.value = null
    void load()
  }

  function pickRange(value: unknown) {
    const r =
      Array.isArray(value) && value[0] instanceof Date && value[1] instanceof Date
        ? ([value[0], value[1]] as [Date, Date])
        : null
    range.value = r
    preset.value = r ? 'custom' : '1h'
    void load()
  }

  function pickLevels(value: unknown) {
    form.levels = Array.isArray(value)
      ? value.filter((l): l is LogLevel => (LEVELS as unknown[]).includes(l))
      : []
    void load()
  }

  function pickUser(value: unknown) {
    form.username = typeof value === 'string' ? value : ''
    void load()
  }

  // "All lines of this request/run": only that id, over the widest range the backend allows
  // (7 days), centred on the clicked line so an old line still finds its neighbours.
  const HALF_WIDEST_MS = PRESETS['7d'] / 2

  function showAllOf(key: 'reqId' | 'runId', id: string, around: string) {
    for (const k of FIELDS) form[k] = ''
    form.levels = []
    form[key] = id
    selected.value = null
    const at = Date.parse(around)
    pickRange([new Date(at - HALF_WIDEST_MS), new Date(at + HALF_WIDEST_MS)])
  }

  function openInActivity(runId: string) {
    void router.push({ path: '/activity', query: { runId } })
  }

  const detailOpen = computed({
    get: () => selected.value !== null,
    set: (v: boolean) => {
      if (!v) selected.value = null
    },
  })
  const detailJson = computed(() => JSON.stringify(selected.value?.raw ?? {}, null, 2))

  const levelOptions = LEVELS.map((value) => ({ label: value, value }))
  const levelTag: Record<LogLevel, 'success' | 'warning' | 'info' | 'danger'> = {
    trace: 'info',
    debug: 'info',
    info: 'success',
    warn: 'warning',
    error: 'danger',
    fatal: 'danger',
  }

  const columns = computed(() => [
    { prop: 'time', label: t('logs.colTime'), slot: 'time', width: 150 },
    { prop: 'level', label: t('logs.colLevel'), slot: 'level', width: 90 },
    { prop: 'context', label: t('logs.colContext'), width: 180 },
    { prop: 'user', label: t('logs.user'), width: 120 },
    { prop: 'msg', label: t('logs.colMessage'), minWidth: 300, showOverflowTooltip: true },
    { prop: 'reqId', label: t('logs.colRequestId'), slot: 'reqId', width: 150 },
    { prop: 'actions', label: '', slot: 'actions', width: 100 },
  ])

  // Lines can share a millisecond, so the time alone is not a row key.
  const rows = computed(() => lines.value.map((l, i) => ({ ...l, rowKey: `${l.time}#${i}` })))

  const maxCount = computed(() => Math.max(1, ...buckets.value.map((b) => b.count)))

  onMounted(async () => {
    const p = queryString('preset')
    if (p === 'custom' && queryString('from') && queryString('to')) {
      preset.value = 'custom'
      range.value = [new Date(queryString('from')), new Date(queryString('to'))]
    } else if (p in PRESETS) {
      preset.value = p as Preset
    }
    form.levels = queryString('levels')
      .split(',')
      .filter((l): l is LogLevel => (LEVELS as string[]).includes(l))
    for (const k of FIELDS) form[k] = queryString(k)
    void load()
    const token = userRequests.begin()
    try {
      const list = await logUsers()
      if (!userRequests.isCurrent(token)) return
      users.value = list.map((u) => ({ label: u.name || u.username, value: u.username }))
    } catch {
      // The picker stays empty; every other filter still works.
    }
  })
</script>

<template>
  <AppPage>
    <template #header>
      <PageHeader
        :title="$t('logs.title')"
        :subtitle="$t('logs.subtitle')"
      />
    </template>

    <LoadErrorAlert
      v-if="error"
      :title="$t('common.loadFailed')"
      :detail="error"
      style="margin-bottom: 1rem"
      @retry="load"
    />

    <div class="filters">
      <el-form-item :label="$t('logs.timeRange')">
        <div class="presets">
          <el-button
            v-for="p in Object.keys(PRESETS)"
            :key="p"
            class="preset"
            :class="{ 'preset--on': preset === p }"
            :data-test="`preset-${p}`"
            @click="pickPreset(p as keyof typeof PRESETS)"
          >
            {{ $t(`logs.preset.${p}`) }}
          </el-button>
        </div>
      </el-form-item>
      <el-form-item :label="$t('logs.customRange')">
        <el-date-picker
          :model-value="range"
          type="datetimerange"
          data-test="range"
          @update:model-value="pickRange"
        />
      </el-form-item>
      <el-form-item :label="$t('logs.level')">
        <el-select
          :model-value="form.levels"
          multiple
          :filterable="false"
          style="width: 200px"
          data-test="levels"
          @update:model-value="pickLevels"
        >
          <el-option
            v-for="opt in levelOptions"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
      </el-form-item>
      <el-form-item :label="$t('logs.context')">
        <el-input
          v-model="form.context"
          clearable
          style="width: 160px"
          data-test="context"
          @change="load"
        />
      </el-form-item>
      <el-form-item :label="$t('logs.requestId')">
        <el-input
          v-model="form.reqId"
          clearable
          style="width: 160px"
          data-test="reqId"
          @change="load"
        />
      </el-form-item>
      <el-form-item :label="$t('logs.runId')">
        <el-input
          v-model="form.runId"
          clearable
          style="width: 100px"
          data-test="runId"
          @change="load"
        />
      </el-form-item>
      <el-form-item :label="$t('logs.user')">
        <el-select
          :model-value="form.username"
          clearable
          style="width: 160px"
          data-test="username"
          @update:model-value="pickUser"
        >
          <el-option
            v-for="opt in users"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
      </el-form-item>
      <el-form-item :label="$t('logs.text')">
        <el-input
          v-model="form.text"
          clearable
          style="width: 220px"
          data-test="text"
          @change="load"
        />
      </el-form-item>
    </div>

    <el-card class="section">
      <template #header>
        <span class="card-title">{{ $t('logs.hits') }}</span>
      </template>
      <el-empty
        v-if="!buckets.length"
        :description="$t('logs.noHits')"
      >
        <template #image>
          <AppIcon
            name="info"
            class="empty-icon"
          />
        </template>
      </el-empty>
      <div
        v-else
        class="hits"
        role="img"
        :aria-label="$t('logs.hits')"
      >
        <div
          v-for="b in buckets"
          :key="b.time"
          class="hits__bar"
          :style="{ height: `${(b.count / maxCount) * 100}%` }"
          :title="`${dateTime(b.time)}: ${b.count}`"
        />
      </div>
    </el-card>

    <el-card class="section">
      <template #header>
        <span class="card-title">{{ $t('logs.lines') }}</span>
      </template>
      <output
        v-if="loading && !lines.length"
        class="muted logs-loading"
      >
        {{ $t('logs.loading') }}
      </output>
      <el-empty
        v-else-if="!lines.length && !error"
        :description="$t('logs.empty')"
      >
        <template #image>
          <AppIcon
            name="info"
            class="empty-icon"
          />
        </template>
      </el-empty>
      <WorkTable
        v-else
        :data="rows"
        :columns="columns"
        row-key="rowKey"
        data-test="table"
      >
        <template #time="{ row }">
          {{ dateTime(row.time) }}
        </template>
        <template #level="{ row }">
          <el-tag
            :type="levelTag[(row as LogLine).level]"
            size="small"
          >
            {{ row.level }}
          </el-tag>
        </template>
        <template #actions="{ row }">
          <el-button
            link
            data-test="open-detail"
            @click="selected = row as LogLine"
          >
            {{ $t('logs.detail') }}
          </el-button>
        </template>
        <template #reqId="{ row }">
          <el-button
            v-if="row.reqId"
            link
            data-test="req-link"
            @click.stop="showAllOf('reqId', row.reqId, row.time)"
          >
            {{ row.reqId }}
          </el-button>
        </template>
      </WorkTable>
      <div
        v-if="nextCursor"
        class="more"
      >
        <el-button
          :loading="loadingMore"
          data-test="load-more"
          @click="loadMore"
        >
          {{ $t('logs.loadMore') }}
        </el-button>
      </div>
    </el-card>

    <!-- Ui has no drawer: the line's detail opens in a dialog. -->
    <el-dialog
      v-model="detailOpen"
      :title="$t('logs.detail')"
      width="60%"
      :show-confirm="false"
      :cancel-text="$t('common.close')"
    >
      <div
        v-if="selected"
        class="detail"
      >
        <div class="detail__actions">
          <el-button
            v-if="selected.reqId"
            data-test="all-request"
            @click="showAllOf('reqId', selected.reqId, selected.time)"
          >
            {{ $t('logs.allOfRequest') }}
          </el-button>
          <template v-if="selected.runId">
            <el-button
              data-test="all-run"
              @click="showAllOf('runId', selected.runId, selected.time)"
            >
              {{ $t('logs.allOfRun') }}
            </el-button>
            <el-button
              data-test="open-activity"
              @click="openInActivity(selected.runId)"
            >
              {{ $t('logs.openInActivity') }}
            </el-button>
          </template>
        </div>
        <pre
          class="detail__json"
          data-test="raw"
          >{{ detailJson }}</pre>
      </div>
    </el-dialog>
  </AppPage>
</template>

<style scoped>
  /* Ui's card title is an el-card prop in ui-kit; Element Plus needs the header slot. */
  .card-title {
    font-size: var(--font-size-mini, 14px);
    font-weight: var(--font-weight-primary, 600);
    line-height: var(--line-height-lg, 24px);
  }

  .empty-icon {
    font-size: 18px;
    color: var(--el-text-color-secondary);
  }

  :deep(.el-card .el-empty__image) {
    width: 24px;
    height: 24px;
  }

  /* Time-window presets: a quiet pill row where only the picked window is filled. */
  :deep(.presets .el-button.preset) {
    background: var(--el-fill-color);
    border-color: transparent;
    color: var(--el-text-color-regular);
  }

  :deep(.presets .el-button.preset:hover) {
    background: var(--el-fill-color-dark);
    color: var(--el-text-color-primary);
  }

  :deep(.presets .el-button.preset--on),
  :deep(.presets .el-button.preset--on:hover) {
    background: var(--el-color-primary);
    border-color: var(--el-color-primary);
    color: #fff;
    box-shadow:
      0 1px 2px rgb(0 0 0 / 0.12),
      0 6px 16px color-mix(in srgb, var(--el-color-primary) 26%, transparent);
  }

  /* An <output> (implicit status role) laid out like the paragraph it replaced. */
  .logs-loading {
    display: block;
    margin: 1em 0;
  }

  .filters {
    display: flex;
    flex-wrap: wrap;
    gap: var(--spacing-md, 1rem);
    align-items: flex-end;
  }
  /* The gap spaces the filters; drop the form item's bottom margin in a one-line row. */
  .filters :deep(.el-form-item) {
    margin-bottom: 0;
  }
  .presets {
    display: flex;
    gap: var(--spacing-xs, 0.25rem);
  }
  .section {
    margin-top: var(--spacing-md, 1rem);
  }
  .hits {
    display: flex;
    align-items: flex-end;
    gap: 2px;
    height: 96px;
  }
  .hits__bar {
    flex: 1;
    min-height: 1px;
    background: var(--color-primary);
    border-radius: var(--radius-sm, 2px) var(--radius-sm, 2px) 0 0;
  }
  .more {
    margin-top: var(--spacing-md, 1rem);
    text-align: center;
  }
  .detail__actions {
    display: flex;
    flex-wrap: wrap;
    gap: var(--spacing-sm, 0.5rem);
    margin-bottom: var(--spacing-md, 1rem);
  }
  .detail__json {
    max-height: 50vh;
    margin: 0;
    overflow: auto;
    font-size: var(--font-size-micro);
    white-space: pre-wrap;
    word-break: break-all;
  }
</style>
