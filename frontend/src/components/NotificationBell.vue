<script setup lang="ts">
  import { onMounted, onUnmounted, ref, watch } from 'vue'
  import { useI18n } from '@/i18n/composable'
  import { useRouter } from 'vue-router'
  import NotificationDetailDialog from '@/components/NotificationDetailDialog.vue'
  import NotificationList from '@/components/NotificationList.vue'
  import { useScrollEdges } from '@/composables/useScrollEdges'
  import { useAuthStore } from '@/stores/auth'
  import { useNotificationsStore } from '@/stores/notifications'
  import { demoToken } from '@/agent/runStatus'
  import { createFetchNotificationProvider } from '@/notification/provider'
  import type { Notification } from '@/notification/contract'

  // The top-bar bell: an el-popover anchored on the bell button. Renders nothing
  // at all when `store.available` is false -- the store learns that from a 503 on the count route,
  // which means this deployment carries no notification configuration, not that something is broken.
  const { t } = useI18n()
  const auth = useAuthStore()
  const router = useRouter()
  const store = useNotificationsStore()

  const panelOpen = ref(false)
  const selected = ref<Notification | null>(null)

  // COUNTS ONLY. `connect()` asks for the unseen/unread numbers and subscribes to the stream, and
  // that is all mounting may do: listing is what marks items seen (the store's own rule), and this
  // component sits in the top bar of EVERY page. Fetching the list here cleared the unread dot about
  // a second after any page load, without the person having opened anything — the failure the design
  // record's table names as the one this feature exists to avoid ("Opening the list marks everything
  // read, and the person loses track of what they had actually opened").
  //
  // Marking seen happens where a person actually looked: when the panel opens, below, and on the
  // history page, which lists with its own filter.
  function connect() {
    const provider = createFetchNotificationProvider(() => demoToken(auth.currentUser?.username))
    void store.connect(provider)
  }

  onMounted(connect)
  onUnmounted(() => store.dispose())

  // Opening the panel IS looking at the list, so this is where the list is fetched and where the
  // items on it become seen. `{}` rather than no argument: this is an explicit statement that the
  // bell's default page is what belongs on screen (the store's explicit-vs-implicit rule), so it
  // does not inherit the history page's last filter.
  //
  // Closing it withdraws the declaration again. Without that, the store's lister count never falls
  // back to zero and a stream event arriving behind the shut panel goes on listing -- and therefore
  // marking seen -- for a person who is no longer looking. `listing` mirrors what THIS component
  // declared, so an open that was refused (no notification configuration) is not withdrawn on close
  // and the history page's own declaration is left alone.
  let listing = false
  watch(panelOpen, (open) => {
    if (open && store.available && !listing) {
      listing = true
      store.startListing()
      void store.refresh({})
    } else if (!open && listing) {
      listing = false
      store.stopListing()
    }
  })

  function onOpen(item: Notification) {
    selected.value = item
    panelOpen.value = false
  }

  function onCloseDetail() {
    selected.value = null
  }

  // The panel is capped at 70vh, so a long list is cut mid-item above "View all"; the edge fade
  // (styles/app.css `wb-scroll-fade-y`) says that more follows.
  const body = ref<HTMLElement | null>(null)
  const { before: moreBefore, after: moreAfter } = useScrollEdges(body, 'y')

  function onViewAll() {
    panelOpen.value = false
    void router.push('/notifications')
  }
</script>

<template>
  <template v-if="store.available">
    <el-popover
      v-model:visible="panelOpen"
      trigger="click"
      placement="bottom-end"
      width="380"
      :show-arrow="false"
    >
      <template #reference>
        <el-badge
          :is-dot="store.unseen > 0"
          type="danger"
        >
          <el-button
            class="wb-bar-button wb-bar-button--icon"
            :class="{ 'is-open': panelOpen }"
            size="small"
            icon="bell"
            :aria-label="t('notification.bell.label')"
          />
        </el-badge>
      </template>

      <div class="notification-bell__panel">
        <div class="notification-bell__header">
          <strong>{{ t('notification.bell.title') }}</strong>
          <el-button
            link
            @click="() => store.markAllRead()"
          >
            {{ t('notification.bell.markAllRead') }}
          </el-button>
        </div>

        <div
          ref="body"
          class="notification-bell__body wb-scroll-fade-y"
          :class="{ 'is-more-before': moreBefore, 'is-more-after': moreAfter }"
        >
          <NotificationList
            :items="store.items"
            @open="onOpen"
          />
        </div>

        <div class="notification-bell__footer">
          <el-button
            link
            @click="onViewAll"
          >
            {{ t('notification.bell.viewAll') }}
          </el-button>
        </div>
      </div>
    </el-popover>

    <NotificationDetailDialog
      :item="selected"
      @close="onCloseDetail"
    />
  </template>
</template>

<style scoped>
  .notification-bell__panel {
    display: flex;
    flex-direction: column;
    max-height: 70vh;
  }

  .notification-bell__header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0.25rem 0.25rem 0.5rem;
    border-bottom: 1px solid var(--el-border-color-lighter, #ebeef5);
  }

  .notification-bell__body {
    overflow-y: auto;
    flex: 1 1 auto;
  }

  .notification-bell__footer {
    display: flex;
    justify-content: center;
    padding-top: 0.4rem;
    border-top: 1px solid var(--el-border-color-lighter, #ebeef5);
  }
</style>
