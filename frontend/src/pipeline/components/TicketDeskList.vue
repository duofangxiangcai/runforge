<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, ref, watch } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import TicketAvatar from '@/pipeline/components/TicketAvatar.vue'
  import TicketStatusPill from '@/pipeline/components/TicketStatusPill.vue'
  import TicketTypeIcon from '@/pipeline/components/TicketTypeIcon.vue'
  import { ticketTitle } from '@/pipeline/runRow'
  import { deskTickets, repoShortName, type DeskScope } from '@/pipeline/ticketDesk'
  import { useTicketLabels } from '@/relay/components/ticketShared'
  import type { RelayStatusOption, RelayTicket } from '@/relay/contract'

  // The ticket list of the pipeline's ticket page: a filter box and the button that starts a new
  // ticket on top, then one row per ticket with its type, number, title, repository, status and the
  // people it is assigned to. Open tickets by default; the filter narrows by anything on the row.
  const props = defineProps<{
    tickets: RelayTicket[]
    selectedId: string | null
    loading: boolean
    error: string | null
    // Helpdesk's categories per source, to tell a finished status this build has no name for.
    statusesBySource: Partial<Record<string, RelayStatusOption[]>>
    // The trackers this workbench is connected to; the tracker filter is offered when there are two.
    sources: string[]
    me: Partial<Record<string, string>>
    // Null when a new ticket can be created; otherwise why it cannot.
    createBlocked: string | null
    // Trackers the user has no usable credential for (none stored, or one the tracker refused), and
    // whether that is every tracker there is. Only the user can fix it, in Settings.
    access: { sources: string; rejected: boolean; all: boolean } | null
  }>()

  // `select` says whether it came from the arrow keys, which walk the list rather than open a ticket
  // to go back to: the page records those in the history as one step.
  const emit = defineEmits<{
    select: [id: string, by: 'pointer' | 'keys']
    create: []
    retry: []
    settings: []
  }>()

  const i18n = useI18n()
  const { t } = i18n
  const { sourceLabel, statusLabel } = useTicketLabels()

  const query = ref('')
  const scope = ref<DeskScope>('open')
  const mine = ref(false)
  const hasIdentity = computed(() => Object.values(props.me).some(Boolean))

  // ---- Filters ----------------------------------------------------------------------------------
  // Two more axes behind one button, so the list keeps its room for rows. Each select has an "every"
  // entry rather than a clear cross: the cross sits where the arrow was and clears instead of opening.
  // Not the empty string, which the select draws as "nothing picked".
  const ANY = '*'
  const filtersOpen = ref(false)
  const statusFilter = ref(ANY)
  const sourceFilter = ref(ANY)
  const activeFilters = computed(
    () => [statusFilter.value, sourceFilter.value].filter((v) => v !== ANY).length,
  )

  // Every status a tracker names, then any a ticket holds that no vocabulary listed, so no ticket is
  // out of reach of the filter.
  const statusOptions = computed(() => {
    const names = new Set<string>()
    for (const list of Object.values(props.statusesBySource)) {
      for (const s of list ?? []) names.add(s.name)
    }
    for (const tk of props.tickets) names.add(tk.status)
    return [
      { label: t('pipelineTickets.filters.anyStatus'), value: ANY },
      ...[...names].map((name) => ({ label: statusLabel(name), value: name })),
    ]
  })
  const sourceOptions = computed(() => [
    { label: t('pipelineTickets.filters.anySource'), value: ANY },
    ...props.sources.map((s) => ({ label: sourceLabel(s), value: s })),
  ])

  // A status names tickets that may be finished; asking for it means asking for all of them.
  watch(statusFilter, (status) => {
    if (status !== ANY) scope.value = 'all'
  })

  function clearFilters() {
    statusFilter.value = ANY
    sourceFilter.value = ANY
  }

  function categoryOf(status: string, source: string): string | undefined {
    return props.statusesBySource[source]?.find((s) => s.name === status)?.category
  }

  const visible = computed(() =>
    deskTickets(props.tickets, {
      query: query.value,
      scope: scope.value,
      mine: mine.value && hasIdentity.value,
      me: props.me,
      status: statusFilter.value === ANY ? undefined : statusFilter.value,
      source: sourceFilter.value === ANY ? undefined : sourceFilter.value,
      resolved: (status, source) => categoryOf(status, source) === 'Resolved',
      keep: props.selectedId,
    }),
  )

  const scopeOptions = computed(() => [
    { label: t('pipelineTickets.scope.open'), value: 'open' },
    { label: t('pipelineTickets.scope.all'), value: 'all' },
  ])

  const filtered = computed(
    () =>
      query.value.trim() !== '' || mine.value || scope.value !== 'all' || activeFilters.value > 0,
  )

  function reset() {
    query.value = ''
    mine.value = false
    scope.value = 'all'
    clearFilters()
  }

  const titleOf = (tk: RelayTicket) => ticketTitle(tk, String(i18n.locale)) ?? tk.id

  // The second line names where the ticket's work lands; a ticket with no repository names its
  // tracker instead, so the line is never empty and never claims a repository.
  const subline = (tk: RelayTicket) => repoShortName(tk.repo) || sourceLabel(tk.source)

  // One Tab stop for the whole list (the selected row, or the first), and Up/Down walk it from the
  // row that has focus, like a mail client's. Tab then leaves the list.
  const tabStop = computed(() =>
    visible.value.some((tk) => tk.id === props.selectedId)
      ? props.selectedId
      : visible.value[0]?.id,
  )

  function onKeydown(e: KeyboardEvent) {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    const rows = visible.value
    if (rows.length === 0) return
    e.preventDefault()
    const focused = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-id]')?.dataset.id
    const at = rows.findIndex((tk) => tk.id === (focused ?? props.selectedId))
    const next = e.key === 'ArrowDown' ? Math.min(at + 1, rows.length - 1) : Math.max(at - 1, 0)
    emit('select', rows[next].id, 'keys')
    const list = e.currentTarget as HTMLElement
    const id = rows[next].id
    requestAnimationFrame(() =>
      [...list.querySelectorAll<HTMLElement>('[data-id]')]
        .find((el) => el.dataset.id === id)
        ?.focus(),
    )
  }
