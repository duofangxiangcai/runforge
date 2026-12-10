<script setup lang="ts">
  import AppPage from '@/components/AppPage.vue'
  import AppIcon from '@/components/AppIcon.vue'
  import { computed, onMounted, onUnmounted, ref } from 'vue'
  import { ElMessageBox } from 'element-plus'
  import { useI18n } from '@/i18n/composable'
  import { useRouter } from 'vue-router'
  import LoadErrorAlert from '@/components/LoadErrorAlert.vue'
  import PageHeader from '@/components/PageHeader.vue'
  import NotificationDetailDialog from '@/components/NotificationDetailDialog.vue'
  import NotificationList from '@/components/NotificationList.vue'
  import { useAuthStore } from '@/stores/auth'
  import { useNotificationsStore } from '@/stores/notifications'
  import { demoToken } from '@/agent/runStatus'
  import { createFetchNotificationProvider } from '@/notification/provider'
  import type { ListNotificationsQuery, Notification } from '@/notification/contract'

  // The full history page (Task 7, `/notifications`): every notification, including archived and
  // snoozed ones, which is exactly what the bell's own default `store.refresh()` call does not fetch.
  //
  // Fix round 1, finding 1: this view used to hold its own local list, fetched with its own provider
  // call, entirely bypassing the store — which meant visiting this page never called `markSeen`, so
  // reading a notification here left the bell's dot lit for it. It now lists through
  // `store.refresh(filter)` (the store's `refresh()` takes an optional filter precisely so this page
  // can reuse it — see notifications.ts's own comment), which is the one place `markSeen` and the
  // 503-is-not-a-failure rule (finding 2) both live. Connects the store itself, defensively: this view
  // can be the first thing to mount a fresh session onto (a deep link straight to `/notifications`),
  // so it cannot assume the bell already got there first. `connect()` is safe to call again if the
  // bell already did.
  const { t } = useI18n()
  const auth = useAuthStore()
  const store = useNotificationsStore()
  const router = useRouter()

  type FilterKey = 'active' | 'unread' | 'archived' | 'snoozed'

  const filters: { key: FilterKey; label: string; query: ListNotificationsQuery }[] = [
    { key: 'active', label: 'notification.view.filterActive', query: {} },
    { key: 'unread', label: 'notification.view.filterUnread', query: { read: false } },
    { key: 'archived', label: 'notification.view.filterArchived', query: { archived: true } },
    { key: 'snoozed', label: 'notification.view.filterSnoozed', query: { snoozed: true } },
  ]

  const filter = ref<FilterKey>('active')
  const loadingMore = ref(false)
  const selected = ref<Notification | null>(null)

  function currentQuery(): ListNotificationsQuery {
    return filters.find((f) => f.key === filter.value)?.query ?? {}
  }

  async function load() {
    if (store.available) await store.refresh(currentQuery())
  }

  async function loadMore() {
    if (!store.nextCursor || loadingMore.value) return
    loadingMore.value = true
    try {
      await store.refresh({ ...currentQuery(), cursor: store.nextCursor })
    } finally {
      loadingMore.value = false
    }
  }

  const filterOptions = computed(() => filters.map((f) => ({ label: t(f.label), value: f.key })))
  // Archiving only makes sense when something in the current view has been read.
  const hasRead = computed(() => store.items.some((i) => i.read))

  function onFilterChange(key: string | number | boolean | undefined) {
    filter.value = key as FilterKey
    void load()
  }

  function onOpen(item: Notification) {
    selected.value = item
  }

  function onCloseDetail() {
    selected.value = null
  }

  function onMarkAllRead() {
    void store.markAllRead(currentQuery())
  }

  async function onArchiveRead() {
    try {
      await ElMessageBox.confirm(t('notification.view.archiveReadConfirm'))
    } catch {
      return
    }
    await store.archiveRead(currentQuery())
  }

  // This page shows a list for as long as it is mounted, which is what lets a stream event re-list
  // (and so mark seen) while the person is looking at it -- and what stops it doing so once they
  // have navigated away. The store counts declarations rather than latching a flag, because the bell
  // sits in this page's own top bar and declares one of its own whenever its panel is open.
  onMounted(async () => {
    // First, and synchronously: the declaration has to be made before the first `await`, or a person
    // who navigates away while `connect()` is still in flight unmounts the page and withdraws a
    // declaration it never made -- which would be the bell's.
    store.startListing()
    const provider = createFetchNotificationProvider(() => demoToken(auth.currentUser?.username))
    await store.connect(provider)
    await load()
  })

  onUnmounted(() => store.stopListing())
