<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, onMounted, watch } from 'vue'
  import { useRoute, useRouter } from 'vue-router'
  import { useI18n } from '@/i18n/composable'
  import { canViewAllActivity, outcomeTag } from '@/activity/activity'
  import type { ActivityRecord } from '@/activity/contract'
  import { useActivityStore } from '@/stores/activity'
  import { detach } from '@/utils/asyncGuard'
  import { useAuthStore } from '@/stores/auth'
  import PageHeader from '@/components/PageHeader.vue'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import KpiCards from '@/aiOps/components/KpiCards.vue'
  import { useTimeFormat } from '@/composables/useTimeFormat'

  // The Activity / Audit page (DESIGN-0021, REQ-0021). The **full, raw, cross-axis, correlated history**
  // over the governance-emitted audit log: a reverse-chronological timeline, server-side filters + a
  // bounded time window (the log is never loaded whole), drill-down to a record, and **trace expansion**
  // of a run into the writes it caused (by `correlationId`), with cross-links to the ticket / MR / run.
  // Read-only — it shows status, never mutates. Reads are role-scoped server-side (the BFF), this gate is
  // only the matching UI.

  const store = useActivityStore()
  const auth = useAuthStore()
  const { t } = useI18n()
  const { dateTime } = useTimeFormat()

  const canSeeAll = computed(() => canViewAllActivity(auth.currentUser?.role))

  const outcomeOptions = computed(() => [
    { label: t('activity.outcomeOk'), value: 'ok' },
    { label: t('activity.outcomeDenied'), value: 'denied' },
    { label: t('activity.outcomeError'), value: 'error' },
  ])
  const axisOptions = computed(() => [
    { label: t('activity.axisAgent'), value: 'agent' },
    { label: t('activity.axisConnector'), value: 'connector' },
  ])
  const outcomeLabel = (o: string) =>
    ({
      ok: t('activity.outcomeOk'),
      denied: t('activity.outcomeDenied'),
      error: t('activity.outcomeError'),
    })[o] ?? o
  const axisLabel = (a: string) =>
    ({ agent: t('activity.axisAgent'), connector: t('activity.axisConnector') })[a] ?? a
  const windowOptions = computed(() => [
    { label: t('activity.windowLast24h'), value: 1 },
    { label: t('activity.windowLast7Days'), value: 7 },
    { label: t('activity.windowLast30Days'), value: 30 },
  ])
  // Backend filter choices, derived from what the current page actually contains.
  const backendOptions = computed(() =>
    [...new Set(store.records.map((r) => r.backend))].sort().map((b) => ({ label: b, value: b })),
  )

  function reload() {
    void store.load()
  }

  function pick(record: ActivityRecord) {
    // `select()` records the message on `store.error` -- rendered at the top of this page -- and
    // rethrows for any caller that awaits it. This one does not, so the rejection stops here.
    detach(store.select(record))
  }

  const isSelected = (r: ActivityRecord) => store.selected?.id === r.id

  // The affordance triggers whenever EITHER constraint is active and names whichever ones actually
  // are. `?action=…` alone (no `runId`) is a reachable URL — the router does not validate the query —
  // and `queryFrom` sends `action` to the server unconditionally, so the timeline genuinely is
  // narrowed in that case too; the label must say so, or the constraint is invisible state.
  const runFilterLabel = computed(() => {
    if (store.filters.runId && store.filters.action) {
      return t('activity.filteredByRunAndAction', {
        runId: store.filters.runId,
        action: store.filters.action,
      })
    }
    if (store.filters.runId) {
      return t('activity.filteredByRun', { runId: store.filters.runId })
    }
    return t('activity.filteredByAction', { action: store.filters.action })
  })

  const route = useRoute()
  const router = useRouter()

  const filtersActive = computed(() => {
    const f = store.filters
    return !!(
      f.axis ||
      f.backend ||
      f.outcome ||
      f.actor ||
      f.runId ||
      f.action ||
      f.windowDays !== 7
    )
  })

  function resetFilters() {
    const f = store.filters
    f.axis = ''
    f.backend = ''
    f.outcome = ''
    f.actor = ''
    f.runId = ''
    f.action = ''
    f.windowDays = 7
    reload()
  }

  // Deep links from the workflow page land here pre-filtered (?runId=12&action=workflow.watch.stale).
  // Without this the link would open an unfiltered timeline and the reader would have to reconstruct
  // the filter by hand — a link that drops its subject is worse than no link.
  //
  // Seeding on mount alone is not enough. Vue Router reuses this component instance when only the
  // query changes, so following a second deep link (?runId=2) never re-ran the block: the timeline
  // kept run 12's records while the tag named run 2, a page stating the wrong subject. The queryless
  // /activity link has the mirror problem, so an absent query CLEARS rather than being ignored.
  //
  // Returns whether anything actually moved, so an unchanged query costs no request.
  function applyRouteFilters(): boolean {
    const runId = typeof route.query.runId === 'string' ? route.query.runId : ''
    const action = typeof route.query.action === 'string' ? route.query.action : ''
    if (store.filters.runId === runId && store.filters.action === action) return false
    store.filters.runId = runId
    store.filters.action = action
    return true
  }

  onMounted(() => {
    applyRouteFilters()
    void store.load()
  })

  watch(
    () => [route.query.runId, route.query.action],
    () => {
      if (applyRouteFilters()) void store.load()
    },
  )

  function clearRunFilter() {
    store.filters.runId = ''
    store.filters.action = ''
    void store.load()
  }
