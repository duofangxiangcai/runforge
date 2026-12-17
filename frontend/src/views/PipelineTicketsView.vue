<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
  import { useRoute, useRouter } from 'vue-router'
  import { useI18n } from '@/i18n/composable'
  import PageHeader from '@/components/PageHeader.vue'
  import TicketDeskCreate from '@/pipeline/components/TicketDeskCreate.vue'
  import TicketDeskDetail from '@/pipeline/components/TicketDeskDetail.vue'
  import TicketDeskList from '@/pipeline/components/TicketDeskList.vue'
  import {
    DETAIL_MIN,
    LIST_MIN,
    clampListWidth,
    maxListWidth,
    readListWidth,
    saveListWidth,
  } from '@/pipeline/listWidth'
  import { useTicketLabels } from '@/relay/components/ticketShared'
  import { useRelayStore } from '@/stores/relay'
  import { detach } from '@/utils/asyncGuard'

  // The pipeline's ticket page: the tickets on the left, the one picked on the right, read and
  // edited in place, with the way to its tracker and to its runs. "+" writes a new one where the
  // details would be.
  //
  // The URL says what is open (`?ticket=<id>`, or `?new=1` for the form), so a link to one ticket
  // opens it and the back button goes to the ticket before.
  const store = useRelayStore()
  const route = useRoute()
  const router = useRouter()
  const { t } = useI18n()
  const { sourceLabel } = useTicketLabels()

  const linkedId = computed(() =>
    typeof route.query.ticket === 'string' && route.query.ticket ? route.query.ticket : null,
  )
  const creating = computed(() => route.query.new === '1')

  const selected = computed(() =>
    linkedId.value ? (store.tickets.find((tk) => tk.id === linkedId.value) ?? null) : null,
  )

  const createBlocked = computed(() => {
    if (store.availableSources.length > 0) return null
    return store.sources.length > 0
      ? t('pipelineTickets.createBlocked', { sources: store.sources.map(sourceLabel).join(', ') })
      : t('pipelineTickets.noSource')
  })

  // Trackers without a usable credential: none stored, or one the tracker refused. Named with the way
  // to Settings, where only the user can put it right.
  const access = computed(() => {
    const unusable = store.sources.filter((s) => store.credentialMissing[s])
    if (unusable.length === 0) return null
    return {
      sources: unusable.map(sourceLabel).join(', '),
      rejected: unusable.some((s) => store.credentialRejected[s]),
      all: store.allCredentialsMissing,
    }
  })

  function openSettings() {
    detach(router.push({ name: 'settings' }))
  }

  // ---- Layout -----------------------------------------------------------------------------------
  // The list and the details side by side, the line between them dragged to taste (and moved with
  // the arrow keys on its handle); the width is kept in this browser. In a narrow window they sit one
  // above the other, the line between them dragged up and down.
  const WIDE_QUERY = '(min-width: 961px)'
  const media = typeof window !== 'undefined' ? window.matchMedia?.(WIDE_QUERY) : undefined
  const wide = ref(media?.matches ?? true)
  const onMedia = (e: MediaQueryListEvent) => (wide.value = e.matches)
  media?.addEventListener('change', onMedia)
  onBeforeUnmount(() => media?.removeEventListener('change', onMedia))

  const STEP = 16
  const desk = ref<HTMLElement | null>(null)
  const storage = (): Storage | null => {
    try {
      return window.localStorage
    } catch {
      return null
    }
  }
  // A desk not laid out yet (or hidden) measures 0, which says nothing about the room there is.
  const available = () => desk.value?.clientWidth || Number.POSITIVE_INFINITY
  const listWidth = ref(readListWidth(storage()))
  const maxWidth = computed(() => maxListWidth(available()))

  function keepWidth() {
    listWidth.value = clampListWidth(listWidth.value, available())
    saveListWidth(storage(), listWidth.value)
  }

  // The narrow layout's split is a share of the height and is not kept.
  function onListSize(size: number | string) {
    if (wide.value && typeof size === 'number') listWidth.value = size
  }

  function onHandleKey(event: KeyboardEvent) {
    const next: Record<string, number> = {
      ArrowLeft: listWidth.value - STEP,
      ArrowRight: listWidth.value + STEP,
      Home: LIST_MIN,
      End: maxListWidth(available()),
    }
    if (!(event.key in next)) return
    event.preventDefault()
    listWidth.value = next[event.key]
    keepWidth()
  }

  // A click opens a ticket as a step of its own in the history; walking the list with the arrow keys
  // moves through it without leaving a trail of steps behind.
  function select(id: string, by: 'pointer' | 'keys' = 'pointer') {
    if (id === linkedId.value && !creating.value) return
    if (by === 'keys') detach(router.replace({ query: { ticket: id } }))
    else detach(router.push({ query: { ticket: id } }))
  }

  function create() {
    const query = { ...(linkedId.value ? { ticket: linkedId.value } : {}), new: '1' }
    detach(router.push({ query }))
  }

  function created(id: string) {
    detach(router.replace({ query: { ticket: id } }))
  }

  function cancelCreate() {
    detach(router.replace({ query: linkedId.value ? { ticket: linkedId.value } : {} }))
  }

  // The latest list read, settled either way: `load()` rethrows for Home's guard, and here its
  // failure is what `store.error` holds and the list shows. A selection waits for it, so an id the
  // list does not hold yet is only read once the list is there.
  let listRead: Promise<void> = Promise.resolve()
  function loadList(): Promise<void> {
    listRead = store.load().then(
      () => undefined,
      () => undefined,
    )
    return listRead
  }

  // The store's selection follows the URL: its detail read brings the comments and files a list row
  // does not carry.
  function follow() {
    const id = linkedId.value
    detach(
      listRead.then(() => {
        if (id === linkedId.value) detach(store.select(id))
      }),
    )
  }

  // A list read replaces every row with its lean list form, the open ticket's too, so that one is
  // read in full again afterwards.
  function reload() {
    detach(loadList().then(() => store.refreshSelected()))
    detach(store.loadVocab())
  }

  onMounted(() => {
    // The selection lives in the shared relay store and may still name a ticket another page opened.
    // Selecting the same id again is a no-op there, which would leave that ticket in the lean form the
    // list read below puts it in; starting from no selection makes the detail read happen.
    detach(store.select(null))
    detach(loadList())
    detach(store.loadVocab())
    follow()
  })

  watch(linkedId, follow)