</script>

<template>
  <section
    class="desk-list"
    :aria-label="t('pipelineTickets.listLabel')"
  >
    <div class="desk-list__bar">
      <el-input
        v-model="query"
        class="desk-list__filter"
        :placeholder="t('pipelineTickets.filter')"
        :aria-label="t('pipelineTickets.filter')"
        clearable
        data-test="desk-filter"
      >
        <template #prefix>
          <AppIcon name="search" />
        </template>
      </el-input>
      <span class="desk-list__filter-toggle">
        <el-button
          icon="Filter"
          :type="filtersOpen || activeFilters ? 'primary' : undefined"
          :aria-label="t('pipelineTickets.filters.toggle')"
          :aria-expanded="filtersOpen"
          aria-controls="desk-filters"
          :title="t('pipelineTickets.filters.toggle')"
          data-test="desk-filters-toggle"
          @click="filtersOpen = !filtersOpen"
        />
        <span
          v-if="activeFilters"
          class="desk-list__filter-count"
          aria-hidden="true"
        >
          {{ activeFilters }}
        </span>
      </span>
      <el-button
        icon="plus"
        type="primary"
        :disabled="createBlocked !== null"
        :aria-label="t('pipelineTickets.newTicket')"
        :title="createBlocked ?? t('pipelineTickets.newTicket')"
        data-test="desk-new"
        @click="emit('create')"
      />
    </div>
    <div
      v-show="filtersOpen"
      id="desk-filters"
      class="desk-list__filters"
      data-test="desk-filters"
    >
      <el-select
        v-model="statusFilter"
        :aria-label="t('pipelineTickets.filters.status')"
        :clearable="false"
        data-test="desk-filter-status"
      >
        <el-option
          v-for="opt in statusOptions"
          :key="opt.value"
          :label="opt.label"
          :value="opt.value"
        />
      </el-select>
      <el-select
        v-if="sources.length > 1"
        v-model="sourceFilter"
        :aria-label="t('pipelineTickets.filters.source')"
        :clearable="false"
        :filterable="false"
        data-test="desk-filter-source"
      >
        <el-option
          v-for="opt in sourceOptions"
          :key="opt.value"
          :label="opt.label"
          :value="opt.value"
        />
      </el-select>
      <el-button
        v-if="activeFilters"
        link
        type="primary"
        data-test="desk-filters-clear"
        @click="clearFilters"
      >
        {{ t('pipelineTickets.filters.clear') }}
      </el-button>
    </div>
    <div class="desk-list__scopes">
      <el-radio-group
        v-model="scope"
        size="small"
        :aria-label="t('pipelineTickets.scope.label')"
        data-test="desk-scope"
      >
        <el-radio-button
          v-for="opt in scopeOptions"
          :key="opt.value"
          :value="opt.value"
        >
          {{ opt.label }}
        </el-radio-button>
      </el-radio-group>
      <el-checkbox
        v-model="mine"
        class="desk-list__mine"
        :label="t('pipelineTickets.mine')"
        :disabled="!hasIdentity"
        :title="hasIdentity ? undefined : t('pipelineTickets.mineUnavailable')"
        data-test="desk-mine"
      />
      <span
        class="desk-list__count"
        aria-live="polite"
      >
        {{
          visible.length === 1
            ? t('pipelineTickets.countOne')
            : t('pipelineTickets.count', { n: visible.length })
        }}
      </span>
    </div>

    <p
      v-if="access && !access.all"
      class="desk-list__notice"
      data-test="desk-access-partial"
    >
      <AppIcon name="key" />
      {{
        access.rejected
          ? t('pipelineTickets.access.partialRejected', { sources: access.sources })
          : t('pipelineTickets.access.partialMissing', { sources: access.sources })
      }}
      <el-button
        link
        type="primary"
        @click="emit('settings')"
      >
        {{ t('pipelineTickets.access.openSettings') }}
      </el-button>
    </p>

    <div
      class="desk-list__rows"
      @keydown="onKeydown"
    >
      <p
        v-if="loading && tickets.length === 0"
        class="desk-list__state"
        data-test="desk-loading"
      >
        <AppIcon
          name="spinner"
          spin
        />
        {{ t('pipelineTickets.loading') }}
      </p>
      <div
        v-else-if="access?.all"
        class="desk-list__state desk-access"
        :data-test="access.rejected ? 'desk-access-rejected' : 'desk-access-missing'"
      >
        <AppIcon
          name="key"
          class="desk-access__icon"
        />
        <p class="desk-access__title">
          {{
            access.rejected
              ? t('pipelineTickets.access.rejectedTitle', { sources: access.sources })
              : t('pipelineTickets.access.missingTitle', { sources: access.sources })
          }}
        </p>
        <p class="desk-access__body">
          {{
            access.rejected
              ? t('pipelineTickets.access.rejectedBody', { sources: access.sources })
              : t('pipelineTickets.access.missingBody', { sources: access.sources })
          }}
        </p>
        <div class="desk-access__actions">
          <el-button
            type="primary"
            data-test="desk-open-settings"
            @click="emit('settings')"
          >
            <AppIcon name="cog" />
            {{ t('pipelineTickets.access.openSettings') }}
          </el-button>
          <el-button
            type="default"
            @click="emit('retry')"
          >
            {{ t('common.retry') }}
          </el-button>
        </div>
      </div>
      <div
        v-else-if="error && tickets.length === 0"
        class="desk-list__state desk-list__state--error"
        data-test="desk-error"
      >
        <p>{{ t('pipelineTickets.loadFailed', { reason: error }) }}</p>
        <el-button
          type="default"
          @click="emit('retry')"
        >
          {{ t('common.retry') }}
        </el-button>
      </div>
      <div
        v-else-if="visible.length === 0"
        class="desk-list__state"
        data-test="desk-empty"
      >
        <p>{{ filtered ? t('pipelineTickets.emptyFiltered') : t('pipelineTickets.emptyNone') }}</p>
        <el-button
          v-if="filtered"
          type="default"
          data-test="desk-reset"
          @click="reset"
        >
          {{ t('pipelineTickets.showAll') }}
        </el-button>
      </div>
      <ul
        v-else
        class="desk-list__ul"
      >
        <li
          v-for="tk in visible"
          :key="tk.id"
        >
          <button
            type="button"
            class="desk-row"
            :class="{ 'is-selected': tk.id === selectedId }"
            :aria-current="tk.id === selectedId ? 'true' : undefined"
            :data-id="tk.id"
            :tabindex="tk.id === tabStop ? 0 : -1"
            :data-test="`desk-row-${tk.id}`"
            @click="emit('select', tk.id, 'pointer')"
          >
            <TicketTypeIcon
              class="desk-row__type"
              :type="tk.ticketType"
            />
            <span class="desk-row__id">{{ tk.id }}</span>
            <span class="desk-row__title">{{ titleOf(tk) }}</span>
            <span class="desk-row__status">
              <TicketStatusPill
                :status="tk.status"
                :category="categoryOf(tk.status, tk.source)"
              />
              <!-- the workflow's stage (ticketProjection), when the source keeps one -->
              <TicketStatusPill
                v-if="tk.flowStatus"
                :status="tk.flowStatus"
                :data-test="`desk-row-stage-${tk.id}`"
              />
            </span>
            <span class="desk-row__people">
              <TicketAvatar
                v-for="person in tk.assignees.slice(0, 2)"
                :key="person"
                :person="person"
                size="sm"
              />
              <span
                v-if="tk.assignees.length > 2"
                class="desk-row__more"
              >
                +{{ tk.assignees.length - 2 }}
              </span>
              <span
                v-if="tk.assignees.length === 0"
                class="desk-row__nobody"
                :title="t('pipelineTickets.fields.nobody')"
                :aria-label="t('pipelineTickets.fields.nobody')"
                role="img"
              >
                <AppIcon name="user" />
              </span>
            </span>
            <span class="desk-row__sub">{{ subline(tk) }}</span>
          </button>
        </li>
      </ul>
    </div>
  </section>