</script>

<template>
  <AppPage>
    <template #header>
      <PageHeader
        :title="$t('activity.title')"
        :subtitle="canSeeAll ? $t('activity.subtitleAll') : $t('activity.subtitleMine')"
      />
    </template>

    <LoadErrorAlert
      v-if="store.error"
      :title="$t('common.loadFailed')"
      :detail="store.error"
      style="margin-bottom: 1rem"
      @retry="reload"
    />

    <!-- Filter bar — every filter drives a server-side, time-bounded query (never a client scan) -->
    <div class="filters">
      <el-form-item :label="$t('activity.windowLabel')">
        <el-select
          v-model="store.filters.windowDays"
          style="width: 140px"
          :clearable="false"
          :filterable="false"
          @change="reload"
        >
          <el-option
            v-for="opt in windowOptions"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
      </el-form-item>
      <el-form-item :label="$t('activity.axisPlaceholder')">
        <el-select
          v-model="store.filters.axis"
          clearable
          style="width: 130px"
          :filterable="false"
          @change="reload"
        >
          <el-option
            v-for="opt in axisOptions"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
      </el-form-item>
      <el-form-item :label="$t('activity.backendPlaceholder')">
        <el-select
          v-model="store.filters.backend"
          clearable
          style="width: 140px"
          @change="reload"
        >
          <el-option
            v-for="opt in backendOptions"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
      </el-form-item>
      <el-form-item :label="$t('activity.outcomePlaceholder')">
        <el-select
          v-model="store.filters.outcome"
          clearable
          style="width: 130px"
          :filterable="false"
          @change="reload"
        >
          <el-option
            v-for="opt in outcomeOptions"
            :key="opt.value"
            :label="opt.label"
            :value="opt.value"
          />
        </el-select>
      </el-form-item>
      <el-form-item
        v-if="canSeeAll"
        :label="$t('activity.actorPlaceholder')"
      >
        <el-input
          v-model="store.filters.actor"
          clearable
          style="width: 160px"
          @change="reload"
        />
      </el-form-item>
      <el-button
        class="filters-reset"
        :disabled="!filtersActive"
        @click="resetFilters"
      >
        {{ $t('common.reset') }}
      </el-button>
      <template v-if="store.filters.runId || store.filters.action">
        <el-tag
          class="run-filter-tag"
          type="primary"
          effect="plain"
        >
          {{ runFilterLabel }}
        </el-tag>
        <el-button
          class="run-filter-clear"
          @click="clearRunFilter"
        >
          {{ $t('activity.clearFilter') }}
        </el-button>
      </template>
    </div>

    <div class="layout">
      <!-- Timeline (reverse-chronological) -->
      <el-card>
        <template #header>
          <span class="card-title">{{ $t('activity.timeline') }}</span>
        </template>
        <output
          v-if="store.loading && !store.records.length"
          class="muted loading"
        >
          {{ $t('activity.loading') }}
        </output>
        <el-empty
          v-else-if="!store.records.length && !store.error"
          :description="$t('activity.timelineEmpty')"
        >
          <template #image>
            <AppIcon
              name="info"
              class="empty-icon"
            />
          </template>
        </el-empty>
        <ul
          v-else
          class="timeline"
        >
          <li
            v-for="e in store.records"
            :key="e.id"
          >
            <button
              type="button"
              class="event"
              :class="{ 'event--on': isSelected(e) }"
              :aria-pressed="isSelected(e)"
              @click="pick(e)"
            >
              <el-tag
                :type="outcomeTag[e.outcome]"
                size="small"
              >
                {{ outcomeLabel(e.outcome) }}
              </el-tag>
              <code class="event__action">{{ e.action }}</code>
              <span class="muted">{{ e.actor }}</span>
              <el-tag
                size="small"
                type="info"
                effect="plain"
              >
                {{ axisLabel(e.axis) }}
              </el-tag>
              <el-tag
                v-if="e.attribution"
                size="small"
                type="primary"
              >
                {{ e.attribution.agent }}
              </el-tag>
              <span class="muted event__at">{{ dateTime(e.at) }}</span>
            </button>
          </li>
        </ul>

        <LoadErrorAlert
          v-if="store.loadMoreError"
          class="more-error"
          :title="$t('activity.loadMoreFailed')"
          :detail="store.loadMoreError"
          @retry="store.loadMore()"
        />
        <div
          v-if="store.nextCursor && !store.loadMoreError"
          class="more"
        >
          <el-button
            :loading="store.loadingMore"
            @click="store.loadMore()"
          >
            {{ $t('activity.loadMore') }}
          </el-button>
        </div>
      </el-card>

      <!-- Detail + trace -->
      <el-card class="detail">
        <template #header>
          <span class="card-title">{{ $t('activity.recordDetail') }}</span>
        </template>
        <el-empty
          v-if="!store.selected"
          :description="$t('activity.detailEmpty')"
        >
          <template #image>
            <AppIcon
              name="info"
              class="empty-icon"
            />
          </template>
        </el-empty>
        <template v-else>
          <p class="muted detail__id">
            {{ $t('activity.selectedRecord') }}:
            <code class="copyable">{{ store.selected.id }}</code>
          </p>
          <div class="detail__summary">
            <el-tag
              :type="outcomeTag[store.selected.outcome]"
              size="small"
            >
              {{ outcomeLabel(store.selected.outcome) }}
            </el-tag>
            <code>{{ store.selected.action }}</code>
          </div>

          <dl class="kv">
            <dt>{{ $t('activity.fieldActor') }}</dt>
            <dd>{{ store.selected.actor }}</dd>
            <dt>{{ $t('activity.fieldAxis') }}</dt>
            <dd>{{ axisLabel(store.selected.axis) }}</dd>
            <dt>{{ $t('activity.fieldBackend') }}</dt>
            <dd>{{ store.selected.backend }}</dd>
            <dt v-if="store.selected.target">{{ $t('activity.fieldTarget') }}</dt>
            <dd v-if="store.selected.target">{{ store.selected.target }}</dd>
            <dt>{{ $t('activity.fieldWhen') }}</dt>
            <dd>{{ dateTime(store.selected.at) }}</dd>
            <dt v-if="store.selected.runId">{{ $t('activity.fieldCorrelation') }}</dt>
            <dd v-if="store.selected.runId">{{ store.selected.runId }}</dd>
          </dl>

          <!-- Attribution (agent axis) -->
          <div
            v-if="store.selected.attribution"
            class="attr"
          >
            <strong>{{ store.selected.attribution.agent }}</strong>
            <span class="muted">{{ store.selected.attribution.prompt }}</span>
          </div>

          <!-- Outcome reason (a degradation / refusal surfaces here) -->
          <el-alert
            v-if="store.selected.reason"
            class="reason"
            type="warning"
            :title="store.selected.reason"
            show-icon
          />

          <!-- Cross-link to the thing it acted on -->
          <div
            v-if="store.selected.crossLink"
            class="xlink"
          >
            <el-button
              link
              @click="router.push(store.selected.crossLink.to)"
            >
              <AppIcon name="external-link-alt" />
              {{ store.selected.crossLink.label }}
            </el-button>
            <span
              v-if="store.selected.crossLink.ref"
              class="muted"
            >
              {{ store.selected.crossLink.ref }}
            </span>
          </div>

          <!-- Trace expansion: the run → the writes it caused (cause→effect) -->
          <template v-if="store.trace && store.trace.records.length">
            <h4 class="detail__h">
              {{ $t('activity.traceOfRun', { runId: store.trace.correlationId }) }}
            </h4>
            <ol class="trace">
              <li
                v-for="rec in store.trace.records"
                :key="rec.id"
              >
                <button
                  type="button"
                  class="trace__step"
                  :class="{ 'trace__step--on': isSelected(rec) }"
                  :aria-pressed="isSelected(rec)"
                  @click="pick(rec)"
                >
                  <el-tag
                    :type="outcomeTag[rec.outcome]"
                    size="small"
                  >
                    {{ outcomeLabel(rec.outcome) }}
                  </el-tag>
                  <code>{{ rec.action }}</code>
                  <el-tag
                    size="small"
                    type="info"
                    effect="plain"
                  >
                    {{ axisLabel(rec.axis) }}
                  </el-tag>
                </button>
              </li>
            </ol>
          </template>
        </template>
      </el-card>
    </div>

    <!-- The delivery KPIs (commit tag, AI contribution, coverage, MR cycle time); role-redacted server-side -->
    <KpiCards />
  </AppPage>
