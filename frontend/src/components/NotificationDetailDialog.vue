<script setup lang="ts">
  import AppIcon from '@/components/AppIcon.vue'
  import { watch } from 'vue'
  import { useRouter } from 'vue-router'
  import { useI18n } from '@/i18n/composable'
  import { useTimeFormat } from '@/composables/useTimeFormat'
  import { useNotificationsStore } from '@/stores/notifications'
  import { relativeTime } from '@/notification/relativeTime'
  import type { Notification } from '@/notification/contract'

  // The notification whole: the list truncates the summary, this does not. Renders from the store's
  // own item (a prop, not a fetch of its own — there is no per-notification GET route in the
  // interface spec, and adding one would give the list and this dialog two sources for the same row
  // that are free to disagree) and UiDialog because Ui ships no drawer component (same
  // reasoning the manual-task dialog gives).
  const props = defineProps<{ item: Notification | null }>()
  const emit = defineEmits<{ close: [] }>()

  const { t, locale } = useI18n()
  const { dateTime } = useTimeFormat()
  const store = useNotificationsStore()
  const router = useRouter()

  // Opening the dialog is the one click that means "I have dealt with looking at this" — listing
  // (NotificationList / the store's refresh()) only ever marks `seen`. Keyed on the item's id, not on
  // "an item became non-null", so a second open of the SAME already-read item (its own re-open, or a
  // remount after the store patched `read` in place) does not call markRead again.
  watch(
    () => props.item?.id,
    (id, previousId) => {
      if (!id || id === previousId) return
      const current = props.item
      if (current && !current.read) void store.markRead(current.id)
    },
    { immediate: true },
  )

  function onUpdateModelValue(open: boolean) {
    if (!open) emit('close')
  }

  // Opening the dialog already marked the item read (the watcher above); the footer's own action
  // mirrors the brief's "mark unread" — undoing that, not toggling it, since by the time this footer
  // is visible the item is (almost always) already read.
  async function onMarkUnread() {
    if (!props.item) return
    await store.markUnread(props.item.id)
  }

  async function onArchive() {
    if (!props.item) return
    if (props.item.archived) await store.unarchive(props.item.id)
    else await store.archive(props.item.id)
  }

  async function onSnooze() {
    if (!props.item) return
    if (props.item.snoozedUntil) {
      await store.unsnooze(props.item.id)
      return
    }
    // The same "for an hour" default the list offers as its first preset — the dialog's footer does
    // not reproduce the list's whole dropdown, just one sensible action.
    const until = new Date(Date.now() + 60 * 60 * 1000).toISOString()
    await store.snooze(props.item.id, until)
  }

  // `link` is documented in the interface spec as "an in-app path" -- never an absolute or off-site
  // URL -- so this always goes through the SPA's own router (the same `router.push` the bell's own
  // `onViewAll` already uses), not a full page load. `window.location.assign` would throw the whole
  // app away for what is, by contract, always in-app navigation: a fresh boot, the store and the auth
  // session both re-initialised, to move one page over. If a future notification kind ever needs to
  // point somewhere off-site, that is a new, explicitly-different case to branch on here -- not a
  // reason to fall back to a full reload for the common one.
  function onOpen() {
    if (!props.item?.link) return
    const to = props.item.link
    emit('close')
    void router.push(to)
  }
</script>

<template>
  <el-dialog
    :model-value="props.item !== null"
    width="520"
    :show-footer="false"
    @update:model-value="onUpdateModelValue"
  >
    <template #header>
      <span>{{ props.item?.title }}</span>
    </template>

    <template #default>
      <div
        v-if="props.item"
        class="notification-detail"
      >
        <p class="notification-detail__summary">{{ props.item.summary }}</p>

        <p
          v-if="props.item.actor"
          class="notification-detail__actor"
        >
          {{ t('notification.detail.by', { name: props.item.actor.name }) }}
        </p>

        <div class="notification-detail__tags">
          <el-tag v-if="props.item.severity">
            {{ t(`notification.detail.severity.${props.item.severity}`) }}
          </el-tag>
          <el-tag
            v-for="tag in props.item.tags"
            :key="tag"
          >
            {{ tag }}
          </el-tag>
        </div>

        <p class="notification-detail__time">
          {{ dateTime(props.item.createdAt) }} ·
          {{ relativeTime(props.item.createdAt, String(locale)) }}
        </p>
      </div>
    </template>

    <template #footer>
      <template v-if="props.item">
        <el-button @click="onMarkUnread">
          {{ t('notification.detail.markUnread') }}
        </el-button>
        <el-button @click="onArchive">
          {{
            props.item.archived
              ? t('notification.detail.unarchive')
              : t('notification.detail.archive')
          }}
        </el-button>
        <el-button @click="onSnooze">
          {{ t('notification.detail.snooze') }}
        </el-button>
        <!-- Null link means there is nothing to open: the button is absent rather than disabled, so
             nobody is left wondering what is wrong with a control that can never become enabled. -->
        <el-button
          v-if="props.item.link"
          type="primary"
          @click="onOpen"
        >
          <AppIcon name="external-link" />
          {{ t('notification.detail.open') }}
        </el-button>
      </template>
    </template>
  </el-dialog>
</template>

<style scoped>
  .notification-detail__summary {
    white-space: pre-wrap;
  }

  .notification-detail__actor {
    color: var(--el-text-color-secondary, #909399);
  }

  .notification-detail__tags {
    display: flex;
    gap: 0.4rem;
    margin: 0.5rem 0;
  }

  .notification-detail__time {
    color: var(--el-text-color-placeholder, #a8abb2);
    font-size: 0.85rem;
  }
</style>