</script>

<template>
  <AppPage class="tickets-desk-page">
    <template #header>
      <PageHeader
        :title="t('pipelineTickets.title')"
        :subtitle="t('pipelineTickets.description')"
      />
    </template>

    <div
      ref="desk"
      class="tickets-desk"
      :class="{ 'is-stacked': !wide }"
      :style="{ '--desk-list-w': listWidth + 'px' }"
    >
      <el-splitter
        class="tickets-desk__split"
        :layout="wide ? 'horizontal' : 'vertical'"
        @resize-end="keepWidth"
      >
        <el-splitter-panel
          :size="wide ? listWidth : '45%'"
          :min="wide ? LIST_MIN : '20%'"
          :max="wide ? maxWidth : '80%'"
          @update:size="onListSize"
        >
          <TicketDeskList
            class="tickets-desk__list"
            :tickets="store.tickets"
            :selected-id="creating ? null : linkedId"
            :loading="store.loading"
            :error="store.error"
            :statuses-by-source="store.statusesBySource"
            :sources="store.sources"
            :me="store.myIdentities"
            :create-blocked="createBlocked"
            :access="access"
            @select="select"
            @create="create"
            @retry="reload"
            @settings="openSettings"
          />
        </el-splitter-panel>
        <el-splitter-panel :min="wide ? DETAIL_MIN : '20%'">
          <div
            class="tickets-desk__pane"
            data-test="desk-pane"
          >
            <TicketDeskCreate
              v-if="creating && createBlocked === null"
              @created="created"
              @cancel="cancelCreate"
            />
            <div
              v-else-if="creating"
              class="tickets-desk__empty"
              data-test="desk-create-blocked"
            >
              <AppIcon
                name="plug"
                class="tickets-desk__empty-icon"
              />
              <p>{{ createBlocked }}</p>
              <el-button
                type="default"
                @click="cancelCreate"
              >
                {{ t('pipelineTickets.cancel') }}
              </el-button>
            </div>
            <TicketDeskDetail
              v-else-if="selected"
              :key="selected.id"
              :ticket="selected"
              :detail-loading="store.detailLoadingId === selected.id"
            />
            <div
              v-else-if="linkedId && !store.loading && store.detailLoadingId !== linkedId"
              class="tickets-desk__empty"
              data-test="desk-unknown"
            >
              <AppIcon
                name="search"
                class="tickets-desk__empty-icon"
              />
              <p>{{ t('pipelineTickets.unknown', { id: linkedId }) }}</p>
            </div>
            <!-- Empty while there is neither a ticket to pick nor a way to write one: the list says why. -->
            <div
              v-else-if="store.tickets.length || createBlocked === null"
              class="tickets-desk__empty"
              data-test="desk-none"
            >
              <AppIcon
                name="ticket-alt"
                class="tickets-desk__empty-icon"
              />
              <p>{{ t('pipelineTickets.pick') }}</p>
              <el-button
                v-if="createBlocked === null"
                type="primary"
                @click="create"
              >
                <AppIcon name="plus" />
                {{ t('pipelineTickets.newTicket') }}
              </el-button>
            </div>
          </div>
        </el-splitter-panel>
      </el-splitter>

      <!-- The splitter's bar is drag-only (el-splitter has no keyboard support), so this separator
           is the keyboard handle: invisible until focused, then drawn over the bar. -->
      <div
        v-if="wide"
        class="tickets-desk__handle"
        role="separator"
        aria-orientation="vertical"
        tabindex="0"
        :aria-label="t('pipelineTickets.resizeList')"
        :title="t('pipelineTickets.resizeList')"
        :aria-valuenow="Math.round(listWidth)"
        :aria-valuemin="LIST_MIN"
        :aria-valuemax="maxWidth"
        data-test="desk-resize"
        @keydown="onHandleKey"
      />
    </div>
  </AppPage>