</template>

<style scoped>
  .desk-list {
    container-type: inline-size;
    display: flex;
    flex-direction: column;
    min-height: 0;
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--radius-lg);
    background: var(--el-bg-color);
    overflow: hidden;
  }

  .desk-list__bar {
    display: flex;
    align-items: center;
    gap: var(--spacing-sm);
    padding: var(--spacing-sm-large) var(--spacing-sm-large) var(--spacing-sm);
  }

  .desk-list__filter {
    flex: 1 1 auto;
    min-width: 0;
  }

  .desk-list__filter-toggle {
    position: relative;
    display: inline-flex;
  }

  /* How many filters are on, so a closed panel still says the list is narrowed. */
  .desk-list__filter-count {
    position: absolute;
    top: -0.35rem;
    right: -0.35rem;
    min-width: 1rem;
    height: 1rem;
    padding: 0 0.25rem;
    border-radius: 999px;
    background: var(--wb-brand-accent);
    color: var(--wb-avatar-fg);
    font-size: 0.625rem;
    font-weight: 700;
    line-height: 1rem;
    text-align: center;
    pointer-events: none;
  }

  .desk-list__filters {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(9rem, 1fr));
    align-items: center;
    gap: var(--spacing-sm);
    padding: 0 var(--spacing-sm-large) var(--spacing-sm);
  }

  .desk-list__filters :deep(.el-select) {
    width: 100%;
  }

  .desk-list__scopes {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-sm) var(--spacing-md);
    padding: 0 var(--spacing-sm-large) var(--spacing-sm-large);
    border-bottom: 1px solid var(--el-border-color-light);
  }

  .desk-list__mine {
    height: auto;
    margin-right: 0;
  }

  .desk-list__count {
    margin-left: auto;
    color: var(--el-text-color-secondary);
    font-size: 0.75rem;
    font-variant-numeric: tabular-nums;
  }

  .desk-list__rows {
    flex: 1 1 auto;
    min-height: 0;
    overflow-y: auto;
  }

  .desk-list__ul {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .desk-list__state {
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: var(--spacing-sm);
    margin: 0;
    padding: var(--spacing-3xl) var(--spacing-md);
    color: var(--el-text-color-secondary);
    font-size: 0.875rem;
    text-align: center;
  }

  .desk-list__state p {
    margin: 0;
  }

  .desk-list__notice {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--spacing-xs-plus);
    margin: 0;
    padding: var(--spacing-sm) var(--spacing-sm-large);
    border-bottom: 1px solid var(--el-border-color-light);
    background: color-mix(in srgb, var(--el-color-warning) 10%, var(--el-bg-color));
    color: var(--el-text-color-regular);
    font-size: 0.8125rem;
  }

  .desk-access {
    gap: var(--spacing-sm-large);
  }

  .desk-access__icon {
    color: var(--el-color-warning);
    font-size: 1.75rem;
  }

  .desk-access__title {
    color: var(--el-text-color-primary);
    font-size: 1rem;
    font-weight: 700;
  }

  .desk-access__body {
    max-width: 26rem;
    line-height: 1.5;
  }

  .desk-access__actions {
    display: flex;
    flex-wrap: wrap;
    justify-content: center;
    gap: var(--spacing-sm);
  }

  .desk-list__state--error {
    color: var(--el-color-danger);
  }

  /* One ticket: type, number, title and status on the first line, avatars at the end; the repository
     under the number, and a long title running on beside it for one more line before it is cut. The
     selected row carries the brand's yellow marker, the mark the menu puts beside the current page. */
  .desk-row {
    --row-marker: transparent;
    display: grid;
    grid-template-columns: auto auto minmax(0, 1fr) auto auto;
    grid-template-areas:
      'type id title status people'
      '. sub title . people';
    align-items: start;
    column-gap: var(--spacing-sm);
    row-gap: 0.125rem;
    width: 100%;
    padding: var(--spacing-sm) var(--spacing-sm-large) var(--spacing-sm) var(--spacing-md-minus);
    border: 0;
    border-bottom: 1px solid var(--el-border-color-lighter);
    box-shadow: inset 3px 0 0 var(--row-marker);
    background: transparent;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: pointer;
  }

  .desk-row:hover {
    background: var(--el-fill-color-lighter);
  }

  .desk-row:focus-visible {
    outline: 2px solid var(--el-color-primary);
    outline-offset: -2px;
  }

  .desk-row.is-selected {
    --row-marker: var(--wb-brand-accent);
    background: var(--wb-menu-current-bg);
  }

  .desk-row__type {
    grid-area: type;
    margin-top: 0.0625rem;
  }

  /* Wide enough for the usual numbers, so the titles of most rows start on one line. */
  .desk-row__id {
    grid-area: id;
    min-width: 5.5rem;
    line-height: 1.35;
    color: var(--el-text-color-primary);
    font-size: 0.875rem;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .desk-row__title {
    grid-area: title;
    display: -webkit-box;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    color: var(--el-text-color-primary);
    font-size: 0.875rem;
    font-weight: 600;
    line-height: 1.35;
    overflow-wrap: anywhere;
  }

  .desk-row__status {
    grid-area: status;
    display: inline-flex;
    flex-wrap: wrap;
    gap: 0.25rem;
    max-width: 16rem;
  }

  /* Room for the widest stack (two avatars and a count), right-aligned, so the status pills of
     every row end on one line whether the row has nobody, one person or a stack. */
  .desk-row__people {
    grid-area: people;
    display: flex;
    align-items: center;
    justify-content: flex-end;
    align-self: center;
    min-width: 4rem;
    padding-left: var(--spacing-xs);
  }

  /* Two people overlap like a stack; their ring takes the row's own colour so the overlap reads. */
  .desk-row__people > .ticket-avatar {
    box-shadow: 0 0 0 2px var(--el-bg-color);
  }

  .desk-row__people > .ticket-avatar + .ticket-avatar {
    margin-left: -0.4rem;
  }

  .desk-row.is-selected .desk-row__people > .ticket-avatar {
    box-shadow: 0 0 0 2px var(--wb-menu-current-bg);
  }

  .desk-row__more {
    margin-left: var(--spacing-xs);
    color: var(--el-text-color-secondary);
    font-size: 0.75rem;
  }

  .desk-row__nobody {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 1.5rem;
    height: 1.5rem;
    border: 1px dashed var(--el-border-color-dark);
    border-radius: 50%;
    color: var(--el-text-color-placeholder);
    font-size: 0.625rem;
  }

  /* Sized by the number column, never sizing it (`contain: inline-size`): a long repository is cut
     by the ellipsis instead of widening that row's number column and pushing its title right. */
  .desk-row__sub {
    grid-area: sub;
    contain: inline-size;
    overflow: hidden;
    color: var(--el-text-color-secondary);
    font-size: 0.75rem;
    font-style: italic;
    white-space: nowrap;
    text-overflow: ellipsis;
  }

  /* A narrow list (a phone, a split window): the title gets a line of its own under the number. */
  @container (max-width: 26rem) {
    .desk-row {
      grid-template-columns: auto auto minmax(0, 1fr) auto;
      grid-template-areas:
        'type id status people'
        '. title title people'
        '. sub sub people';
    }

    .desk-row__id {
      min-width: 0;
    }

    .desk-row__status {
      justify-self: end;
    }
  }
</style>