</script>

<template>
  <AppPage :loading="store.loading && store.items.length === 0">
    <template #header>
      <PageHeader :title="t('notification.view.title')">
        <template #actions>
          <el-button
            link
            data-test="open-preferences"
            @click="router.push('/notifications/preferences')"
          >
            {{ t('notification.view.preferencesLink') }}
          </el-button>
          <el-button
            v-if="auth.isAdmin"
            link
            data-test="open-broadcast"
            @click="router.push('/notifications/broadcast')"
          >
            {{ t('notification.view.broadcastLink') }}
          </el-button>
        </template>
      </PageHeader>
    </template>

    <!-- A 503 means this deployment has no notification configuration at all -- not a failure, and
         never rendered as one (fix round 1, finding 2). -->
    <el-empty
      v-if="!store.available"
      :description="t('notification.view.unavailable')"
    >
      <template #image>
        <AppIcon
          name="info"
          class="empty-icon"
        />
      </template>
    </el-empty>

    <template v-else>
      <div class="notifications-view__toolbar">
        <el-radio-group
          :model-value="filter"
          @update:model-value="onFilterChange"
        >
          <el-radio-button
            v-for="opt in filterOptions"
            :key="opt.value"
            :value="opt.value"
          >
            {{ opt.label }}
          </el-radio-button>
        </el-radio-group>

        <div class="notifications-view__toolbar-actions">
          <el-button
            :disabled="store.items.length === 0"
            @click="onMarkAllRead"
          >
            {{ t('notification.view.markAllRead') }}
          </el-button>
          <el-button
            data-test="archive-read"
            :disabled="!hasRead"
            @click="onArchiveRead"
          >
            {{ t('notification.view.archiveRead') }}
          </el-button>
        </div>
      </div>

      <!-- A failed load renders the error INSTEAD of the list, so it never reads as "nothing here". -->
      <LoadErrorAlert
        v-if="store.error"
        :title="t('notification.view.loadFailed')"
        :detail="store.error"
        @retry="load"
      />
      <template v-else>
        <el-empty
          v-if="store.items.length === 0 && !store.loading"
          :description="t('notification.view.empty')"
        >
          <template #image>
            <AppIcon
              name="info"
              class="empty-icon"
            />
          </template>
        </el-empty>
        <NotificationList
          v-else
          :items="store.items"
          @open="onOpen"
          @changed="load"
        />
      </template>

      <div
        v-if="store.nextCursor"
        class="notifications-view__load-more"
      >
        <el-button
          :loading="loadingMore"
          @click="loadMore"
        >
          {{ t('notification.view.loadMore') }}
        </el-button>
      </div>
    </template>

    <NotificationDetailDialog
      :item="selected"
      @close="onCloseDetail"
    />
  </AppPage>
</template>

<style scoped>
  /* UiEmpty draws a small inline info glyph, not the library's 160px illustration. */
  .empty-icon {
    font-size: 18px;
    color: var(--el-text-color-secondary);
  }

  :deep(.el-empty__image) {
    width: 24px;
    height: 24px;
  }

  .notifications-view__toolbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 0.5rem;
    margin-bottom: 0.75rem;
  }

  .notifications-view__toolbar-actions {
    display: flex;
    gap: 0.5rem;
  }

  .notifications-view__load-more {
    display: flex;
    justify-content: center;
    padding: 0.75rem 0;
  }
</style>