</template>

<style scoped>
  /* UiPage is display:block, so its body only takes the content's height. As a flex column the
     body grows to the page's height and the two panes scroll inside it rather than the page. */
  .tickets-desk-page {
    display: flex;
    flex-direction: column;
    /* Ui's block margins on top of a full-height page overflow the app body by their own size,
       which scrolled the whole page a few pixels on top of the two panes' own scrolling. */
    height: 100%;
    margin-block: 0;
  }

  .tickets-desk-page :deep(.app-page__body) {
    flex: 1 1 auto;
    min-height: 0;
  }

  .tickets-desk {
    position: relative;
    height: 100%;
  }

  .tickets-desk__split {
    height: 100%;
  }

  /* The splitter's own bar sits between the two cards, which keep their gap to it. */
  .tickets-desk__split :deep(.el-splitter-panel) {
    display: flex;
    min-width: 0;
    min-height: 0;
  }

  .tickets-desk__list {
    flex: 1 1 auto;
    min-width: 0;
    margin-right: var(--spacing-sm);
  }

  .tickets-desk.is-stacked .tickets-desk__list {
    margin-right: 0;
    margin-bottom: var(--spacing-sm);
  }

  /* Keyboard handle over the splitter bar: pointer events go to the bar, the handle only shows while
     it has keyboard focus. */
  .tickets-desk__handle {
    position: absolute;
    top: 0;
    bottom: 0;
    left: var(--desk-list-w);
    width: 3px;
    transform: translateX(-50%);
    pointer-events: none;
    opacity: 0;
    outline: none;
  }

  .tickets-desk__handle:focus-visible {
    opacity: 1;
    background: var(--el-color-primary);
  }

  .tickets-desk__pane {
    flex: 1 1 auto;
    min-width: 0;
    min-height: 0;
    margin-left: var(--spacing-sm);
    padding: var(--spacing-lg-plus) var(--spacing-xl-plus);
    border: 1px solid var(--el-border-color-lighter);
    border-radius: var(--radius-lg);
    background: var(--el-bg-color);
    overflow-y: auto;
  }

  .tickets-desk__empty {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: var(--spacing-sm-large);
    height: 100%;
    min-height: 16rem;
    color: var(--el-text-color-secondary);
    font-size: 0.875rem;
    text-align: center;
  }

  .tickets-desk__empty p {
    margin: 0;
    max-width: 26rem;
  }

  .tickets-desk__empty-icon {
    color: var(--el-text-color-placeholder);
    font-size: 2rem;
  }

  .tickets-desk.is-stacked .tickets-desk__pane {
    margin-top: var(--spacing-sm);
    margin-left: 0;
    padding: var(--spacing-md);
  }
</style>