</template>

<style scoped>
  /* Element Plus's el-card has no `title` prop (that was the Ui API); use the header slot so
     the two panels keep the labels their baseline has. */
  .card-title {
    font-size: var(--font-size-mini, 14px);
    font-weight: var(--font-weight-primary, 600);
    line-height: var(--line-height-lg, 24px);
  }

  /* The original page marks an empty pane with a small info glyph, not the library's 160px
     illustration. AppIcon is a font icon inside el-empty's image slot, so size the slot too. */
  .empty-icon {
    font-size: 18px;
    color: var(--el-text-color-secondary);
  }

  :deep(.el-card .el-empty__image) {
    width: 24px;
    height: 24px;
  }

  .filters {
    display: flex;
    align-items: flex-end;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-bottom: 1rem;
  }

  /* Ui*-container roots default to width:100%, which makes each filter a
     full-width flex item that wraps onto its own line. Shrink them to the
     inner control's width (set via each filter's inline width) so the bar
     lays out horizontally. */
  .filters > :deep(*) {
    flex: 0 0 auto;
    width: auto;
  }

  /* Drop the form item's bottom margin in a one-line filter bar. */
  .filters > :deep(.el-form-item) {
    margin-bottom: 0;
  }

  .layout {
    display: grid;
    grid-template-columns: minmax(0, 1.6fr) minmax(320px, 1fr);
    gap: 1rem;
    align-items: start;
  }

  .timeline {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.45rem;
  }

  /* The rows are native buttons: drop the UA button look so they render as list rows. */
  .event,
  .trace__step {
    width: 100%;
    background: none;
    border: 0;
    padding: 0;
    font: inherit;
    color: inherit;
    text-align: inherit;
  }
  .event {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.4rem;
    font-size: 0.84rem;
    padding: 0.3rem 0.35rem;
    border-radius: 6px;
    border-bottom: 1px solid var(--el-border-color-lighter);
    cursor: pointer;
  }

  .event:hover {
    background: var(--el-fill-color-light);
  }

  .event--on {
    background: var(--el-color-primary-light-9);
  }

  .event__action {
    font-family: monospace;
  }

  .event__at {
    margin-left: auto;
    font-size: 0.75rem;
  }

  .more {
    margin-top: 0.7rem;
    display: flex;
    justify-content: center;
  }

  .detail__summary {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 0.6rem;
  }

  .kv {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 0.25rem 0.75rem;
    margin: 0 0 0.6rem;
    font-size: 0.85rem;
  }

  .kv dt {
    color: var(--el-text-color-secondary);
  }

  .kv dd {
    margin: 0;
    overflow-wrap: anywhere;
  }

  .attr {
    display: flex;
    flex-direction: column;
    gap: 0.15rem;
    padding: 0.4rem 0.5rem;
    border-left: 3px solid var(--el-color-primary);
    background: var(--el-fill-color-light);
    border-radius: 4px;
    margin-bottom: 0.6rem;
    font-size: 0.85rem;
  }

  .reason {
    margin-bottom: 0.6rem;
  }

  .xlink {
    display: flex;
    align-items: center;
    gap: 0.5rem;
    margin-bottom: 0.4rem;
  }

  .detail__h {
    margin: 1rem 0 0.4rem;
    font-size: 0.92rem;
  }

  .trace {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: 0.35rem;
  }

  .trace__step {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    font-size: 0.83rem;
    padding: 0.25rem 0.35rem;
    border-radius: 4px;
    border-left: 2px solid var(--el-border-color);
    cursor: pointer;
  }

  .trace__step:hover {
    background: var(--el-fill-color-light);
  }

  .trace__step--on {
    border-left-color: var(--el-color-primary);
    background: var(--el-color-primary-light-9);
  }

  .copyable {
    user-select: all;
  }

  .loading {
    display: block;
  }
  .loading,
  .more-error {
    margin: 0.5rem 0;
  }

  .event:focus-visible,
  .trace__step:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: 1px;
  }
</style>
